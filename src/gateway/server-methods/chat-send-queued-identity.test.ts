import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, expect, it, vi } from "vitest";
import {
  INTERNAL_RUNTIME_CONTEXT_BEGIN,
  INTERNAL_RUNTIME_CONTEXT_END,
} from "../../agents/internal-runtime-context.js";
import { createAgentRunDirectAbortError } from "../../agents/run-termination.js";
import { setReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import { createQueueTestRun } from "../../auto-reply/reply/queue.test-helpers.js";
import { enqueueFollowupRun } from "../../auto-reply/reply/queue/enqueue.js";
import { admitFollowupRunLifecycle } from "../../auto-reply/reply/queue/lifecycle.js";
import { clearFollowupQueue } from "../../auto-reply/reply/queue/state.js";
import type { QueuedFollowupReplyBatch } from "../../auto-reply/reply/queue/types.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  clearAgentRunContext,
  getAgentRunContext,
  registerAgentRunContext,
} from "../../infra/agent-run-registry.js";
import { createReplyOperation, type ReplyOperation } from "../../sessions/session-controller.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import {
  attachSessionControllerInputOperation,
  bindSessionControllerSource,
  claimSessionControllerInput,
  releaseSessionControllerClaim,
  retireSessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import {
  isRpcSourceQueued,
  requestRpcSourceCancellation,
  type RpcSourceRef,
} from "../../sessions/session-controller.rpc-sources.js";
import { prepareAgentWaitForTurn } from "../agent-turn/agent-wait.js";
import { createChatAbortOps } from "../chat-abort-ops.js";
import { abortChatRunById, registerChatAbortController } from "../chat-abort.js";
import { broadcastFor, createBroadcastPeer } from "../server-broadcast.test-support.js";
import {
  createDirectChatContext,
  createHistoryEventHandler,
  emitAgentEvent,
} from "../server-chat.agent-events.test-helpers.js";
import { broadcastChatDelta } from "./chat-broadcast.js";
import { projectChatCommandDisplay } from "./chat-command-display.js";
import { TINY_PNG_BASE64 } from "./chat-message.test-fixtures.js";
import { readChatSendDedupeResponse } from "./chat-send-reservation.js";
import { createChatSendTurnAdoptionLifecycle } from "./chat-send-turn-adoption.js";

const defaultSessionKey = "agent:main:queued-identity";
const ownedSources: RpcSourceRef[] = [];
const ownedOperations: ReplyOperation[] = [];

function replyBatch(
  runId: string,
  completion: QueuedFollowupReplyBatch["completion"],
  payloads: QueuedFollowupReplyBatch["payloads"] = [],
  originatingChannel = "webchat",
): QueuedFollowupReplyBatch {
  return { kind: "queued-followup", runId, originatingChannel, payloads, completion };
}

afterEach(async () => {
  for (const key of new Set(ownedSources.map(({ input }) => input.target?.sessionKey))) {
    if (key) {
      clearFollowupQueue(key, "reset");
    }
  }
  ownedOperations.splice(0).forEach((operation) => operation.complete());
  const sources = ownedSources.splice(0);
  for (const source of sources) {
    if (source.input.claim) {
      releaseSessionControllerClaim(source.input.claim);
    }
    retireSessionControllerInput(source.input);
  }
  await Promise.allSettled(sources.map((source) => source.input.settlement.promise));
  clearRuntimeConfigSnapshot();
});

function fixture(originatingChannel = "webchat", sessionKey = defaultSessionKey) {
  const identity = { sessionKey, sessionId: "session", agentId: "main" };
  const target = captureSessionTarget({
    storeScope: "/synthetic/queued-identity/sessions",
    sessionKey,
    incarnation: "session",
    agentId: "main",
  });

  const cfg = {};
  setRuntimeConfigSnapshot(cfg);
  const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
  async function waitResult(runId: string) {
    return (await prepareAgentWaitForTurn(context, { runId, timeoutMs: 0 }).wait()).result;
  }
  function register(runId: string) {
    const registration = registerChatAbortController({
      target,
      runId,
      ...identity,
      timeoutMs: 10_000,
    });
    if (!registration.registered) {
      throw new Error("Expected a new queued source");
    }
    ownedSources.push(registration.entry);
    return registration;
  }
  function enqueue(runId: string, dropPolicy: "old" | "new" = "old", cap = 10) {
    const { controller, entry: sourceRef } = register(runId);
    const adoption = createChatSendTurnAdoptionLifecycle({
      accountId: undefined,
      context,
      sourceRef,
      runId,
      controller,
      sessionKey,
      agentId: "main",
      originatingChannel,
      session: {
        agentId: "main",
        backingSessionId: "session",
        cfg,
        clientRunId: runId,
        sessionKey,
        sessionLoadOptions: { agentId: "main" },
      },
      hasCronCreatorAuthority: false,
      releaseSourceWorkAdmission: vi.fn(),
      retainWorkAdmission: () => vi.fn(),
    });
    const run = {
      ...createQueueTestRun({ prompt: runId, originatingChannel }),
      abortSignal: controller.signal,
      turnAdoptionLifecycle: adoption.lifecycle,
      onQueueDisposition: adoption.onQueueDisposition,
      queuedFollowupReplyDisposition: {
        kind: "deliver" as const,
        deliver: adoption.onQueuedFollowupReplyBatch,
      },
    };
    bindSessionControllerSource(sourceRef.input, run);
    enqueueFollowupRun(
      sessionKey,
      run,
      { mode: "collect", debounceMs: 0, cap, dropPolicy },
      "none",
      undefined,
      false,
    );
    return { run, adoption, controller, sourceRef };
  }
  const terminals = () =>
    vi
      .mocked(context.broadcast)
      .mock.calls.flatMap(([event, payload]) => (event === "chat" ? [payload] : []));
  const execution = async (sources: ReturnType<typeof enqueue>[] = []) => {
    const mailboxClaim = sources[0] ? await claimSessionControllerInput(sources[0].run) : undefined;
    const operation = createReplyOperation({
      mailboxClaim,
      target,
      ...identity,
      resetTriggered: false,
    });
    ownedOperations.push(operation);
    for (const queuedSource of sources) {
      attachSessionControllerInputOperation(queuedSource.run, operation);
    }
    return operation;
  };
  return { context, register, enqueue, terminals, execution, waitResult };
}

it("settles failed progress without retiring its transferred recovery delivery", async () => {
  const { context, enqueue, terminals } = fixture();
  const { adoption } = enqueue("progress-failure-B");
  const getRuntimeConfig = context.getRuntimeConfig;
  const failPreparation = () => {
    context.getRuntimeConfig = getRuntimeConfig;
    throw new Error("progress preparation failed");
  };
  context.getRuntimeConfig = failPreparation;
  const batch = replyBatch("progress-C", { kind: "progress" }, [{ text: "working" }]);
  await expect(adoption.onQueuedFollowupReplyBatch(batch)).rejects.toThrow(
    "progress preparation failed",
  );
  expect(terminals()).toEqual([]);
  expect(context.dedupe.get("chat:progress-failure-B")?.payload).toMatchObject({
    status: "accepted",
  });
  const retry = expectDefined(
    adoption.onQueuedFollowupReplyBatch.createSourceRetry,
    "transferred recovery delivery",
  )();
  context.getRuntimeConfig = failPreparation;
  await expect(
    adoption.onQueuedFollowupReplyBatch({
      ...batch,
      payloads: [],
      completion: { kind: "failed", error: "progress preparation failed" },
    }),
  ).rejects.toThrow("progress preparation failed");
  expect(terminals()).toMatchObject([{ runId: "progress-failure-B", state: "error" }]);
  await retry(replyBatch("recovery-C", { kind: "completed" }));
  expect(terminals()).toMatchObject([
    { runId: "progress-failure-B", state: "error" },
    { runId: "recovery-C", state: "final" },
  ]);
});

it("reports a queued answer kept out of its final to the source run's waiter", async () => {
  const { enqueue, terminals, execution, waitResult } = fixture();
  const runId = "queued-lookup";
  const answer = "The violet badger is ready.";
  const source = enqueue(runId);
  await execution([source]);
  await admitFollowupRunLifecycle(source.run);
  source.adoption.onRunStarted("queued-lookup-run");

  await source.adoption.onQueuedFollowupReplyBatch(
    replyBatch(
      "queued-lookup-run",
      { kind: "completed", terminalReply: { disposition: "visible", text: answer } },
      [setReplyPayloadMetadata({ text: answer }, { assistantMessageIndex: 1 })],
    ),
  );

  expect(terminals()).toMatchObject([{ runId, state: "final" }]);
  expect(JSON.stringify(terminals())).not.toContain(answer);
  expect(await waitResult(runId)).toMatchObject({
    runId,
    status: "ok",
    terminalReply: { disposition: "visible", text: answer },
  });
});

it("withdraws only the selected input before consumption", async () => {
  const { context, enqueue, terminals, execution } = fixture();
  const active = await execution();
  const first = enqueue("cancel-B1");
  const second = enqueue("cancel-B2");
  const releaseFirst = vi.fn();
  const releaseSecond = vi.fn();
  context.chatRunState.getOrCreate("cancel-B1").releaseBufferAuthority = releaseFirst;
  context.chatRunState.getOrCreate("cancel-B2").releaseBufferAuthority = releaseSecond;
  expect(requestRpcSourceCancellation(first.sourceRef, createAgentRunDirectAbortError("rpc"))).toBe(
    true,
  );
  expect(first.controller.signal.aborted).toBe(true);
  expect(second.controller.signal.aborted).toBe(false);
  expect(active.abortSignal.aborted).toBe(false);
  expect(isRpcSourceQueued(second.sourceRef)).toBe(true);
  expect(terminals()).toMatchObject([{ runId: "cancel-B1", state: "aborted" }]);
  expect(releaseFirst).toHaveBeenCalledOnce();
  expect(releaseSecond).not.toHaveBeenCalled();
  expect(context.chatRunState.runs.get("cancel-B1")?.releaseBufferAuthority).toBeUndefined();
});

it.each([1, 2])("waits for %i consumed inputs to settle after cancellation", async (count) => {
  const { context, enqueue, terminals, execution } = fixture();
  const source = enqueue(`running-B-${count}`);
  const primary = count === 1 ? source : enqueue(`primary-B-${count}`);
  await execution(primary === source ? [source] : [source, primary]);
  await admitFollowupRunLifecycle(source.run);
  if (primary !== source) {
    await admitFollowupRunLifecycle(primary.run);
  }
  primary.adoption.onRunStarted("running-C");
  requestRpcSourceCancellation(source.sourceRef, createAgentRunDirectAbortError("rpc"));
  expect(terminals()).toEqual([]);
  expect(context.dedupe.get(`chat:running-B-${count}`)?.payload).toMatchObject({
    status: "accepted",
  });
  await source.adoption.onQueuedFollowupReplyBatch(
    replyBatch("running-C", { kind: "aborted", stopReason: "aborted" }),
  );
  expect(terminals()).toMatchObject([{ runId: `running-B-${count}`, state: "aborted" }]);
});

it.each(["text", "tool media", "late provider completion"])(
  "settles a stopped queued input once after %s progress",
  async (progress) => {
    const { context, enqueue, terminals, execution, waitResult } = fixture();
    vi.mocked(context.addChatRun).mockImplementation(context.chatRunState.registry.add);
    vi.mocked(context.removeChatRun).mockImplementation(context.chatRunState.registry.remove);
    const runId = "consumed-stop";
    const source = enqueue(runId);
    const operation = await execution([source]);
    const releaseProvider = operation.retainExecution();
    try {
      const ownerFinished = vi.fn();
      void operation.ownerSettlement.then(ownerFinished);
      await admitFollowupRunLifecycle(source.run);
      source.adoption.onRunStarted("followup");
      expect(context.chatRunState.registry.peek("followup")?.clientRunId).toBe(runId);
      if (progress === "late provider completion") {
        operation.attachBackend({ kind: "embedded", runId: "followup", cancel: () => {} });
        registerAgentRunContext("followup", {});
        expectDefined(getAgentRunContext("followup"), "local run").localModelWait = {
          requestId: "local-request",
        };
      }
      const partial = "First paragraph.";
      if (progress === "tool media") {
        await source.adoption.onQueuedFollowupReplyBatch(
          replyBatch("followup", { kind: "progress", toolResult: true }, [
            { mediaUrl: `data:image/png;base64,${TINY_PNG_BASE64}` },
          ]),
        );
      }
      await source.adoption.onQueuedFollowupReplyBatch(
        replyBatch("followup", { kind: "progress" }, [{ text: partial }]),
      );
      expect(terminals().at(-1)).toMatchObject({ runId, state: "delta", deltaText: partial });
      const group = expectDefined(
        context.chatRunState.runs.get(runId)?.liveTextGroup,
        "live text group",
      );
      vi.mocked(context.broadcast).mockClear();
      const replay = () => readChatSendDedupeResponse(context.dedupe, runId)?.payload;

      const stop = { runId, stopReason: "rpc", diagnosticReason: "user-stop" } as const;
      if (progress === "text") {
        expect(
          abortChatRunById(createChatAbortOps(context), { ...stop, cancel: () => false }),
        ).toEqual({ aborted: false });
        expect(context.chatRunState.hasAbortMarker(runId)).toBe(false);
        expect(context.chatRunState.resolveBuffer(runId).text).toBe(partial);
        expect(terminals()).toEqual([]);
        expect(replay()).toEqual({ runId, status: "accepted" });
      }
      const staleProgress = source.adoption.onQueuedFollowupReplyBatch(
        replyBatch("followup", { kind: "progress" }, [{ text: "Stale progress." }]),
      );
      expect(abortChatRunById(createChatAbortOps(context), stop)).toEqual({ aborted: true });
      expect(operation.abortSignal.aborted).toBe(true);
      operation.complete();
      const receipt = {
        runId,
        state: "aborted",
        stopReason: "rpc",
        message: { content: [{ type: "text", text: partial }] },
        ...(progress === "late provider completion" ? { localModelMayStillBeFinishing: true } : {}),
      };
      expect(vi.mocked(context.broadcast).mock.calls.at(-1)?.[2]?.liveText?.group).toBe(
        group.signal,
      );
      expect(terminals()).toMatchObject([receipt]);
      const stopped = replay();
      expect(stopped).toMatchObject({
        runId,
        status: "timeout",
        summary: "aborted",
        stopReason: "aborted",
      });
      const wait = await waitResult(runId);
      expect(wait).toMatchObject({ runId, status: "error" });
      await staleProgress;
      await source.adoption.onQueuedFollowupReplyBatch(
        replyBatch("followup", { kind: "progress", toolResult: true }, [
          { mediaUrl: `data:image/png;base64,${TINY_PNG_BASE64}` },
        ]),
      );
      expect(terminals()).toMatchObject([receipt]);
      expect(ownerFinished).not.toHaveBeenCalled();
      releaseProvider();
      await operation.ownerSettlement;
      expect(ownerFinished).toHaveBeenCalledOnce();

      await source.adoption.onQueuedFollowupReplyBatch(
        progress === "late provider completion"
          ? replyBatch("followup", { kind: "completed" }, [
              { text: "Provider finished after Stop." },
            ])
          : replyBatch("followup", { kind: "aborted", stopReason: "aborted" }),
      );
      await source.adoption.lifecycle.onSettled?.();
      expect(context.chatRunState.registry.peek("followup")).toBeUndefined();
      await source.adoption.onQueuedFollowupReplyBatch(
        replyBatch("followup", { kind: "completed" }, [{ text: "Too late." }]),
      );
      expect(terminals()).toMatchObject([receipt]);
      expect(replay()).toEqual(stopped);
      expect(await waitResult(runId)).toEqual(wait);
      expect(context.chatRunState.hasAbortMarker(runId)).toBe(true);
      expect(context.chatRunState.resolveBuffer(runId).text).toBe("");
      expect(context.chatRunState.runs.get(runId)?.releaseBufferAuthority).toBeUndefined();
      expect(context.agentRunSeq.has(runId)).toBe(false);
    } finally {
      if (progress === "late provider completion") {
        clearAgentRunContext("followup");
      }
      releaseProvider();
    }
  },
);

it.each(["pacer", "transport"] as const)(
  "discards a native assistant delta pending in the %s on explicit queued Stop",
  async (pendingAt) => {
    const { context, enqueue, execution } = fixture();
    const runId = "queued-native-stop";
    const source = enqueue(runId);
    await execution([source]);
    await admitFollowupRunLifecycle(source.run);
    const fast = createBroadcastPeer<{
      runId: string;
      seq: number;
      state: string;
      deltaText?: string;
    }>("ready", true);
    const slow = createBroadcastPeer<(typeof fast.frames)[number]["payload"]>("held-write");
    const transport = broadcastFor([slow, fast]);
    const retiredAtTerminal: boolean[] = [];
    context.broadcast = (event, payload, opts) => {
      if (event === "chat" && (payload as { state?: string }).state === "aborted") {
        retiredAtTerminal.push(opts?.liveText?.group.aborted === true);
      }
      transport.broadcast(event, payload, opts);
    };
    const handler = await createHistoryEventHandler(context);
    const chat = (peer: typeof slow) =>
      peer.frames
        .filter((f) => f.event === "chat" && f.payload.runId === runId)
        .map((f) => f.payload);
    vi.useFakeTimers();
    try {
      const lead = "Previously visible.";
      const suffix = " Pending native suffix.";
      const emit = (seq: number, text: string, delta: string) =>
        emitAgentEvent(
          handler,
          runId,
          "assistant",
          { text, delta },
          { sessionKey: defaultSessionKey, agentId: "main", seq },
        );
      await emit(1, lead, lead);
      await emit(2, lead + suffix, suffix);
      expect(chat(fast)).toMatchObject([{ runId, seq: 1, state: "delta", deltaText: lead }]);
      expect(context.chatRunState.runs.get(runId)?.pendingTextFlushes).toMatchObject({
        chat: expect.anything(),
        agent: expect.anything(),
      });
      if (pendingAt === "transport") {
        vi.advanceTimersByTime(1000);
        expect(chat(fast).at(-1)).toMatchObject({
          runId,
          seq: 2,
          state: "delta",
          deltaText: suffix,
        });
        expect(transport.getBufferedAmount(slow.client.connId)).toBeGreaterThan(0);
      }
      expect(chat(slow)).toMatchObject([{ runId, seq: 1, state: "delta", deltaText: lead }]);
      const recipient = pendingAt === "pacer" ? fast : slow;
      const before = chat(recipient).length;
      const beforeNode = vi.mocked(context.nodeSendToSession).mock.calls.length;
      const group = expectDefined(
        context.chatRunState.runs.get(runId)?.liveTextGroup,
        "native group",
      );
      expect(group.signal.aborted).toBe(false);
      expect(
        abortChatRunById(createChatAbortOps(context), {
          runId,
          diagnosticReason: "user-stop",
          stopReason: "rpc",
        }),
      ).toEqual({ aborted: true });
      vi.advanceTimersByTime(1000);
      while (slow.callbacks.length) {
        slow.complete();
      }
      expect(retiredAtTerminal).toEqual([true]);
      expect(vi.mocked(context.nodeSendToSession).mock.calls.slice(beforeNode)).not.toContainEqual(
        expect.arrayContaining([
          "agent",
          expect.objectContaining({
            runId,
            seq: 2,
            stream: "assistant",
            data: expect.objectContaining({ delta: suffix }),
          }),
        ]),
      );
      expect(group.signal.aborted).toBe(true);
      expect(context.chatRunState.runs.get(runId)?.pendingTextFlushes).toBeUndefined();
      const after = chat(recipient).slice(before);
      expect(after).not.toContainEqual(
        expect.objectContaining({ runId, seq: 2, state: "delta", deltaText: suffix }),
      );
      expect(after).toMatchObject([
        {
          runId,
          seq: 3,
          state: "aborted",
          stopReason: "rpc",
          message: { content: [{ type: "text", text: lead + suffix }] },
        },
      ]);
    } finally {
      await handler.dispose();
      vi.useRealTimers();
    }
  },
);

it.each(["direct", "adopted"] as const)(
  "uses the same public Stop routing and metadata for %s inputs",
  async (kind) => {
    const sessionKey = "global";
    const runId = "global-stop-" + kind;
    const { context, register, enqueue, execution } = fixture("webchat", sessionKey);
    context.getRuntimeConfig = () => ({ agents: { entries: { main: {} } } });
    const requester = createBroadcastPeer("requester", true, { scopes: ["operator.admin"] });
    const reader = createBroadcastPeer("reader", true);
    const denied = createBroadcastPeer("no-read", true, { scopes: [] });
    const transport = broadcastFor([requester, reader, denied]);
    context.broadcast = vi.fn(transport.broadcast);
    context.broadcastToConnIds = transport.broadcastToConnIds;
    const queued = kind === "adopted" ? enqueue(runId) : undefined;
    const entry = queued?.sourceRef ?? register(runId).entry;
    if (queued) {
      await execution([queued]);
      await admitFollowupRunLifecycle(queued.run);
    }
    const privateText = "Setup code: synthetic-private-stop-code";
    const projection = projectChatCommandDisplay(
      { role: "assistant", content: [{ type: "text", text: privateText }] },
      "/pair",
      "requester",
    );
    const publicText = projection.message?.text;
    if (typeof publicText !== "string" || !projection.privateDisplay) {
      throw new Error("missing projected reply");
    }
    expect(publicText).not.toContain("synthetic-private-stop-code");
    broadcastChatDelta({
      context,
      runId,
      sessionKey,
      agentId: "main",
      text: publicText,
      isCurrent: () => true,
      privateDisplay: { ...projection.privateDisplay, deltaText: privateText },
    });
    expect(JSON.stringify(requester.frames)).toContain("synthetic-private-stop-code");
    expect(JSON.stringify(reader.frames)).not.toContain("synthetic-private-stop-code");
    const errorMessage = "exec tool validation failed: invalid arguments";
    entry.adapter.toolErrorSummary = errorMessage;
    vi.mocked(context.nodeSendToSession).mockClear();
    expect(
      abortChatRunById(createChatAbortOps(context), {
        runId,
        diagnosticReason: "user-stop",
        stopReason: "rpc",
      }),
    ).toEqual({ aborted: true });
    const frame = reader.frames.at(-1)?.payload;
    expect(frame).toMatchObject({
      runId,
      sessionKey,
      agentId: "main",
      state: "aborted",
      stopReason: "rpc",
      errorMessage,
      seq: 2,
      message: { role: "assistant", content: [{ type: "text", text: publicText }] },
    });
    expect(requester.frames.at(-1)?.payload).toEqual(frame);
    expect(denied.frames).toEqual([]);
    expect(vi.mocked(context.broadcast).mock.calls.at(-1)?.[2]?.sessionKeys).toEqual([
      "agent:main:global",
      "global",
    ]);
    expect(vi.mocked(context.nodeSendToSession).mock.calls).toEqual([
      ["agent:main:global", "chat", frame],
      ["global", "chat", frame],
    ]);
    expect(JSON.stringify(frame)).not.toContain("synthetic-private-stop-code");
  },
);

it.each(["before", "during"])(
  "does not publish a queued Stop hidden %s cancellation",
  async (when) => {
    const { context, enqueue, execution, terminals } = fixture();
    const runId = "hidden-queued-stop";
    const source = enqueue(runId);
    await execution([source]);
    await admitFollowupRunLifecycle(source.run);
    const hide = () =>
      registerAgentRunContext(runId, { isControlUiVisible: false, projectSessionMessages: false });
    try {
      if (when === "before") {
        hide();
        source.controller.signal.addEventListener("abort", () => clearAgentRunContext(runId), {
          once: true,
        });
      } else {
        source.controller.signal.addEventListener("abort", hide, { once: true });
      }
      expect(
        abortChatRunById(createChatAbortOps(context), {
          runId,
          stopReason: "rpc",
          diagnosticReason: "user-stop",
        }),
      ).toEqual({ aborted: true });
      expect(terminals()).toEqual([]);
      expect(context.nodeSendToSession).not.toHaveBeenCalled();
      expect(readChatSendDedupeResponse(context.dedupe, runId)?.payload).toMatchObject({
        status: "timeout",
        summary: "aborted",
      });
    } finally {
      clearAgentRunContext(runId);
    }
  },
);

it("publishes the full unsaved display and canvas, not saved or private text", async () => {
  const { context, enqueue, execution, terminals } = fixture();
  const runId = "queued-stop-display";
  const source = enqueue(runId);
  await execution([source]);
  await admitFollowupRunLifecycle(source.run);
  const tail = "visible-".repeat(1125);
  const canvas = {
    type: "canvas",
    preview: { kind: "canvas", surface: "assistant_message", render: "url", viewId: "preview" },
    rawText: null,
  } as const;
  const state = context.chatRunState;
  state.updateBuffer(runId, { itemId: "saved", text: "Already in the transcript." });
  state.retireBuffer(runId, ["saved"]);
  state.updateBuffer(runId, {
    itemId: "live",
    text: [
      INTERNAL_RUNTIME_CONTEXT_BEGIN,
      "Private runtime context.",
      INTERNAL_RUNTIME_CONTEXT_END,
      tail,
    ].join("\n"),
  });
  state.getOrCreate(runId).canvasBlocks = [canvas];
  expect(
    abortChatRunById(createChatAbortOps(context), {
      runId,
      stopReason: "rpc",
      diagnosticReason: "user-stop",
    }),
  ).toEqual({ aborted: true });
  const display = [{ type: "text", text: tail }, canvas];
  expect(terminals()).toMatchObject([
    { runId, state: "aborted", message: { content: display, openclawDisplayContent: display } },
  ]);
  expect(JSON.stringify(terminals())).not.toMatch(
    /Already in the transcript|Private runtime context|truncated/,
  );
});

it("keeps external-channel streaming separate from the input terminal", async () => {
  const { context, enqueue, terminals } = fixture("discord");
  const { adoption } = enqueue("channel-B");
  await adoption.lifecycle.onAdopted();
  adoption.onRunStarted("channel-C");
  expect(context.addChatRun).not.toHaveBeenCalled();
  const batch = replyBatch(
    "channel-C",
    { kind: "progress" },
    [{ text: "channel reply" }],
    "discord",
  );
  await adoption.onQueuedFollowupReplyBatch(batch);
  expect(terminals()).toEqual([]);
  await adoption.onQueuedFollowupReplyBatch({ ...batch, completion: { kind: "completed" } });
  expect(terminals()).toMatchObject([{ runId: "channel-B", state: "final", message: undefined }]);
});

it.each(["old", "new"] as const)(
  "terminalizes the dropped input with overflow policy %s",
  async (dropPolicy) => {
    const { context, enqueue, terminals, waitResult } = fixture();
    const first = `overflow-first-${dropPolicy}`;
    enqueue(first, dropPolicy, 1);
    const releaseFirst = vi.fn();
    context.chatRunState.getOrCreate(first).releaseBufferAuthority = releaseFirst;
    enqueue(`overflow-second-${dropPolicy}`, dropPolicy, 1);
    expect(releaseFirst).toHaveBeenCalledTimes(dropPolicy === "old" ? 1 : 0);
    if (dropPolicy === "old") {
      expect(context.chatRunState.runs.get(first)?.releaseBufferAuthority).toBeUndefined();
    }
    const dropped = `overflow-${dropPolicy === "old" ? "first" : "second"}-${dropPolicy}`;
    expect(terminals()).toMatchObject([
      {
        runId: dropped,
        state: "error",
        errorMessage:
          dropPolicy === "old"
            ? "Your queued message was dropped because the session queue is full."
            : "This message was not queued because the session queue is full.",
      },
    ]);
    expect(await waitResult(dropped)).toMatchObject({ runId: dropped, status: "error" });
  },
);
