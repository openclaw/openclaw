import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { filterAnsweredChannelHistory } from "../../channels/inbound-event/session-transcript-context.runtime.js";
import {
  loadTranscriptEvents,
  persistSessionTranscriptTurn,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import {
  createSqliteTranscriptTarget,
  persistUserTurnTranscript,
} from "../../sessions/user-turn-transcript.test-support.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { runPreparedReply } from "./get-reply-run.js";
import "./get-reply-run.runtime-mocks.test-support.js";
import {
  baseParams,
  createPreparedReplyTurn,
  createProviderSurface,
} from "./get-reply-run.test-support.js";
import { buildChannelSourceTurnId } from "./source-turn-id.js";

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
