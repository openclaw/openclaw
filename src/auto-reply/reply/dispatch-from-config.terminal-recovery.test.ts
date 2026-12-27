import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred, nextEventLoopTurn } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { FailoverError } from "../../agents/failover-error.js";
import { formatBillingErrorMessage } from "../../agents/failover/user-copy.js";
import { createAgentRunDirectAbortError } from "../../agents/run-termination.js";
import {
  readAgentRunTerminalError,
  readAgentRunTerminalOutcome,
} from "../../channels/turn/agent-run-terminal-outcome.js";
import { setVerbose } from "../../global-state.js";
import { onDiagnosticEvent, type DiagnosticEventPayload } from "../../infra/diagnostic-events.js";
import { applyLoggingConfig, flushLogger, resetLogger } from "../../logging/logger.js";
import {
  createReplyOperation,
  getSessionControllerOperation,
} from "../../sessions/session-controller.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import { testing as controllerTesting } from "../../sessions/session-controller.test-support.js";
import { exactToolGrant, projectToolGrant } from "../../shared/tool-grant.js";
import { withReplyDispatcher } from "../dispatch-dispatcher.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import { buildKnownAgentRunFailureReplyPayload } from "./agent-runner-failure-reply.js";
import {
  createDispatcher,
  diagnosticMocks,
  mocks,
  mockSessionStorePath,
  noAbortResult,
  resetPluginTtsAndThreadMocks,
  sessionStoreMocks,
  ttsMocks,
} from "./dispatch-from-config.shared.test-harness.js";
import type { DispatchFromConfigParams } from "./dispatch-from-config.types.js";
import { expectedNoQueuedReplyResult } from "./dispatch-result-expectations.test-support.js";
import { resetInboundDedupe } from "./inbound-dedupe.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
import {
  REPLY_OPERATION_RUN_STATE,
  type ReplyOperationRunState,
  resolveReplyOperationRunState,
} from "./reply-operation-run-state.js";
import { buildTestCtx } from "./test-ctx.js";

const { dispatchReplyFromConfig } = await import("./dispatch-from-config.js");

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

type ReplyResolver = NonNullable<DispatchFromConfigParams["replyResolver"]>;

const sessionKey = "agent:main:telegram:direct:1";
const sessionTarget = captureSessionTarget({
  storeScope: mockSessionStorePath,
  sessionKey,
  agentId: "main",
});

function createActiveOperation() {
  const operation = createReplyOperation({
    sessionKey,
    sessionId: "active-session",
    resetTriggered: false,
    target: sessionTarget,
  });
  operation.setPhase("running");
  return operation;
}

function createVisibleDispatchParams(
  replyResolver: ReplyResolver,
  overrides: Partial<Pick<DispatchFromConfigParams, "cfg" | "dispatcher" | "replyOptions">> = {},
) {
  return {
    ctx: buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
      OriginatingTo: "user:1",
      ChatType: "direct",
      SessionKey: sessionKey,
      MessageThreadId: "501.000",
      BodyForAgent: "second telegram direct turn",
    }),
    cfg: {},
    dispatcher: createDispatcher(),
    replyResolver,
    ...overrides,
  };
}

const adoptedOptions = () => ({ turnAdoptionLifecycle: { onAdopted: vi.fn(async () => {}) } });
function expectFailure(
  operation: ReturnType<typeof createReplyOperation> | undefined,
  cause: Error,
) {
  expect(operation?.result).toEqual({ kind: "failed", code: "run_failed", cause });
}

beforeEach(() => {
  controllerTesting.resetSessionControllerForTest();
  resetInboundDedupe();
  resetPluginTtsAndThreadMocks();
  mocks.routeReply.mockReset();
  mocks.routeReply.mockResolvedValue({ ok: true, delivered: true, messageId: "mock" });
  mocks.tryFastAbortFromMessage.mockReset();
  mocks.tryFastAbortFromMessage.mockResolvedValue(noAbortResult);
});

describe("dispatchReplyFromConfig visible admission recovery", () => {
  let failureEvents: Extract<
    DiagnosticEventPayload,
    { type: "message.processed" | "message.dispatch.completed" }
  >[];
  let unsubscribe: () => void;

  beforeEach(() => {
    resetLogger();
    setVerbose(false);
    vi.stubEnv("OPENCLAW_LOG_LEVEL", undefined);
    vi.stubEnv("OPENCLAW_TEST_FILE_LOG", "1");
    applyLoggingConfig({
      file: path.join(tempDirs.make("dispatch-diagnostics-"), "gateway.log"),
      consoleLevel: "silent",
    });
    failureEvents = [];
    unsubscribe = onDiagnosticEvent((event) => {
      if (event.type === "message.processed" || event.type === "message.dispatch.completed") {
        failureEvents.push(event);
      }
    });
    diagnosticMocks.forwardToRealPipeline = true;
    sessionStoreMocks.currentEntry = undefined;
    sessionStoreMocks.entriesBySessionKey.clear();
  });

  afterEach(async () => {
    await flushLogger();
    resetLogger();
    setVerbose(false);
    vi.unstubAllEnvs();
    unsubscribe();
    diagnosticMocks.forwardToRealPipeline = false;
    controllerTesting.resetSessionControllerForTest();
    resetInboundDedupe();
  });

  it("renders post-compaction context after dispatcher normalization", async () => {
    const dispatchParams = createVisibleDispatchParams(async () =>
      setReplyPayloadMetadata(
        { text: formatBillingErrorMessage(), isError: true },
        { postCompactionModelFailure: true },
      ),
    );

    await dispatchReplyFromConfig(dispatchParams);

    expect(dispatchParams.dispatcher.sendFinalReply).toHaveBeenCalledWith({
      text: `⚠️ Context compaction succeeded, but the later model request still failed. ${formatBillingErrorMessage().replace(/^⚠️\s*/u, "")}`,
      isError: true,
    });
  });

  it("delivers request affordability guidance once without another run", async () => {
    const rawError = `402 ${JSON.stringify({ error: { message: "This request requires more credits, or fewer max_tokens. You requested up to 217003 tokens, but can only afford 134896. To increase, visit https://openrouter.ai/settings/credits", code: 402 }, request: "PRIVATE_CANARY" })}`;
    const replyResolver = vi.fn<ReplyResolver>(
      async (sessionCtx) =>
        buildKnownAgentRunFailureReplyPayload({
          err: new FailoverError("Provider billing failure", {
            reason: "billing",
            provider: "openrouter",
            model: "fixture/model",
            rawError,
          }),
          sessionCtx,
          resolvedVerboseLevel: "off",
        }) ?? undefined,
    );
    const params = createVisibleDispatchParams(replyResolver);
    await dispatchReplyFromConfig(params);
    expect(replyResolver).toHaveBeenCalledOnce();
    expect(params.dispatcher.sendFinalReply).toHaveBeenCalledExactlyOnceWith({
      text: "⚠️ This request exceeds the available credit or spending allowance. Reduce the maximum output tokens (`max_tokens`), or check your account balance and key spending limit before trying again.",
      isError: true,
    });
    expect(params.dispatcher.sendBlockReply).not.toHaveBeenCalled();
    expect(params.dispatcher.sendToolResult).not.toHaveBeenCalled();
  });

  it.each([
    { name: "info", logging: { level: "info" }, detail: false },
    { name: "debug", logging: { level: "debug" }, detail: true },
  ] as const)("recovers a visible partial with $name diagnostics", async ({ logging, detail }) => {
    applyLoggingConfig({
      file: path.join(tempDirs.make("dispatch-diagnostic-level-"), "gateway.log"),
      consoleLevel: "silent",
      ...logging,
      redactPatterns: ["private-start-.*?-private-end"],
    });
    const secret = "sk-ant-abcdefghijklmnopqrstuvwxyz";
    const customSecret = `private-start-${"x".repeat(2_500)}-private-end`;
    const resolverError = new Error(
      `provider failed after partial: ${secret} ${customSecret} preserved-after-redaction ${"🦞".repeat(1_100)}`,
    );
    const textReads: string[] = [];
    let replyOperation: ReturnType<typeof createReplyOperation> | undefined;
    const replyResolver: ReplyResolver = async (_ctx, options) => {
      replyOperation = options?.replyOperation;
      options?.onAgentRunStart?.("failed-run");
      let text = "";
      for (let index = 0; index < 256; index++) {
        await options?.onPartialReply?.({
          get text() {
            textReads.push(text);
            return text;
          },
        });
        text += index ? "x" : "partial telegram reply";
      }
      throw resolverError;
    };
    const dispatchParams = createVisibleDispatchParams(replyResolver, {
      cfg: { diagnostics: { enabled: true } },
      replyOptions: { onPartialReply: vi.fn(async () => (detail ? true : undefined)) },
    });

    const result = await dispatchReplyFromConfig(dispatchParams);
    expect(textReads).toEqual(["", "partial telegram reply"]);
    expectFailure(replyOperation, resolverError);
    expect(result.queuedFinal).toBe(true);
    expect(readAgentRunTerminalOutcome(result)).toBe("failed");
    expect(failureEvents.map((event) => event.type).toSorted()).toEqual([
      "message.dispatch.completed",
      "message.processed",
    ]);
    for (const event of failureEvents) {
      expect(event).toMatchObject({
        outcome: "error",
        sessionKey,
        error: detail ? expect.stringContaining("preserved-after-redaction") : undefined,
      });
      expect(JSON.stringify(event)).not.toContain(secret);
      expect(JSON.stringify(event)).not.toContain("x".repeat(64));
      if (detail) {
        expect(event.error?.length).toBeLessThanOrEqual(2_048);
        expect(event.error?.isWellFormed()).toBe(true);
      }
    }
    expect(dispatchParams.dispatcher.sendFinalReply).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "OpenClaw couldn’t finish this reply.",
      }),
    );
  });

  it.each([
    { outcome: "completed", preview: false, notice: false },
    { outcome: "completed", preview: true, notice: false },
    { outcome: "failed", preview: false, notice: true },
    { outcome: "run_failed", preview: false, notice: true },
  ] as const)("recovers after final tool delivery ($outcome, preview=$preview)", async (row) => {
    const onObservedReplyDelivery = vi.fn();
    const params = createVisibleDispatchParams(
      async (_ctx, options) => {
        await options?.turnAdoptionLifecycle?.onAdopted();
        if (row.preview) {
          await options?.onPartialReply?.({ text: "preview" });
        }
        options?.replyOperation?.markSourceReplyDelivered();
        const error = new Error("settlement failed");
        if (row.outcome === "run_failed") {
          options?.replyOperation?.fail("run_failed", error);
        } else {
          options?.onAgentRunTerminalOutcome?.(row.outcome);
        }
        throw error;
      },
      {
        replyOptions: {
          ...adoptedOptions(),
          onObservedReplyDelivery,
          onPartialReply: row.preview ? vi.fn(async () => true) : undefined,
        },
      },
    );
    const result = await dispatchReplyFromConfig(params);
    expect(readAgentRunTerminalOutcome(result)).toBe("failed");
    if (row.notice) {
      expect(params.dispatcher.sendFinalReply).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ text: "OpenClaw couldn’t finish this reply.", isError: true }),
      );
      expect(onObservedReplyDelivery).not.toHaveBeenCalled();
    } else {
      expect(params.dispatcher.sendFinalReply).not.toHaveBeenCalled();
      expect(onObservedReplyDelivery).toHaveBeenCalledOnce();
    }
  });

  it("logs a static warning when the delivery observer rejects during dispatch recovery", async () => {
    const sentinel = "secret-dispatch-observer-sentinel";
    const onObservedReplyDelivery = vi.fn().mockRejectedValue(new Error(sentinel));
    applyLoggingConfig({
      file: path.join(tempDirs.make("dispatch-observer-failure-"), "gateway.log"),
      consoleLevel: "debug",
    });
    setVerbose(true);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const params = createVisibleDispatchParams(
        async (_ctx, options) => {
          await options?.turnAdoptionLifecycle?.onAdopted();
          options?.replyOperation?.markSourceReplyDelivered();
          options?.onAgentRunTerminalOutcome?.("completed");
          throw new Error("settlement failed");
        },
        {
          replyOptions: {
            ...adoptedOptions(),
            onObservedReplyDelivery,
          },
        },
      );
      const result = await dispatchReplyFromConfig(params);
      await nextEventLoopTurn();
      expect(readAgentRunTerminalOutcome(result)).toBe("failed");
      expect(params.dispatcher.sendFinalReply).not.toHaveBeenCalled();
      expect(onObservedReplyDelivery).toHaveBeenCalledOnce();
      const allOutput = [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]
        .flat()
        .map(String)
        .join("\n");
      const observerFailureWarnings = warnSpy.mock.calls.filter((call) =>
        call.map(String).join(" ").includes("Observed reply delivery callback failed"),
      );
      expect(allOutput).not.toContain(sentinel);
      expect(observerFailureWarnings).toHaveLength(1);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("rethrows post-run dispatch errors after a completed run with no visible reply", async () => {
    const resolverError = new Error("final delivery failed after completion");
    const replyResolver: ReplyResolver = async (_ctx, options) => {
      options?.onAgentRunTerminalOutcome?.("completed");
      throw resolverError;
    };

    await expect(dispatchReplyFromConfig(createVisibleDispatchParams(replyResolver))).rejects.toBe(
      resolverError,
    );
  });

  it.each([
    { allow: ["tts"], mode: "automatic", delivered: true },
    { allow: ["message"], mode: "message_tool_only", delivered: false },
  ] as const)(
    "uses $mode for a device notification with an exact grant",
    async ({ allow, mode, delivered }) => {
      const replyResolver = vi.fn<ReplyResolver>(async () => ({ text: "Download complete" }));
      const params = createVisibleDispatchParams(replyResolver, {
        cfg: { messages: { visibleReplies: "message_tool" } },
        replyOptions: projectToolGrant(exactToolGrant([...allow])),
      });
      params.ctx.InputProvenance = { kind: "internal_system", sourceTool: "device" };

      await dispatchReplyFromConfig(params);

      expect(params.dispatcher.sendFinalReply).toHaveBeenCalledTimes(delivered ? 1 : 0);
      if (delivered) {
        expect(params.dispatcher.sendFinalReply).toHaveBeenCalledWith(
          expect.objectContaining({ text: "Download complete" }),
        );
      }
      expect(replyResolver.mock.calls[0]?.[1]).toMatchObject({
        sourceReplyDeliveryMode: mode,
        sessionPromptSourceReplyDeliveryMode: "message_tool_only",
      });
    },
  );

  it("records a terminal agent failure before the first visible reply", async () => {
    const resolverError = new Error("provider failed before output");
    let replyOperation: ReturnType<typeof createReplyOperation> | undefined;
    const replyResolver: ReplyResolver = async (_ctx, options) => {
      replyOperation = options?.replyOperation;
      options?.onAgentRunTerminalOutcome?.("failed");
      throw resolverError;
    };
    const dispatchParams = createVisibleDispatchParams(replyResolver, {
      replyOptions: { sourceReplyDeliveryMode: "message_tool_only" },
    });

    const result = await dispatchReplyFromConfig(dispatchParams);

    expectFailure(replyOperation, resolverError);
    expect(result).toMatchObject(expectedNoQueuedReplyResult());
    expect(readAgentRunTerminalOutcome(result)).toBe("failed");
    expect(dispatchParams.dispatcher.sendFinalReply).not.toHaveBeenCalled();
  });

  it("records a stopped run as aborted, not completed", async () => {
    const replyResolver: ReplyResolver = async (_ctx, options) => {
      options?.onAgentRunStart?.("stopped-run");
      options?.onAgentRunTerminalOutcome?.("aborted");
      return undefined;
    };

    const result = await dispatchReplyFromConfig(createVisibleDispatchParams(replyResolver));

    expect(readAgentRunTerminalOutcome(result)).toBe("aborted");
  });

  it("reports a claimed reply cancelled by reset before the agent starts as aborted", async () => {
    const replyResolver: ReplyResolver = async (_ctx, options) => {
      expect(options?.replyOperation?.abort(createAgentRunDirectAbortError("reset"))).toBe(true);
      return undefined;
    };

    const result = await dispatchReplyFromConfig(createVisibleDispatchParams(replyResolver));

    expect(readAgentRunTerminalOutcome(result)).toBe("aborted");
  });

  it("records a run the user stops mid-turn as aborted", async () => {
    const replyResolver: ReplyResolver = async (_ctx, options) => {
      options?.onAgentRunStart?.("stopped-run");
      expect(options?.replyOperation?.abortByUser()).toBe(true);
      return undefined;
    };

    const result = await dispatchReplyFromConfig(createVisibleDispatchParams(replyResolver));

    expect(readAgentRunTerminalOutcome(result)).toBe("aborted");
  });

  it("records a run whose watchdog stall ends the turn as failed, not stopped", async () => {
    const replyResolver: ReplyResolver = async (_ctx, options) => {
      options?.onAgentRunStart?.("stalled-run");
      expect(options?.replyOperation?.abortForStall()).toBe(true);
      return undefined;
    };

    const result = await dispatchReplyFromConfig(createVisibleDispatchParams(replyResolver));

    expect(readAgentRunTerminalOutcome(result)).toBe("failed");
    expect(readAgentRunTerminalError(result)).toContain("stopped making progress");
  });

  it.each([
    ["group", true, true, "slack", true],
    ["group", false, false, "slack", false],
    ["direct", true, false, "discord", true],
    ["direct", false, false, "webchat", true],
  ] as const)(
    "settles an adopted %s failure (progress=%s, mentioned=%s, origin=%s)",
    async (chatType, progress, mentioned, origin, expectedFinal) => {
      const surface = origin === "webchat" ? "webchat" : "slack";
      sessionStoreMocks.currentEntry = { verboseLevel: "on" };
      const resolverError = new Error("private synthetic failure detail");
      const delivered: Array<{ kind: string; payload: ReplyPayload }> = [];
      const dispatcher = createReplyDispatcher({
        deliver: async (payload, { kind }) => {
          delivered.push({ kind, payload });
        },
      });
      mocks.routeReply.mockImplementation(async (raw) => {
        const { payload, replyKind: kind } = raw as { payload: ReplyPayload; replyKind: string };
        delivered.push({ kind, payload });
        return { ok: true, delivered: true };
      });
      const replyResolver: ReplyResolver = async (_ctx, options) => {
        await options?.turnAdoptionLifecycle?.onAdopted();
        if (progress) {
          await options?.onToolResult?.({
            text: "Got it. I am checking now.",
            isStatusNotice: true,
          });
          await dispatcher.waitForIdle();
          expect(delivered.map(({ kind }) => kind)).toEqual(["tool"]);
        }
        throw resolverError;
      };
      const params = createVisibleDispatchParams(replyResolver, {
        cfg: {
          diagnostics: { enabled: true },
          agents: { defaults: { silentReply: { group: "allow" } } },
        },
        dispatcher,
        replyOptions: adoptedOptions(),
      });
      Object.assign(params.ctx, {
        Provider: surface,
        Surface: surface,
        OriginatingChannel: origin,
        ChatType: chatType,
        WasMentioned: mentioned,
      });
      const result = await withReplyDispatcher({
        dispatcher,
        run: () => dispatchReplyFromConfig(params),
      });

      expect(delivered.map(({ kind }) => kind)).toEqual(
        expectedFinal ? (progress ? ["tool", "final"] : ["final"]) : [],
      );
      if (expectedFinal) {
        expect(delivered.at(-1)?.payload.isError).toBe(true);
        expect(delivered.at(-1)?.payload.text?.trim()).toBeTruthy();
      }
      expect(JSON.stringify(delivered)).not.toContain(resolverError.message);
      expect(readAgentRunTerminalOutcome(result)).toBe("failed");
      if (expectedFinal && origin !== surface) {
        expect(mocks.routeReply).toHaveBeenLastCalledWith(
          expect.objectContaining({
            channel: origin,
            to: "user:1",
            threadId: "501.000",
            replyKind: "final",
          }),
        );
      }
    },
  );

  it.each([false, true])(
    "retries ingress only when adoption was rejected (adopted=%s)",
    async (adopted) => {
      const resolverError = new Error("turn failed");
      const deliveryError = new Error("final preparation failed");
      const onAdopted = vi.fn(async () => {
        if (!adopted) {
          throw resolverError;
        }
      });
      const dispatcher = createReplyDispatcher({ deliver: vi.fn(async () => {}) });
      const replyResolver = vi.fn<ReplyResolver>(async (_ctx, options) => {
        await options?.turnAdoptionLifecycle?.onAdopted();
        throw resolverError;
      });
      const params = createVisibleDispatchParams(replyResolver, {
        dispatcher,
        replyOptions: { turnAdoptionLifecycle: { onAdopted } },
      });
      params.ctx.MessageSid = "adoption-retryability";
      if (adopted) {
        ttsMocks.maybeApplyTtsToPayload.mockRejectedValueOnce(deliveryError);
      }
      await expect(
        withReplyDispatcher({ dispatcher, run: () => dispatchReplyFromConfig(params) }),
      ).rejects.toBe(adopted ? deliveryError : resolverError);
      if (!adopted) {
        expect(dispatcher.getQueuedCounts()).toEqual({ tool: 0, block: 0, final: 0 });
      }
      replyResolver.mockResolvedValueOnce({ text: "retry succeeded" });
      await dispatchReplyFromConfig({ ...params, dispatcher: createDispatcher() });
      expect(replyResolver).toHaveBeenCalledTimes(adopted ? 1 : 2);
    },
  );

  it.each(["observed-delivery", "room-event"])(
    "does not add an adopted failure notice for %s",
    async (policy) => {
      const params = createVisibleDispatchParams(async (_ctx, options) => {
        await options?.turnAdoptionLifecycle?.onAdopted();
        if (policy === "observed-delivery") {
          await options?.onObservedReplyDelivery?.();
        }
        throw new Error("adopted failure");
      });
      params.ctx.MessageSid = "adopted-suppressed-failure";
      if (policy === "room-event") {
        params.ctx.InboundEventKind = "room_event";
      }
      const result = await dispatchReplyFromConfig({
        ...params,
        replyOptions: adoptedOptions(),
      });
      expect(readAgentRunTerminalOutcome(result)).toBe("failed");
      expect(params.dispatcher.sendFinalReply).not.toHaveBeenCalled();
    },
  );

  it("waits for the active producer despite a terminal session row", async () => {
    const activeOperation = createActiveOperation();
    const inspected = createDeferred();
    vi.spyOn(activeOperation.watchdog, "tick").mockImplementation(async () => {
      inspected.resolve();
      return { action: "observe", reason: "live raw owner" };
    });
    sessionStoreMocks.currentEntry = {
      sessionId: "active-session",
      status: "killed",
      updatedAt: Date.now(),
    };
    let resolverOperation: ReturnType<typeof createReplyOperation> | undefined;
    const replyResolver = vi.fn<ReplyResolver>(async (_ctx, options) => {
      resolverOperation = options?.replyOperation;
      options?.onAgentRunStart?.("successful-run");
      return { text: "telegram reply" };
    });
    const dispatchParams = createVisibleDispatchParams(replyResolver);
    let settled = false;

    const resultPromise = withReplyDispatcher({
      dispatcher: dispatchParams.dispatcher,
      run: () => dispatchReplyFromConfig(dispatchParams),
    }).then((result) => {
      settled = true;
      return result;
    });

    await inspected.promise;
    expect(activeOperation.result).toBeNull();
    expect(settled).toBe(false);
    expect(replyResolver).not.toHaveBeenCalled();
    activeOperation.complete();
    const result = await resultPromise;

    expect(result.queuedFinal).toBe(true);
    expect(result.counts).toEqual({ tool: 0, block: 0, final: 0 });
    expect(readAgentRunTerminalOutcome(result)).toBe("completed");
    if (!resolverOperation) {
      throw new Error("dispatch did not expose its reply operation");
    }
    await resolverOperation.ownerSettlement;
    expect(resolverOperation.watchdog.snapshot()).toMatchObject({
      current: false,
      phase: "settled",
    });
  });

  it.each<[boolean | undefined, boolean, boolean?, boolean?]>([
    [undefined, true],
    [false, true],
    [true, false],
    [true, false, true],
    [true, false, true, true],
  ] as const)(
    "sends the watchdog stall notice only as a last resort (continued=%s, notice=%s)",
    async (continued, notice, answered = false, steered = false) => {
      const resolverStarted = createDeferred();
      const continueStalledTurn = vi.fn(() => continued === true);
      let replyRunState: ReturnType<typeof resolveReplyOperationRunState>;
      const dispatchParams = createVisibleDispatchParams(async (_ctx, options) => {
        replyRunState = resolveReplyOperationRunState(options);
        if (replyRunState && continued !== undefined) {
          replyRunState.continueStalledTurn = continueStalledTurn;
        }
        const operation = getSessionControllerOperation(sessionKey);
        if (!operation) {
          throw new Error("dispatch did not bind its reply operation");
        }
        if (answered) {
          operation.markSourceReplyDelivered();
        }
        if (steered) {
          operation.markSteeredInputAccepted({ inboundAudio: false });
        }
        resolverStarted.resolve();
        await new Promise<void>((resolve) => {
          options?.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
        });
        const error = new Error("reply expired");
        error.name = "AbortError";
        throw error;
      });

      const dispatchPromise = dispatchReplyFromConfig(dispatchParams);
      await resolverStarted.promise;
      const operation = getSessionControllerOperation(sessionKey);
      expect(operation).toBeDefined();
      expect(operation?.abortForStall()).toBe(true);

      await expect(dispatchPromise).resolves.toMatchObject({ queuedFinal: notice });
      expect(continueStalledTurn).toHaveBeenCalledTimes(
        continued !== undefined && (!answered || steered) ? 1 : 0,
      );
      expect(replyRunState?.continueStalledTurn).toBeUndefined();
      if (notice) {
        expect(dispatchParams.dispatcher.sendFinalReply).toHaveBeenCalledWith({
          text: "⚠️ This turn was interrupted because it stopped making progress. Please try again.",
          isError: true,
        });
      } else {
        expect(dispatchParams.dispatcher.sendFinalReply).not.toHaveBeenCalled();
      }
    },
  );

  it("keeps a queued channel turn accepted when the busy session frees before final admission", async () => {
    const activeOperation = createActiveOperation();
    sessionStoreMocks.currentEntry = { sessionId: "active-session", updatedAt: Date.now() };
    const runState: ReplyOperationRunState = {};
    const dispatchParams = createVisibleDispatchParams(async () => {
      runState.admission = { status: "accepted", mode: "followup" };
      activeOperation.complete();
      return undefined;
    });

    await expect(
      dispatchReplyFromConfig({
        ...dispatchParams,
        replyOptions: {
          [REPLY_OPERATION_RUN_STATE]: runState,
          turnAdoptionLifecycle: { admission: "exclusive", onAdopted: () => {} },
        },
      }),
    ).resolves.toMatchObject({ queuedFinal: false });
    expect(dispatchParams.dispatcher.sendFinalReply).not.toHaveBeenCalled();
    expect(mocks.routeReply).not.toHaveBeenCalled();
  });
});
