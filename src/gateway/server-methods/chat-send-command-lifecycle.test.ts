import { expectDefined } from "@openclaw/normalization-core";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { recoverTerminalReply } from "../../../packages/gateway-client/src/run-recovery-text.js";
import type { dispatchInboundMessage } from "../../auto-reply/dispatch.js";
import { withFullRuntimeReplyConfig } from "../../auto-reply/reply/get-reply-fast-path.js";
import { loadSessionEntry, patchSessionEntryCore } from "../../config/sessions/session-accessor.js";
import {
  loadTranscriptReadSnapshotSync,
  readTranscriptEventId,
  readTranscriptEventMessage,
} from "../../config/sessions/session-accessor.sqlite-read.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { extractFirstTextBlock } from "../../shared/chat-message-content.js";
import { serializeGatewayFrame } from "../serialized-json.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { dispatchInboundMessageMock, installGatewayTestHooks } from "../test-helpers.js";
import { agentWaitHandler } from "./agent.js";
import { expectHistorySuccess, requestHistory } from "./chat-history-fixtures.test-support.js";
import { loadRealChatDispatch } from "./chat-send-authority.test-support.js";
import { handleDirectExternalChatSend } from "./chat-send-external-entry.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";
import { finalizeChatSendDispatchedReplies } from "./chat-send-reply-finalization.js";
import * as transcriptInject from "./chat-transcript-inject.js";
import { initializeSessionReadContext } from "./sessions-read-cache.test-support.js";
import type { RespondFn } from "./types.js";

installGatewayTestHooks();
const createFixture = useBrowserFollowupFixture();

function createCommandFixture() {
  return createFixture({
    active: false,
    emptyTranscript: true,
    storage: "durable",
    deviceIdentity: false,
  });
}

it("recovers the committed same-session command reply after normal delivery", async (test) => {
  await using fixture = await createCommandFixture();
  const { client, context, scope } = fixture;
  const { agentId, sessionKey, sessionId } = scope;
  const runId = "command-whoami";
  const cfg = withFullRuntimeReplyConfig(context.getRuntimeConfig());
  const dispatch = await loadRealChatDispatch();
  dispatchInboundMessageMock.mockImplementation((params: unknown) =>
    dispatch({ ...(params as Parameters<typeof dispatchInboundMessage>[0]), cfg }),
  );
  const response = await fixture.send(
    undefined,
    undefined,
    { ...fixture.params, message: "/whoami", idempotencyKey: runId },
    handleDirectExternalChatSend,
  );
  expect(response.mock.calls[0]).toMatchObject({ 0: true, 1: { runId, status: "started" } });
  await fixture.finishDispatch();

  const broadcasts = vi.mocked(context.broadcast).mock.calls;
  const finals = broadcasts.filter(
    ([event, payload]) => event === "chat" && asRecord(payload).state === "final",
  );
  expect(finals).toHaveLength(1);
  const final = asRecord(finals[0]?.[1]);
  const answer = expectDefined(extractFirstTextBlock(final.message), "delivered command reply");
  expect(answer).toContain("🧭 Identity");
  expect(answer).toContain("Channel: webchat");
  const { events } = loadTranscriptReadSnapshotSync(scope, { readOnly: true });
  const turns = events.filter(readTranscriptEventMessage);
  expect(turns).toMatchObject([
    { message: { role: "user", idempotencyKey: `${runId}:user` } },
    { message: { role: "assistant", content: [{ type: "text", text: answer }] } },
  ]);
  const id = expectDefined(readTranscriptEventId(turns[1]), "committed answer ID");
  expect(final).toMatchObject({ runId, sessionKey, message: { __openclaw: { id } } });

  await initializeSessionReadContext(context);
  await expectDefined(
    getSessionRowProjection(context),
    "history row projection",
  ).ensureMaterialized();
  const respond = vi.fn<RespondFn>();
  await agentWaitHandler({
    req: { type: "req", id: "wait", method: "agent.wait" },
    params: { runId, timeoutMs: 0 },
    context,
    client,
    respond,
    isWebchatConnect: () => true,
  });
  expect(respond).toHaveBeenCalledExactlyOnceWith(
    true,
    expect.objectContaining({ runId, status: "ok" }),
  );
  let history: unknown;
  const recovered = await recoverTerminalReply({
    runId,
    scope: { agentId, sessionKey, sessionId },
    result: respond.mock.calls[0]?.[1],
    signal: test.signal,
    request: async (method, params, requestSignal) => {
      const payload = expectHistorySuccess(
        await requestHistory(method, params, context, client, undefined, true, requestSignal, true),
      );
      const frame = serializeGatewayFrame({ type: "res", payload });
      history = asRecord(JSON.parse(frame.toString())).payload;
      return history;
    },
  });
  expect(history).toMatchObject({
    sessionKey,
    sessionId,
    messages: [
      { role: "user" },
      { role: "assistant", __openclaw: { id }, content: [{ type: "text", text: answer }] },
    ],
  });
  if (recovered.outputText === undefined) {
    expect(recovered).toStrictEqual({ unavailable: "reply-not-found" });
  } else {
    expect(recovered.unavailable).toBeUndefined();
    expect(recovered.outputText === answer).toBe(true);
  }
  expect(
    Buffer.from(recovered.outputText ?? "").equals(Buffer.from(answer)),
    "direct command recovery must return the committed answer",
  ).toBe(true);
  expect(readTranscriptEventMessage(turns[1])).toHaveProperty("__openclaw.runId", runId);
  expect(history).toHaveProperty("messages.1.__openclaw.runId", runId);
});

async function checkCommandReplay(tagged: boolean) {
  await using fixture = await createCommandFixture();
  const original = {
    ...fixture.scope,
    message: "Original answer",
    idempotencyKey: "replayed-command",
    contextFreeCommand: true as const,
  };
  const append = transcriptInject.appendInjectedAssistantMessageToTranscript;
  const retry = { ...original, commandRunId: original.idempotencyKey };
  const first = await append(tagged ? retry : original);
  expect(first).toMatchObject({ ok: true, messageId: expect.any(String) });
  const before = fixture.readTranscript();
  const rows = before.filter(readTranscriptEventMessage);
  expect(rows).toHaveLength(1);
  expect(readTranscriptEventId(rows[0])).toBe(first.messageId);
  const stored = readTranscriptEventMessage(rows[0]);
  expect(stored).toHaveProperty("__openclaw.contextFreeCommand", true);
  if (tagged) {
    expect(stored).toHaveProperty("__openclaw.runId", retry.commandRunId);
  } else {
    expect(stored).not.toHaveProperty("__openclaw.runId");
  }
  expect(await append(retry)).toMatchObject({
    ok: true,
    replayed: true,
    messageId: first.messageId,
  });
  const conflict = {
    ok: false,
    commandConflict: true,
  };
  expect(await append({ ...retry, message: "Different answer" })).toMatchObject(conflict);
  expect(await append({ ...retry, commandRunId: "different-run" })).toMatchObject(conflict);
  expect(fixture.readTranscript()).toEqual(before);
}

it("replays an untagged command answer without rebinding it or accepting conflicts", () =>
  checkCommandReplay(false));

it("replays a tagged command answer without duplicating it or accepting conflicts", () =>
  checkCommandReplay(true));

function createCommandFinalizer(
  { context, scope }: Awaited<ReturnType<typeof createCommandFixture>>,
  runId: string,
  backingSessionId: string | undefined,
) {
  const commandText = "/whoami";
  const recorder = createUserTurnTranscriptRecorder({
    input: { text: commandText, idempotencyKey: `${runId}:user` },
    target: { ...scope, sessionEntry: loadSessionEntry(scope) },
  });
  return (text: string) =>
    finalizeChatSendDispatchedReplies({
      context,
      session: {
        ...scope,
        backingSessionId,
        cfg: context.getRuntimeConfig(),
        clientRunId: runId,
        sessionLoadOptions: { agentId: scope.agentId },
      },
      accountId: undefined,
      terminalEntry: undefined,
      emitFirstAssistantServerTiming: () => {},
      deliveredReplies: [{ kind: "final", input: { kind: "raw", payload: { text } } }],
      commandText,
      foldCommandBlocks: true,
      persistUserTurnTranscript: () => recorder.persistApproved(),
      suppressReplies: false,
      state: "final",
    });
}

it.each([undefined, "previous-session"])(
  "keeps the command run off an answer when the backing session is %s",
  async (backingSessionId) => {
    await using fixture = await createCommandFixture();
    const finalize = createCommandFinalizer(fixture, "command-session-mismatch", backingSessionId);
    await finalize("Unlinked answer");

    const answer = readTranscriptEventMessage(fixture.readTranscript().at(-1));
    expect(answer).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "Unlinked answer" }],
    });
    expect(answer).not.toHaveProperty("__openclaw.runId");
  },
);

it("does not broadcast a conflicting command answer as a successful replacement", async () => {
  await using fixture = await createCommandFixture();
  const { context, scope } = fixture;
  const runId = "command-conflict";
  const finalize = createCommandFinalizer(fixture, runId, scope.sessionId);
  await finalize("Committed answer");
  const before = fixture.readTranscript();
  expect(readTranscriptEventMessage(before.at(-1))).toMatchObject({
    role: "assistant",
    content: [{ type: "text", text: "Committed answer" }],
    __openclaw: { runId },
  });
  await expect(finalize("Rejected answer")).rejects.toThrow("Command reply conflicts");
  const finals = vi.mocked(context.broadcast).mock.calls.filter(([event]) => event === "chat");
  expect(finals).toHaveLength(1);
  expect(finals[0]?.[1]).toMatchObject({ runId, state: "final" });
  expect(extractFirstTextBlock(asRecord(finals[0]?.[1]).message)).toBe("Committed answer");
  expect(fixture.readTranscript()).toEqual(before);
});

it.for([
  { command: "/status", commitBeforeReply: false, failAppend: false },
  { command: "/new", commitBeforeReply: false, failAppend: false },
  { command: "/status", commitBeforeReply: true, failAppend: false },
  { command: "/status", commitBeforeReply: false, failAppend: true },
])(
  "does not make completed $command recoverable (early commit: $commitBeforeReply, append failure: $failAppend)",
  async ({ command, commitBeforeReply, failAppend }) => {
    const fixture = await createFixture({ active: false });
    await patchSessionEntryCore(fixture.scope, () => ({
      status: "done",
      lifecycleRevision: "prior-lifecycle",
      lastRunId: "prior-agent-run",
      activeWriterRunId: "prior-agent-run",
      startedAt: 10,
      endedAt: 33,
      runtimeMs: 23,
    }));
    const revision = loadSessionEntry(fixture.scope)?.lifecycleRevision;
    const config = withFullRuntimeReplyConfig(fixture.context.getRuntimeConfig());
    const dispatchActual = await loadRealChatDispatch();
    dispatchInboundMessageMock.mockImplementation(async (params: unknown) => {
      const input = params as Parameters<typeof dispatchInboundMessage>[0];
      if (commitBeforeReply) {
        const recorder = input.replyOptions?.userTurnTranscriptRecorder;
        if (!recorder) {
          throw new Error("Expected the admitted input recorder");
        }
        await recorder.persistApproved();
      }
      return dispatchActual({ ...input, cfg: config });
    });
    fixture.params.message = command;
    fixture.params.idempotencyKey = `command-${command.slice(1)}-${commitBeforeReply}-${failAppend}`;
    using append = failAppend
      ? vi
          .spyOn(transcriptInject, "appendInjectedAssistantMessageToTranscript")
          .mockResolvedValueOnce({ ok: false, error: "transcript unavailable" })
      : undefined;
    try {
      const response = await fixture.send(
        undefined,
        undefined,
        fixture.params,
        handleDirectExternalChatSend,
      );
      expect(response.mock.calls[0]?.[0]).toBe(true);
      await fixture.finishDispatch();
      const entry = loadSessionEntry(fixture.scope);
      expect(entry).toBeDefined();
      expect(entry?.lifecycleRunId).toBeUndefined();
      if (command === "/status") {
        expect(entry).toMatchObject({
          status: "done",
          lastRunId: "prior-agent-run",
          activeWriterRunId: "prior-agent-run",
          startedAt: 10,
          endedAt: 33,
          runtimeMs: 23,
          lifecycleRevision: revision,
        });
      } else {
        expect(entry?.lifecycleRevision).toEqual(expect.stringMatching(/\S/));
        expect(entry?.lifecycleRevision).not.toBe(revision);
        expect(entry?.lastRunId).toBeUndefined();
        expect(entry?.runtimeMs).toBeUndefined();
      }
      if (append) {
        expect(append).toHaveBeenCalledOnce();
        const final = vi
          .mocked(fixture.context.broadcast)
          .mock.calls.find(
            ([event, payload]) => event === "chat" && asRecord(payload).state === "final",
          );
        expect(final?.[1]).toMatchObject({
          runId: fixture.params.idempotencyKey,
          message: {
            role: "assistant",
            excludeFromContext: true,
            __openclaw: { contextFreeCommand: true },
          },
        });
      } else {
        expect(fixture.context.logGateway.warn).not.toHaveBeenCalled();
      }
    } finally {
      await fixture.cleanup();
    }
  },
);
