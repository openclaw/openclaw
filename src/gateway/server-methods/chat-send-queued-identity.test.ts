import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, expect, it, vi } from "vitest";
import {
  INTERNAL_RUNTIME_CONTEXT_BEGIN,
  INTERNAL_RUNTIME_CONTEXT_END,
} from "../../agents/internal-runtime-context.js";
import { createAgentRunDirectAbortError } from "../../agents/run-termination.js";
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
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { TINY_PNG_BASE64 } from "./chat-message.test-fixtures.js";
import { readChatSendDedupeResponse } from "./chat-send-reservation.js";
import { createChatSendTurnAdoptionLifecycle } from "./chat-send-turn-adoption.js";

const sessionKey = "agent:main:queued-identity";
const identity = { sessionKey, sessionId: "session", agentId: "main" };
const target = captureSessionTarget({
  storeScope: "/synthetic/queued-identity/sessions",
  sessionKey,
  incarnation: "session",
  agentId: "main",
});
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
  clearFollowupQueue(sessionKey, "reset");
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

function fixture(originatingChannel = "webchat") {
  const cfg = {};
  setRuntimeConfigSnapshot(cfg);
  const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
  async function waitResult(runId: string) {
    return (await prepareAgentWaitForTurn(context, { runId, timeoutMs: 0 }).wait()).result;
  }
  function enqueue(runId: string, dropPolicy: "old" | "new" = "old", cap = 10) {
    const registration = registerChatAbortController({
      target,
      runId,
      ...identity,
      timeoutMs: 10_000,
    });
    if (!registration.registered) {
      throw new Error("Expected a new queued source");
    }
    const { controller, entry: sourceRef } = registration;
    ownedSources.push(sourceRef);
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
  return { context, enqueue, terminals, execution, waitResult };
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
