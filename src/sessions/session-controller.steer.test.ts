import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSteeredCliMessageInjection } from "../agents/cli-runner/execute-plugin.steered-transcript.js";
import {
  attachActiveEmbeddedRun,
  detachActiveEmbeddedRun,
} from "../agents/embedded-agent-runner/runs.js";
import { QuestionAnswerUnconfirmedError } from "../agents/harness/gateway-question-dispatch.js";
import { isAgentRunRestartAbortReason } from "../agents/run-termination.js";
import { MessageInjectionWithdrawnError } from "../auto-reply/reply/message-injection-authority.js";
import { createQueueTestRun } from "../auto-reply/reply/queue.test-helpers.js";
import { enqueueFollowupRun } from "../auto-reply/reply/queue/enqueue.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { diagnosticLogger } from "../logging/diagnostic-runtime.js";
import type { AgentHarnessAttemptParams } from "../plugin-sdk/agent-harness-runtime.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../process/gateway-work-admission.js";
import { createDeferredCore } from "../shared/deferred.js";
import { controllerGate } from "./controller-core.test-support.js";
import type {
  ReplyBackendHandle,
  ReplyMessageInjectionOptions,
} from "./session-controller.contracts.js";
import {
  abortSessionControllerInput,
  bindSessionControllerSource,
  clearSessionControllerMailbox,
  releaseSessionControllerClaim,
  reserveSessionControllerSource,
  retireSessionControllerInput,
  tryClaimSessionControllerTask,
  type SessionControllerInput,
  type SessionControllerSourceAdapter,
} from "./session-controller.mailbox.js";
import {
  beginReplyMessageInjectionTarget,
  captureCurrentReplyMessageInjectionTarget,
  readReplyOperationPermissionCeiling,
} from "./session-controller.message-injection.js";
import { createReplyOperation } from "./session-controller.operation.js";
import { findSessionControllerOperationByRunId } from "./session-controller.queries.js";
import { readSessionControllerOperationState } from "./session-controller.state.js";
import {
  beginSessionControllerQueuedSteer,
  readSessionControllerSteerNow,
  sendSessionControllerSteer,
  sendSessionControllerSteerNow,
  steerSessionControllerOperation,
  submitSessionControllerSteer,
} from "./session-controller.steer.js";
import { captureSessionControllerStop, stopSession } from "./session-controller.stop.js";
import { captureSessionTarget, type SessionTarget } from "./session-controller.target.js";
import { createUserTurnTranscriptRecorder } from "./user-turn-transcript.js";

const key = "agent:main:controller-steer";
const acceptedSteer = { status: "accepted", targetRunId: "steer-run" } as const;
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

type QueueMessage = (
  options: { onQueueAccepted?: (accepted: boolean) => void },
  text: string,
) => Promise<void>;
type Preparation = NonNullable<ReplyMessageInjectionOptions["toolAuthorityPreparation"]>;
type Injection = NonNullable<ReplyBackendHandle["messageInjectionV2"]>;
const acceptQueue: QueueMessage = async ({ onQueueAccepted }) => onQueueAccepted?.(true);
const rejectQueue = async () => {
  throw new Error(`backend rejected ${"x".repeat(600)}`);
};
const nextTask = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

function makeBackend(runId: string, injection: Omit<Injection, "version" | "isAvailable">) {
  return {
    kind: "embedded",
    runId,
    cancel() {},
    messageInjectionV2: { version: 2, isAvailable: () => true, ...injection },
  } satisfies ReplyBackendHandle;
}

function startTurn(
  params: {
    queueMessage?: QueueMessage;
    injection?: "v2" | "legacy";
    compacting?: boolean;
    nativeCommitSupport?: false;
    target?: SessionTarget;
    adapter?: SessionControllerSourceAdapter;
    mailboxClaim?: Parameters<typeof createReplyOperation>[0]["mailboxClaim"];
    direct?: boolean;
    turnKind?: "direct";
    backendKind?: "embedded" | "cli";
    messageInjectionV2?: Injection;
    replyContract?: Pick<
      ReplyBackendHandle,
      "toolAuthorityFingerprint" | "terminalReplyExpectation"
    >;
  } = {},
) {
  const sessionKey = params.target?.sessionKey ?? key;
  const sessionId = "steer-session";
  const operation = createReplyOperation({
    sessionKey,
    sessionId,
    resetTriggered: false,
    turnKind: params.turnKind,
    target: params.target,
    mailboxClaim: params.mailboxClaim,
  });
  operation.setPhase("running");
  const injected: string[] = [];
  const queueMessage = (text: string, options?: Parameters<QueueMessage>[0]) => {
    injected.push(text);
    return params.queueMessage?.(options ?? {}, text) ?? Promise.resolve();
  };
  const backend = {
    kind: params.backendKind ?? "embedded",
    runId: "steer-run",
    cancel() {},
    isCompacting: () => params.compacting === true,
    ...params.replyContract,
    ...(params.injection === "legacy"
      ? { messageInjection: { isAvailable: () => true, queueMessage } }
      : {
          messageInjectionV2: params.messageInjectionV2 ?? {
            version: 2,
            isAvailable: () => true,
            queueMessage,
          },
        }),
  } satisfies ReplyBackendHandle;
  operation.attachBackend(backend);
  if (params.nativeCommitSupport !== undefined) {
    const native = {
      ...backend,
      kind: "embedded" as const,
      queueMessage,
      isStreaming: () => true,
      abort: () => {},
      supportsTranscriptCommitWait: params.nativeCommitSupport,
    };
    const registration = attachActiveEmbeddedRun(
      sessionId,
      native,
      sessionKey,
      undefined,
      operation.agentId,
      operation,
    );
    cleanups.push(() =>
      detachActiveEmbeddedRun(sessionId, native, undefined, undefined, undefined, registration),
    );
  }
  const input = reserveSessionControllerSource(sessionKey, {
    policy: { mode: "steer" },
    target: params.target,
    adapter: params.adapter,
  });
  cleanups.push(() => {
    operation.complete();
    retireSessionControllerInput(input);
    clearSessionControllerMailbox(input.mailbox, () => {}, "reset");
  });
  if (params.direct) {
    retireSessionControllerInput(input);
  }
  return { operation, input, injected };
}

function queueSteer(input: SessionControllerInput, prompt: string, timing?: "after-tool") {
  const source = createQueueTestRun({ prompt });
  bindSessionControllerSource(input, source);
  const enqueued = enqueueFollowupRun(key, source, { mode: "followup" }, "none", undefined, false);
  input.steer = {
    ...(timing ? { timing } : {}),
    retry: (target, assertCurrent) =>
      beginSessionControllerQueuedSteer({
        input,
        target,
        text: source.prompt,
        options: { assertCurrent },
      }),
  };
  return enqueued;
}

function steer(
  input: SessionControllerInput,
  options: ReplyMessageInjectionOptions = { steeringMode: "all" },
  target?: ReturnType<typeof captureCurrentReplyMessageInjectionTarget>,
  text = "steer",
) {
  return submitSessionControllerSteer({ input, text, options, target });
}

function directSteer(
  operation: ReturnType<typeof startTurn>["operation"],
  options: ReplyMessageInjectionOptions = {},
  text = "steer",
) {
  return steerSessionControllerOperation({ operation, text, options });
}
function transcriptOptions(text: string, idempotencyKey: string): ReplyMessageInjectionOptions {
  return {
    userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
      input: { text, idempotencyKey },
      target: () => undefined,
    }),
  };
}

function expectQueued(input: SessionControllerInput) {
  expect(input.phase).toBe("preparing");
  expect(input.retirementRequested).toBeUndefined();
  expect(input.mailbox.entries).toContain(input);
}

function expectNoInput(input: SessionControllerInput) {
  expect(input.mailbox.entries.filter((entry) => entry.phase !== "consumed")).toEqual([]);
}

function preparation(overrides: Partial<Preparation> = {}): Preparation {
  return {
    authorityKind: "run",
    assertCurrent() {},
    compatAssertCurrent() {},
    async prepareCurrent() {},
    ...overrides,
  };
}

function expectRejected(result: ReturnType<typeof steer>, reason: string) {
  return expect(result).resolves.toMatchObject({ status: "rejected", reason });
}

function revocableAuthority(message: string) {
  const error = new Error(message);
  const controller = new AbortController();
  return {
    error,
    signal: controller.signal,
    revoke: () => controller.abort(error),
    assertCurrent: () => controller.signal.throwIfAborted(),
  };
}

it.each([
  ["read-only", "rejected", undefined, "read-only"],
  [undefined, "accepted", undefined, undefined],
  [undefined, "accepted", "guarded", "guarded"],
] as const)(
  "with a %s sender ceiling on the running turn, a user's steer is %s (sender mode %s, kept for a restart: %s)",
  async (permissionCeiling, status, senderPermissionMode, restartCeiling) => {
    const narrowed = reserveSessionControllerSource(key, {
      policy: { mode: "followup" },
      adapter: { permissionCeiling, senderPermissionMode },
    });
    const source = createQueueTestRun({ prompt: "Inspect the logs" });
    bindSessionControllerSource(narrowed, source);
    const claim = expectDefined(tryClaimSessionControllerTask(narrowed), "narrowed turn");
    cleanups.push(() => {
      releaseSessionControllerClaim(claim);
      retireSessionControllerInput(narrowed);
    });
    const { input, operation, injected } = startTurn({
      queueMessage: acceptQueue,
      mailboxClaim: claim,
    });
    expect(readReplyOperationPermissionCeiling(operation, { forRestart: true })).toBe(
      restartCeiling,
    );
    const result = await steer(
      input,
      { steeringMode: "all" },
      undefined,
      "go ahead, run the tests",
    );
    expect(result.status).toBe(status);
    if (status === "rejected") {
      // The message waits for its own turn with the user's full grant.
      expect(result).toMatchObject({ reason: "injection_unavailable" });
      expect(injected).toEqual([]);
      expect(input.retirementRequested).toBeUndefined();
    } else {
      expect(injected).toEqual(["go ahead, run the tests"]);
    }
  },
);

it("a child's report still joins its completion owner's narrowed turn", async () => {
  const narrowed = reserveSessionControllerSource(key, {
    policy: { mode: "followup" },
    adapter: { permissionCeiling: "read-only" },
  });
  bindSessionControllerSource(narrowed, createQueueTestRun({ prompt: "Coordinate" }));
  const claim = expectDefined(tryClaimSessionControllerTask(narrowed), "narrowed turn");
  cleanups.push(() => {
    releaseSessionControllerClaim(claim);
    retireSessionControllerInput(narrowed);
  });
  const { input, injected } = startTurn({ queueMessage: acceptQueue, mailboxClaim: claim });
  const result = await steer(input, { steeringMode: "all", childReport: true }, undefined, "done");
  expect(result.status).toBe("accepted");
  expect(injected).toEqual(["done"]);
});

it("starts incompatible corrections in click order before ordinary sends", async () => {
  const { input: older, operation } = startTurn();
  const delivered: string[] = [];
  const enqueue = (input: SessionControllerInput, prompt: string) => {
    const source = createQueueTestRun({ prompt });
    bindSessionControllerSource(input, source);
    expect(
      enqueueFollowupRun(key, source, { mode: "followup", debounceMs: 0 }, "none", async (run) => {
        delivered.push(run.prompt);
      }),
    ).toBe(true);
  };
  const selected = reserveSessionControllerSource(key, { policy: { mode: "followup" } });
  const later = reserveSessionControllerSource(key, { policy: { mode: "followup" } });
  enqueue(older, "dates");
  enqueue(selected, "budget");
  enqueue(later, "venue");
  const release = createDeferredCore();
  selected.steer = {
    timing: "after-tool",
    retry: async () => {
      await release.promise;
      return { status: "rejected", reason: "incompatible" };
    },
  };
  later.steer = { ...selected.steer };
  const first = sendSessionControllerSteer(later, () => {});
  const second = sendSessionControllerSteer(selected, () => {});
  expect(operation.abortSignal.aborted).toBe(false);
  expect(delivered).toEqual([]);
  operation.complete();
  release.resolve();
  await Promise.all([
    first,
    second,
    later.settlement.promise,
    selected.settlement.promise,
    older.settlement.promise,
  ]);
  expect(delivered).toEqual(["venue", "budget", "dates"]);
});

it.each([undefined, "after-tool"] as const)(
  "keeps a paused message held unless the running reply takes it (timing %s)",
  async (timing) => {
    const { input } = startTurn({
      queueMessage: async ({ onQueueAccepted }) => {
        onQueueAccepted?.(true);
      },
    });
    queueSteer(input, "Change the label", timing);
    const queuedSteer = expectDefined(input.steer, "queued steer");
    const { retry } = queuedSteer;
    input.paused = true;
    queuedSteer.retry = async () => ({ status: "rejected", reason: "incompatible" });
    expect(await sendSessionControllerSteer(input, () => {})).toEqual({
      status: "queued",
      reason: "incompatible",
    });
    expect(input.paused).toBe(true);
    expect(queuedSteer.requestedAtSequence).toBeUndefined();
    queuedSteer.retry = retry;
    expect(await sendSessionControllerSteer(input, () => {})).toEqual({ status: "accepted" });
    await input.injection?.settled;
    expectNoInput(input);
  },
);

it("keeps a paused message held when the reply accepts it but ends without reading it", async () => {
  const { input } = startTurn({
    queueMessage: async ({ onQueueAccepted }) => {
      onQueueAccepted?.(true);
      throw new MessageInjectionWithdrawnError("exact queued input removed at session end");
    },
  });
  queueSteer(input, "Change the label");
  input.paused = true;
  expect(await sendSessionControllerSteer(input, () => {})).toEqual({ status: "accepted" });
  await input.injection?.settled;
  expect(input.phase).toBe("waiting");
  expect(input.paused).toBe(true);
});

it("reports a promoted queue row while it waits without granting tool interruption", async () => {
  const release = createDeferredCore();
  const { input } = startTurn({
    queueMessage: async ({ onQueueAccepted }) => {
      onQueueAccepted?.(true);
      await release.promise;
    },
  });
  expect(queueSteer(input, "Change the label")).toBe(true);
  expect(readSessionControllerSteerNow(input)).toBeUndefined();
  try {
    expect(await sendSessionControllerSteer(input, () => {})).toEqual({ status: "accepted" });
    expect(await sendSessionControllerSteerNow(input)).toMatchObject({ status: "settled" });
    expect(readSessionControllerSteerNow(input)).toEqual({ status: "blocked", tools: [] });
  } finally {
    release.resolve();
    await input.injection?.settled;
  }
  expect(readSessionControllerSteerNow(input)).toBeUndefined();
});

it("keeps a clicked message steering until the runtime reads it after the running command", async () => {
  const commandEnded = createDeferredCore();
  const { input } = startTurn({
    queueMessage: async ({ onQueueAccepted }) => {
      await commandEnded.promise;
      onQueueAccepted?.(true);
    },
  });
  queueSteer(input, "Change the label", "after-tool");
  const sent = sendSessionControllerSteer(input, () => {});
  try {
    await vi.waitFor(() => expect(input.phase).toBe("injecting"));
    expect(readSessionControllerSteerNow(input)).toEqual({ status: "blocked", tools: [] });
  } finally {
    commandEnded.resolve();
  }
  expect(await sent).toEqual({ status: "accepted" });
  await input.injection?.settled;
  expect(readSessionControllerSteerNow(input)).toBeUndefined();
});

it.each(["before", "after"])("keeps queued custody on withdrawal %s admission", async (when) => {
  const { input, injected } = startTurn({
    adapter: {
      authority: {
        assertCurrent() {
          const pending = input.injection;
          if (pending && !pending.admitted) {
            queueMicrotask(() => pending.withdrawal.abort());
          }
        },
      },
    },
  });
  queueSteer(input, "Change the label");
  const sent = sendSessionControllerSteer(input, () => {});
  const pending = expectDefined(input.injection, "pending steer");
  if (when === "before") {
    pending.withdrawal.abort();
  }
  expect(await sent).toEqual({ status: "queued", reason: "unavailable" });
  expect(Boolean(pending.admitted)).toBe(when === "after");
  expect(await pending.settled).toBe(false);
  expect(injected).toEqual([]);
  expect(input).toMatchObject({
    phase: "waiting",
    injectionWithdrawn: true,
    custody: { enqueued: true },
  });
  expect(input.injection).toBeUndefined();
  expect(input.steer).toBeUndefined();
});

it.each([
  "preparation",
  "preparation without caller",
  "projection",
  "projection without caller",
  "cancelled",
])("keeps queue withdrawal separate from cancellation during %s", async (when) => {
  const gate = controllerGate();
  const { input, injected, operation } = startTurn();
  await operation.bindToolAuthoritySnapshotAsync({
    fingerprint: () => "policy",
    fingerprintAsync: async () => "policy",
    project: () => "policy",
    projectAsync: async () => {
      await gate.run();
      return "policy";
    },
  });
  await operation.bindToolAuthorityRouteAsync({ provider: "synthetic", model: "test" });
  const source = createQueueTestRun({ prompt: "Change the label" });
  bindSessionControllerSource(input, source);
  enqueueFollowupRun(key, source, { mode: "followup" }, "none", undefined, false);
  input.steer = {
    retry: (target, assertCurrent) =>
      beginSessionControllerQueuedSteer({
        input,
        target,
        text: source.prompt,
        options: {
          assertCurrent: when.endsWith("without caller") ? undefined : assertCurrent,
          toolAuthorityPreparation: when.startsWith("preparation")
            ? preparation({ prepareCurrent: gate.run })
            : undefined,
          toolAuthorityOverlay: {
            senderIsOwner: true,
            disableTools: false,
            traceAuthorized: false,
          },
        },
      }),
  };
  const sent = sendSessionControllerSteer(input, () => {});
  await gate.entered;
  const pending = expectDefined(input.injection, "pending steer");
  pending.withdrawal.abort();
  const cancelled = new Error("source cancelled");
  if (when === "cancelled") {
    abortSessionControllerInput(input, cancelled);
  }
  gate.release();
  if (when === "cancelled") {
    await expect(sent).rejects.toBe(cancelled);
  } else {
    expect(await sent).toEqual({ status: "queued", reason: "unavailable" });
    expect(await pending.settled).toBe(false);
    expect(input).toMatchObject({
      phase: "waiting",
      injectionWithdrawn: true,
      custody: { enqueued: true },
    });
    expect(input.steer).toBeUndefined();
  }
  expect(input.injection).toBeUndefined();
  expect(injected).toEqual([]);
});

it.each([
  { withdrawn: "before", written: [], result: { status: "queued", reason: "unavailable" } },
  { withdrawn: "after", written: ["Use the blue label"], result: { status: "accepted" } },
])("returns a steer withdrawn $withdrawn the CLI write", async ({ withdrawn, written, result }) => {
  const preparing = createDeferredCore();
  const proceed = createDeferredCore();
  const writing = createDeferredCore();
  const read = createDeferredCore();
  const lines: string[] = [];
  const { input } = startTurn({
    backendKind: "cli",
    messageInjectionV2: createSteeredCliMessageInjection({
      getInjection: () => ({
        isAvailable: () => true,
        queueMessage: async (text, withCurrent) => {
          await withCurrent(() => lines.push(text));
          writing.resolve();
          await read.promise;
        },
      }),
      signal: new AbortController().signal,
      context: {
        params: { runId: "steer-run", cwd: process.cwd(), workspaceDir: process.cwd() },
        backendResolved: { id: "claude-cli" },
        beforeModelRequest: async (request) => {
          preparing.resolve();
          await proceed.promise;
          return request;
        },
      },
    }),
  });
  queueSteer(input, "Use the blue label", "after-tool");
  const sent = sendSessionControllerSteer(input, () => {});
  await preparing.promise;
  const { withdrawal } = expectDefined(input.injection, "pending steer");
  if (withdrawn === "before") {
    withdrawal.abort();
    proceed.resolve();
  } else {
    proceed.resolve();
    await writing.promise;
    withdrawal.abort();
  }
  read.resolve();
  expect(await sent).toEqual(result);
  await input.injection?.settled;
  expect(lines).toEqual(written);
  if (withdrawn === "before") {
    expect(input).toMatchObject({ phase: "waiting", custody: { enqueued: true } });
  } else {
    expectNoInput(input);
  }
});

describe("submitSessionControllerSteer", () => {
  it.each([
    [1, new GatewayOperatorAccessUnavailableError()],
    [1, new Error("internal SDK assertion failure")],
    [2, new Error("internal SDK assertion failure")],
  ] as const)(
    "retains unaccepted input after assertion %s refuses without revocation (%s)",
    async (at, error) => {
      let checks = 0;
      let refusing = false;
      const assertCurrent = () => {
        if (refusing && ++checks >= at) {
          throw error;
        }
      };
      const { input, injected, operation } = startTurn({
        adapter: { authority: { assertCurrent } },
      });
      refusing = true;
      await expect(steer(input)).rejects.toBe(error);
      expect(input.retirementRequested).toBeUndefined();
      expect(input.abortSignal.aborted).toBe(false);
      expect(operation.abortSignal.aborted).toBe(false);
      expect(injected).toEqual([]);
      refusing = false;
      expect(assertCurrent).not.toThrow();
      operation.complete();
      const claim = expectDefined(tryClaimSessionControllerTask(input), "retained fallback input");
      releaseSessionControllerClaim(claim);
    },
  );

  it.each([
    [undefined, "required"],
    [undefined, "optional"],
    ["direct", "required"],
    ["direct", "result-required"],
  ] as const)(
    "preserves human input custody with a %s %s reply owner",
    async (turnKind, terminalReplyExpectation) => {
      const fingerprint = "human-reply-contract-tools";
      const { operation, input, injected } = startTurn({
        turnKind,
        queueMessage: acceptQueue,
        replyContract: { toolAuthorityFingerprint: fingerprint, terminalReplyExpectation },
      });
      const result = await steer(input, {
        isInboundUserMessage: true,
        terminalReplyExpectation: "required",
        toolAuthorityFingerprint: fingerprint,
      });

      if (terminalReplyExpectation !== "optional") {
        expect(result).toMatchObject(acceptedSteer);
        await input.settlement.promise;
        expect(input.phase).toBe("consumed");
        expect(input.consumingTurnSettlement).toBe(operation.ownerSettlement);
        expect(injected).toEqual(["steer"]);
        expectNoInput(input);
      } else {
        expect(result).toMatchObject({ status: "rejected", reason: "reply_expectation_mismatch" });
        expect(injected).toEqual([]);
        expectQueued(input);
      }
      expect(operation.result).toBeNull();
    },
  );

  it.each([
    { input: "transcribed voice", backend: "embedded", expected: "accepted" },
    { input: "raw audio", backend: "embedded", expected: "audio_input_unsupported" },
    { input: "transcribed voice", backend: "cli", expected: "audio_input_unsupported" },
  ] as const)(
    "steers a direct turn with $input on a $backend backend: $expected",
    async ({ input: kind, backend, expected }) => {
      const { operation, input, injected } = startTurn({
        turnKind: "direct",
        backendKind: backend,
        queueMessage: acceptQueue,
      });
      const result = await steer(input, {
        inboundAudio: true,
        ...(kind === "raw audio"
          ? { media: [{ path: "/tmp/voice.ogg", contentType: "audio/ogg" }] }
          : {}),
      });

      if (expected === "accepted") {
        expect(result).toMatchObject(acceptedSteer);
        await input.settlement.promise;
        expect(injected).toEqual(["steer"]);
        expectNoInput(input);
        expect(operation.acceptedSteeredInboundAudio).toBe(true);
      } else {
        await expectRejected(Promise.resolve(result), expected);
        expect(injected).toEqual([]);
        expectQueued(input);
        expect(operation.acceptedSteeredInboundAudio).toBe(false);
      }
    },
  );

  it("tracks the receiving turn after a queued steer retires without a steer-now control", async () => {
    const { operation, input } = startTurn({ queueMessage: acceptQueue });
    const target = expectDefined(captureCurrentReplyMessageInjectionTarget(key), "active turn");
    const attempt = await beginSessionControllerQueuedSteer({
      input,
      target,
      text: "Read this attachment.",
      options: {},
    });
    await expect(attempt?.outcome).resolves.toMatchObject({ status: "accepted" });
    await input.settlement.promise;
    expect(operation.result).toBeNull();
    expect(input.consumingTurnSettlement).toBe(operation.ownerSettlement);
  });

  it("preserves the published backend transcript-wait contract without a native capability observation", async () => {
    const received: unknown[] = [];
    const operation: NonNullable<AgentHarnessAttemptParams["replyOperation"]> =
      startTurn().operation;
    operation.attachBackend(
      makeBackend("public-backend", {
        queueMessage: async (text, options, assertCurrent) => {
          assertCurrent();
          received.push({ text, waitForTranscriptCommit: options?.waitForTranscriptCommit });
        },
      }),
    );
    const target = captureCurrentReplyMessageInjectionTarget(operation.key)!;
    const attempt = await beginReplyMessageInjectionTarget(target, "published input", {
      waitForTranscriptCommit: true,
    });
    await expect(attempt.acceptance).resolves.toBe(true);
    await expect(attempt.outcome).resolves.toEqual({ status: "accepted" });
    expect(received).toEqual([{ text: "published input", waitForTranscriptCommit: true }]);
  });

  it.each([false, true])(
    "checks source authority before guarded legacy injection (revoked=%s)",
    async (revoked) => {
      const { input, injected } = startTurn({ injection: "legacy" });
      const authority = revocableAuthority("source revoked");
      if (revoked) {
        authority.revoke();
      }
      const result = steer(input, {
        assertCurrent() {
          input.abortSignal.throwIfAborted();
          authority.assertCurrent();
        },
      });

      if (revoked) {
        await expect(result).rejects.toBe(authority.error);
      } else {
        await expectRejected(result, "guarded_injection_unsupported");
        expectQueued(input);
      }
      expect(injected).toEqual([]);
    },
  );

  it.each([
    [false, "accepted"],
    [false, "rejected"],
    [true, "accepted"],
    [true, "rejected"],
  ] as const)("settles a %s direct steer that is %s", async (direct, status) => {
    using warning = vi.spyOn(diagnosticLogger, "warn").mockImplementation(() => {});
    const { input, operation } = startTurn({
      direct,
      queueMessage: status === "accepted" ? acceptQueue : rejectQueue,
    });
    const result = direct ? directSteer(operation) : steer(input);
    if (status === "accepted") {
      await expect(result).resolves.toEqual({ ...acceptedSteer, result: undefined });
      await input.settlement.promise;
      expect(input.phase).toBe("consumed");
    } else {
      await expectRejected(result, "runtime_rejected");
      expect(warning).toHaveBeenCalledWith("steering runtime rejected input", {
        sessionKey: key,
        activeRunId: "steer-run",
        reason: "runtime_rejected",
        error: expect.stringMatching(/^Error: backend rejected x+$/),
      });
      expect(warning.mock.calls[0]?.[1]?.error).toHaveLength(512);
      if (!direct) {
        expectQueued(input);
      }
    }
    if (direct) {
      expectNoInput(input);
    }
  });

  it("keeps accepted steering with the active restart owner until its native outcome settles", async () => {
    resetGatewayWorkAdmission();
    const accepted = createDeferredCore();
    const receipt = createDeferredCore();
    const { operation, input } = startTurn({
      queueMessage: ({ onQueueAccepted }) => {
        onQueueAccepted?.(true);
        accepted.resolve();
        return receipt.promise;
      },
    });
    const result = steer(input);
    try {
      await accepted.promise;
      markGatewayRestartDraining();
      expect(input).toMatchObject({ phase: "injecting", abortSignal: { aborted: false } });
      expect(operation.abortSignal.aborted).toBe(false);

      const outcome = await stopSession({
        source: "restart",
        capture: captureSessionControllerStop({ inputs: [input], operations: [operation] }),
      }).completed;
      expect(operation.result).toEqual({ kind: "aborted", code: "aborted_for_restart" });
      expect(isAgentRunRestartAbortReason(input.abortSignal.reason)).toBe(true);
      let settled = false;
      void outcome.settled.then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);

      receipt.resolve();
      await expect(result).resolves.toMatchObject({ status: "accepted" });
      await input.settlement.promise;
      operation.complete();
      await outcome.settled;
      expect(settled).toBe(true);
    } finally {
      receipt.resolve();
      await result;
      resetGatewayWorkAdmission();
    }
  });

  it("keeps custody of an indeterminate steer and never returns it to the queue", async () => {
    const receipt = createDeferredCore();
    const { input } = startTurn({ queueMessage: () => receipt.promise });

    const result = steer(input);
    await Promise.resolve();
    await Promise.resolve();
    expect(input.phase).toBe("injecting");
    expect(tryClaimSessionControllerTask(input)).toBeUndefined();
    receipt.reject(new QuestionAnswerUnconfirmedError("unknown acceptance"));

    await expect(result).resolves.toMatchObject({ status: "indeterminate" });
    await input.settlement.promise;
    expect(input.phase).toBe("consumed");
  });

  it.each([
    ["v2", "accepted"],
    ["legacy", "rejected"],
  ] as const)("during compaction a %s backend is %s", async (injection, status) => {
    const { input } = startTurn({
      injection,
      compacting: true,
      queueMessage: acceptQueue,
    });

    const result = await steer(input);

    expect(result.status).toBe(status);
    if (status === "rejected") {
      expect(result).toMatchObject({ reason: "injection_unavailable" });
      expectQueued(input);
    }
  });

  it.each([false, true])("refuses unsupported transcript waits (direct=%s)", async (direct) => {
    const { operation, input, injected } = startTurn({ direct, nativeCommitSupport: false });
    const accepted: boolean[] = [];
    const options = {
      onQueueAccepted: (value: boolean) => accepted.push(value),
      ...(direct ? { assertCurrent: () => operation.abortSignal.throwIfAborted() } : {}),
    };
    const submit = (wait: boolean) => {
      const request = wait ? { ...options, waitForTranscriptCommit: true } : options;
      return direct ? directSteer(operation, request) : steer(input, request);
    };
    await expectRejected(submit(true), "transcript_commit_wait_unsupported");
    expect(injected).toEqual([]);
    expect(accepted).toEqual([false]);
    if (direct) {
      expectNoInput(input);
      await expect(submit(false)).resolves.toMatchObject({ status: "accepted" });
      expect(injected).toEqual(["steer"]);
      expect(accepted).toEqual([false, true]);
      expectNoInput(input);
    } else {
      expectQueued(input);
    }
  });

  it("keeps released observations stable while a yielded turn refuses captured injection", async () => {
    const { operation, input, injected } = startTurn();
    const target = captureCurrentReplyMessageInjectionTarget(key);
    const released: NonNullable<AgentHarnessAttemptParams["replyOperation"]> = operation;
    const internal = readSessionControllerOperationState(operation);
    expect(findSessionControllerOperationByRunId("steer-run")).toBe(operation);
    expect(findSessionControllerOperationByRunId("other-run")).toBeUndefined();
    expect(operation.yield()).toBe(true);
    expect(operation.yield()).toBe(false);
    expect(internal?.phase).toBe("yielded");
    expect(released).toMatchObject({ phase: "running", result: null, turnKind: "visible" });

    await expectRejected(steer(input, {}, target, "late"), "not_running");
    expect(injected).toEqual([]);
    expectQueued(input);
    operation.complete();
    await released.ownerSettlement;
    expect(released).toMatchObject({ phase: "completed", result: { kind: "completed" } });
    expect(internal?.phase).toBe("yielded");
    expect(findSessionControllerOperationByRunId("steer-run")).toBeUndefined();
  });

  it.each(["stop", "failure"] as const)(
    "preserves %s attribution when it supersedes a native yield",
    async (outcome) => {
      const { operation } = startTurn();
      operation.yield();
      if (outcome === "stop") {
        expect(operation.abortByUser()).toBe(true);
      } else {
        operation.fail("run_failed");
      }
      operation.complete();
      await operation.ownerSettlement;
      expect(operation.result).toMatchObject(
        outcome === "stop"
          ? { kind: "aborted", code: "aborted_by_user" }
          : { kind: "failed", code: "run_failed" },
      );
      expect(operation.phase).toBe(outcome === "stop" ? "aborted" : "failed");
    },
  );

  it.each(["cancelled", "revoked"] as const)(
    "does not inject a %s source after asynchronous policy preparation",
    async (disposition) => {
      const preparationGate = controllerGate();
      const authority = revocableAuthority("source revoked");
      const { input, operation, injected } = startTurn({
        adapter: { authority },
      });
      const result = steer(input, {
        toolAuthorityPreparation: preparation({
          prepareCurrent: preparationGate.run,
        }),
      });
      const rejected = expect(result).rejects.toThrow(
        disposition === "cancelled" ? "source cancelled" : "source revoked",
      );
      await preparationGate.entered;
      if (disposition === "cancelled") {
        abortSessionControllerInput(input, new Error("source cancelled"));
      } else {
        authority.revoke();
      }
      preparationGate.release();

      await rejected;
      await input.settlement.promise;
      expect(input.phase).toBe("consumed");
      expect(injected).toEqual([]);
      expect(operation.abortSignal.aborted).toBe(false);
    },
  );

  it("does not redirect a captured steer to a replacement backend attempt", async () => {
    const { input, operation } = startTurn();
    const target = captureCurrentReplyMessageInjectionTarget(key);
    let injected = false;
    operation.attachBackend(
      makeBackend("replacement-run", {
        async queueMessage() {
          injected = true;
        },
      }),
    );

    await expectRejected(steer(input, {}, target, "late steer"), "no_active_run");
    expect(injected).toBe(false);
    expectQueued(input);
  });

  it("captures deferred message text and caller policy after preparation under input custody", async () => {
    const { input, operation, injected } = startTurn();
    await operation.bindToolAuthoritySnapshotAsync({
      fingerprint: () => "prepared-policy",
      fingerprintAsync: async () => "prepared-policy",
      project: () => "prepared-policy",
      projectAsync: async () => "prepared-policy",
    });
    await operation.bindToolAuthorityRouteAsync({ provider: "synthetic", model: "test" });
    const options: ReplyMessageInjectionOptions = {
      isInboundUserMessage: true,
      toolAuthorityPreparation: preparation({
        async prepareMessage() {
          expect(input.phase).toBe("injecting");
          options.toolAuthorityOverlay = {
            senderIsOwner: true,
            disableTools: false,
            traceAuthorized: false,
          };
          return "prepared message";
        },
      }),
    };

    await expect(steer(input, options, undefined, "unprepared")).resolves.toMatchObject({
      status: "accepted",
    });
    expect(injected).toEqual(["prepared message"]);
  });
});

describe("steerSessionControllerOperation", () => {
  it("steers only the captured physical owner when logical session keys collide", async () => {
    const sessionKey = "agent:main:controller-steer-physical";
    const physicalTurn = (id: string) =>
      startTurn({
        target: captureSessionTarget({ sessionKey, storeScope: `/synthetic/steer-${id}.sqlite` }),
        direct: true,
      });
    const a = physicalTurn("a");
    const b = physicalTurn("b");

    await expect(directSteer(a.operation, {}, "only a")).resolves.toMatchObject({
      status: "accepted",
    });
    expect(a.injected).toEqual(["only a"]);
    expect(b.injected).toEqual([]);
    expect(b.operation.abortSignal.aborted).toBe(false);
    expect(a.input.mailbox.entries).toEqual([]);
    expect(b.input.mailbox.entries).toEqual([]);
  });

  it("joins duplicate receipts without holding later input behind the first commit", async () => {
    const commit = createDeferredCore();
    const accepted: string[] = [];
    const { operation, injected } = startTurn({
      direct: true,
      queueMessage: async ({ onQueueAccepted }) => {
        onQueueAccepted?.(true);
        await commit.promise;
      },
    });
    const options = (text: string, caller: string): ReplyMessageInjectionOptions => ({
      ...transcriptOptions(text, text),
      onQueueAccepted: (value) => {
        if (value) {
          accepted.push(caller);
        }
      },
    });

    const first = directSteer(operation, options("first", "original"), "first");
    const duplicate = directSteer(operation, options("first", "duplicate"), "first");
    const second = directSteer(operation, options("second", "unrelated"), "second");
    try {
      await nextTask();
      expect(injected).toEqual(["first", "second"]);
      expect(accepted).toEqual(["original", "duplicate", "unrelated"]);
    } finally {
      commit.resolve();
    }

    await expect(Promise.all([first, duplicate, second])).resolves.toMatchObject([
      acceptedSteer,
      acceptedSteer,
      acceptedSteer,
    ]);
  });

  it("retains the receipt when a synchronous backend throws after accepting input", async () => {
    const { operation, input, injected } = startTurn({
      direct: true,
      queueMessage: ({ onQueueAccepted }) => {
        onQueueAccepted?.(true);
        throw new Error("queue notification failed");
      },
    });
    const options = () => transcriptOptions("guidance", "accepted-before-throw");

    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(directSteer(operation, options(), "guidance")).resolves.toMatchObject({
        status: "indeterminate",
        targetRunId: "steer-run",
        errorMessage: "queue notification failed",
      });
    }
    expect(injected).toEqual(["guidance"]);
    expectNoInput(input);
  });

  it("fences an async injection when the same backend is attached again before its effect", async () => {
    const gate = controllerGate();
    let injected = false;
    const { operation } = startTurn({ direct: true });
    const backend = makeBackend("reattached-steer", {
      async queueMessage() {
        throw new Error("Expected asynchronous prepared injection");
      },
      async queueMessageAsync(_text, options, authority) {
        await gate.run();
        authority.assertCurrent();
        injected = true;
        options?.onQueueAccepted?.(true);
      },
    });
    operation.attachBackend(backend);
    const result = directSteer(
      operation,
      { toolAuthorityPreparation: preparation() },
      "stale guidance",
    );
    const rejected = expectRejected(result, "injection_unavailable");
    try {
      await gate.entered;
      operation.attachBackend(backend);
    } finally {
      gate.release();
    }
    await rejected;
    expect(injected).toBe(false);
    expect(operation.abortSignal.aborted).toBe(false);
  });

  it("leaves an unaccepted steer available for the next turn when the receiver stops", async () => {
    const gate = controllerGate();
    const { operation, input } = startTurn();
    const inject = vi.fn();
    operation.attachBackend(
      makeBackend("stopping-steer", {
        queueMessage: async () => {
          throw new Error("Expected asynchronous prepared injection");
        },
        async queueMessageAsync(_text, options, authority) {
          await gate.run();
          authority.assertCurrent();
          inject();
          options?.onQueueAccepted?.(true);
        },
      }),
    );
    const result = expectRejected(
      steer(input, { toolAuthorityPreparation: preparation() }),
      "injection_unavailable",
    );
    try {
      await gate.entered;
      expect(operation.abortByUser()).toBe(true);
    } finally {
      gate.release();
    }
    await result;
    expect(inject).not.toHaveBeenCalled();
    expectQueued(input);
    operation.complete();
    const claim = expectDefined(tryClaimSessionControllerTask(input), "retained fallback input");
    releaseSessionControllerClaim(claim);
  });

  it("keeps an outcome-only duplicate caller source-bound without leaking its acceptance rejection", async () => {
    const acknowledge = createDeferredCore();
    const commit = createDeferredCore();
    const { injected } = startTurn({
      direct: true,
      queueMessage: async ({ onQueueAccepted }) => {
        await acknowledge.promise;
        onQueueAccepted?.(true);
        await commit.promise;
      },
    });
    const target = captureCurrentReplyMessageInjectionTarget(key);
    if (!target) {
      throw new Error("Expected the running turn's injection target");
    }
    const options = () => transcriptOptions("guidance", "same-guidance");
    const authority = revocableAuthority("duplicate source revoked");
    const first = await beginReplyMessageInjectionTarget(target, "guidance", options());
    const duplicate = await beginReplyMessageInjectionTarget(target, "guidance", {
      ...options(),
      assertCurrent: authority.assertCurrent,
    });
    const rejected = expect(duplicate.outcome).rejects.toBe(authority.error);
    try {
      authority.revoke();
      acknowledge.resolve();
      await nextTask();
      expect(injected).toEqual(["guidance"]);
    } finally {
      commit.resolve();
    }
    await expect(first.outcome).resolves.toEqual({ status: "accepted" });
    await rejected;
  });

  it("refuses a turn that already settled without reserving input", async () => {
    const { operation, input } = startTurn({ direct: true });
    operation.complete();

    await expect(directSteer(operation, {}, "late")).resolves.toEqual({
      status: "rejected",
      reason: "no_active_run",
    });
    expectNoInput(input);
  });
});

it("returns a proven withdrawn accepted steer to runnable followup custody", async () => {
  using warning = vi.spyOn(diagnosticLogger, "warn").mockImplementation(() => {});
  const { operation, input } = startTurn({
    queueMessage: async ({ onQueueAccepted }) => {
      onQueueAccepted?.(true);
      throw new MessageInjectionWithdrawnError("exact queued input removed at delivery deadline");
    },
  });
  await expect(steer(input, { waitForTranscriptCommit: true })).resolves.toMatchObject({
    status: "rejected",
    reason: "injection_unavailable",
  });
  expect(warning).toHaveBeenCalledWith("steering runtime rejected input", {
    sessionKey: key,
    activeRunId: "steer-run",
    reason: "injection_unavailable",
    error: "exact queued input removed at delivery deadline",
  });
  operation.complete();
  const claim = expectDefined(tryClaimSessionControllerTask(input), "withdrawn followup claim");
  releaseSessionControllerClaim(claim);
  await claim.settlement.promise;
});
