import "./get-reply-run.runtime-mocks.test-support.js";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { filterAnsweredChannelHistory } from "../../channels/inbound-event/session-transcript-context.runtime.js";
import {
  loadTranscriptEvents,
  persistSessionTranscriptTurn,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { settleUserTurnPendingInput } from "../../sessions/user-turn-transcript-processing.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import {
  createSqliteTranscriptTarget,
  persistUserTurnTranscript,
  readTranscriptMessages,
} from "../../sessions/user-turn-transcript.test-support.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { runReplyAgent } from "./agent-runner-run.js";
import { runPreparedReply } from "./get-reply-run.js";
import {
  baseParams,
  createPreparedReplyTurn,
  createProviderSurface,
} from "./get-reply-run.test-support.js";
import { buildChannelSourceTurnId, readPluginHookRunSource } from "./source-turn-id.js";

vi.mock("../../sessions/user-turn-transcript.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../sessions/user-turn-transcript.js")>();
  return {
    ...actual,
    createUserTurnTranscriptRecorder: vi.fn(actual.createUserTurnTranscriptRecorder),
  };
});

const telegramGroup = {
  ...createProviderSurface("telegram"),
  OriginatingChannel: "telegram",
  OriginatingTo: "-100123",
  ChatType: "group",
};
const recorderParams = () => vi.mocked(createUserTurnTranscriptRecorder).mock.calls.at(-1)?.[0];

beforeEach(() => {
  vi.mocked(createUserTurnTranscriptRecorder).mockClear();
});

it("lets a durable channel source turn reopen its own cancelled attempt", async () => {
  await runPreparedReply(
    baseParams(createPreparedReplyTurn("fix it please", telegramGroup, { MessageSid: "4242" })),
  );

  expect(recorderParams()).toMatchObject({
    reclaimCancelledSourceTurn: true,
    input: {
      idempotencyKey: buildChannelSourceTurnId({
        provider: "telegram",
        conversationId: "-100123",
        messageId: "4242",
      }),
    },
  });
});

it("keeps turns without a provider message ID on fresh-input custody", async () => {
  await runPreparedReply(baseParams(createPreparedReplyTurn("no source id", telegramGroup)));

  expect(recorderParams()).toBeDefined();
  expect(recorderParams()?.reclaimCancelledSourceTurn).toBeUndefined();
});

const sessionDirs = useSessionStoreTempDirs(afterAll, "slack-batch-");

it("reclaims an unconsumed Telegram batch staged before batch marking", async () => {
  const scope = createSqliteTranscriptTarget({ dir: sessionDirs.make() });
  const sessionEntry = { sessionId: scope.sessionId, updatedAt: 1 };
  await replaceSessionEntry(scope, sessionEntry);
  const attempt = async (runId: string, fields: { MessageIsBatch?: boolean }) => {
    await runPreparedReply(
      baseParams(
        createPreparedReplyTurn("first\nsecond", {
          ...telegramGroup,
          MessageSid: "4242",
          ...fields,
        }),
      ),
    );
    const { input, reclaimCancelledSourceTurn } = expectDefined(recorderParams(), "turn");
    expect(input?.transport?.messageId).toBe("4242");
    expect(input?.transport?.messageIds).toBeUndefined();
    const recorder = createUserTurnTranscriptRecorder({
      input,
      reclaimCancelledSourceTurn,
      target: () => ({ ...scope, sessionEntry }),
    });
    const staged = await recorder.stageApproved!({ runId, assertCurrent: () => {} });
    if (runId !== "duplicate") {
      expect(staged).toBe(true);
    }
    return recorder;
  };

  const original = await attempt("original", {});
  await settleUserTurnPendingInput(original, undefined, new Error("interrupted"));
  expect(await readTranscriptMessages(scope)).toHaveLength(0);
  for (const runId of ["retry", "duplicate"]) {
    const retry = await attempt(runId, { MessageIsBatch: true });
    await retry.persistApproved();
    await settleUserTurnPendingInput(retry);
    expect(await readTranscriptMessages(scope)).toHaveLength(1);
  }
});

it("omits an answered Slack DM batch only when the original messages still match", async () => {
  const scope = createSqliteTranscriptTarget({ dir: sessionDirs.make() });
  const sessionEntry = { sessionId: scope.sessionId, updatedAt: Date.now() };
  await replaceSessionEntry(scope, sessionEntry);
  const first = { sender: "Alice", messageId: "1", body: "first\r\nline" };
  const second = { sender: "Alice", messageId: "2", body: "  second" };
  const history = [first, second];
  await runPreparedReply(
    baseParams(
      createPreparedReplyTurn("first\nline\n  second", {
        ...createProviderSurface("slack"),
        ChatType: "direct",
        MessageSid: "2",
        MessageSids: ["1", "2"],
      }),
    ),
  );
  await persistUserTurnTranscript({ ...scope, sessionEntry, input: recorderParams()?.input });
  expect(await filterAnsweredChannelHistory({ ...scope, history })).toEqual(history);
  await persistSessionTranscriptTurn(scope, {
    updateMode: "none",
    messages: [{ message: { role: "assistant", content: "done", stopReason: "stop" } }],
  });
  expect(await filterAnsweredChannelHistory({ ...scope, history })).toEqual([]);
  first.body = "edited";
  expect(await filterAnsweredChannelHistory({ ...scope, history })).toEqual(history);
});

it.each([
  { name: "single message", fields: { MessageSids: ["22"] }, single: true },
  { name: "debounced batch", fields: { MessageIsBatch: true }, single: false },
  { name: "adapter batch", fields: { MessageSids: ["21", "22"] }, single: false },
  {
    name: "internal session event",
    fields: { InternalTurnSource: "event" as const },
    single: false,
  },
])("keeps the durable key separate from hook attribution for $name", async ({ fields, single }) => {
  const turn = createPreparedReplyTurn("input", {
    ...createProviderSurface("slack"),
    OriginatingChannel: "slack",
    OriginatingTo: "C123",
    MessageSid: "22",
    ...fields,
  });
  const calls = vi.mocked(runReplyAgent).mock.calls;
  const before = calls.length;
  await runPreparedReply(baseParams(turn));
  expect(calls).toHaveLength(before + 1);
  const key = buildChannelSourceTurnId({
    provider: "slack",
    conversationId: "C123",
    messageId: "22",
  });
  expect(recorderParams()?.input?.idempotencyKey).toBe(key);
  const call = expectDefined(calls[before], "agent run");
  expect(readPluginHookRunSource(call[0].followupRun).sourceTurnId).toBe(single ? key : undefined);
});

it("keeps a channel message whose removed workspace could not be restored", async () => {
  const scope = createSqliteTranscriptTarget({ dir: sessionDirs.make() });
  const { agentId, sessionId, sessionKey, storePath } = scope;
  const sessionEntry = { sessionId, updatedAt: Date.now() };
  await replaceSessionEntry(scope, sessionEntry);

  const reply = await runPreparedReply(
    baseParams({
      ...createPreparedReplyTurn("check the plan", telegramGroup, { MessageSid: "4243" }),
      agentId,
      sessionId,
      sessionKey,
      storePath,
      sessionEntry,
      sessionStore: { [sessionKey]: sessionEntry },
      workspaceRestoreError: new Error("The workspace could not be restored."),
    }),
  );

  expect(reply).toEqual({ text: "The workspace could not be restored.", isError: true });
  const saved = (await loadTranscriptEvents(scope)).filter((event) =>
    JSON.stringify(event).includes("check the plan"),
  );
  expect(saved).toHaveLength(1);
});
