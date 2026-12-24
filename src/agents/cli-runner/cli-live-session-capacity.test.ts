import { afterEach, describe, expect, it, vi } from "vitest";
import { handleAgentExecutionError } from "../../auto-reply/reply/agent-runner-error-handler.js";
import type { AgentTurnParams } from "../../auto-reply/reply/agent-runner-execution.types.js";
import * as agentEvents from "../../infra/agent-events.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { createAgentCommandLifecycle } from "../command/lifecycle.js";
import { FailoverError } from "../failover/error.js";
import { throwFallbackFailureSummary } from "../model-fallback-attempt.js";
import {
  createSessionLimitError,
  prepareCliLiveSessionStart,
} from "./cli-live-session-registry.js";
import { settlePreparedCliRun } from "./cli-run-settlement.js";
import { createCliExitFailoverError } from "./exit-error.js";

const authProfiles = vi.hoisted(() => ({
  markAuthProfileFailure: vi.fn<typeof import("../auth-profiles.js").markAuthProfileFailure>(
    async () => {},
  ),
  markAuthProfileSuccess: vi.fn(async () => {}),
}));
vi.mock("../auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles.js")>()),
  ...authProfiles,
}));
const hostMemory = vi.hoisted(() => ({ freeBytes: vi.fn(() => 128 * 1024 ** 2) }));
vi.mock("../../infra/host-memory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/host-memory.js")>()),
  readHostFreeMemoryBytes: hostMemory.freeBytes,
}));

afterEach(() => {
  vi.clearAllMocks();
});

const LIVE_SESSION_LIMIT_COPY =
  "⚠️ No session slot opened in time for this CLI attempt. Check for earlier results. If needed, resend your message after another session finishes.";
const HOST_MEMORY_COPY =
  "⚠️ This host is low on memory, so it could not start another session. Try again after active conversations finish.";

async function settleWithSavedLogin(error: unknown): Promise<string[]> {
  if (!(error instanceof Error)) {
    throw new TypeError("Expected a CLI failure", { cause: error });
  }
  const context = buildPreparedCliRunContext({ provider: "claude-cli", sessionId: "settle" });
  context.effectiveAuthProfileId = "claude-cli:default";
  context.authProfileStore = {
    version: 1,
    profiles: { "claude-cli:default": { type: "oauth", provider: "claude-cli" } },
  } as unknown as AuthProfileStore;
  await expect(settlePreparedCliRun({ context, run: () => Promise.reject(error) })).rejects.toBe(
    error,
  );
  return authProfiles.markAuthProfileFailure.mock.calls.map(([params]) => params.reason);
}

async function presentFailure(error: unknown, controlUi: boolean) {
  let notice: unknown;
  const result = await handleAgentExecutionError({
    turn: {
      sessionKey: "agent:main:main",
      sessionCtx: { ChatType: "direct" },
      followupRun: {
        run: {
          sessionId: "session",
          internalEventExecution: {
            onTerminalEvent: (event: { data: Record<string, unknown> }) => {
              notice = event.data.errorNotice;
            },
          },
        },
      },
    } as unknown as AgentTurnParams,
    error,
    toolExecutionStarted: false,
    runtimeConfig: {},
    runId: "run",
    state: {
      postCompactionModelAttempted: false,
      lifecycleGeneration: "1",
      turnStartedAtMs: Date.now(),
    } as never,
    liveModelSwitchRetries: 0,
    threadBusyRetry: { attempts: 0 },
    nativeWorkStarted: false,
    shouldSurfaceToControlUi: controlUi,
    timing: { logIfSlow: () => {} } as never,
    resolveVisibleReplyDelivery: async () => false,
    modelPatch: { fail: async () => {} },
  });
  return { message: result.kind === "final" ? result.payload.text : undefined, notice };
}

describe("a local CLI live-session refusal versus a provider rate limit", () => {
  it("keeps the saved login usable and explains the host, not the provider", async () => {
    const refusal = await prepareCliLiveSessionStart(
      buildPreparedCliRunContext({ provider: "claude-cli", sessionId: "starved" }),
      new AbortController().signal,
    ).catch((error: unknown) => error);

    expect(refusal).toMatchObject({ reason: "overloaded", status: undefined });
    expect(await settleWithSavedLogin(refusal)).toEqual([]);
    for (const controlUi of [true, false]) {
      expect(await presentFailure(refusal, controlUi)).toEqual({
        message: HOST_MEMORY_COPY,
        notice: HOST_MEMORY_COPY,
      });
    }
  });

  it("explains the host's session limit instead of blaming the provider", async () => {
    const refusal = createSessionLimitError(
      buildPreparedCliRunContext({ provider: "claude-cli", sessionId: "over-limit" }),
    );

    expect(refusal).toMatchObject({ reason: "overloaded", status: undefined });
    expect(await settleWithSavedLogin(refusal)).toEqual([]);
    for (const controlUi of [true, false]) {
      expect(await presentFailure(refusal, controlUi)).toEqual({
        message: LIVE_SESSION_LIMIT_COPY,
        notice: LIVE_SESSION_LIMIT_COPY,
      });
    }
  });

  it("limits a final CLI slot refusal to that attempt after an earlier provider failure", ({
    onTestFinished,
  }) => {
    const primary = { provider: "primary", model: "first" };
    const fallback = { provider: "claude-cli", model: "second" };
    const code = "cli_live_session_limit";
    const emit = vi.spyOn(agentEvents, "emitAgentEvent").mockImplementation(() => {});
    onTestFinished(() => {
      emit.mockRestore();
    });
    const lifecycle = createAgentCommandLifecycle({
      runId: "cli-fallback",
      lifecycleGeneration: () => "test-generation",
      startedAt: 100,
      state: { lifecycleFinishing: false, lifecycleEnded: false },
    });
    try {
      throwFallbackFailureSummary({
        label: "models",
        candidates: [
          { ...primary, routeOrigin: "requested", routeResolution: "raw" },
          { ...fallback, routeOrigin: "configured-fallback", routeResolution: "raw" },
        ],
        attempts: [
          { ...primary, status: 503, error: "Server failed after accepting the prompt" },
          { ...fallback, reason: "overloaded", code, error: "No available slot" },
        ],
        lastError: new FailoverError("No available slot", {
          ...fallback,
          reason: "overloaded",
          code,
        }),
        formatAttempt: (attempt) => attempt.error,
      });
    } catch (error) {
      lifecycle.emitBasicError(error);
    }
    const message = String(emit.mock.calls[0]?.[0].data.error);
    expect(message).toContain("No session slot opened in time for this CLI attempt");
    expect(message).toContain("Check for earlier results");
    expect(message).not.toContain("did not receive your message");
  });

  it("explains a previous process cleanup timeout without blaming another chat or the saved login", async () => {
    const failure = new FailoverError("Previous process cleanup timed out", {
      reason: "overloaded",
      code: "cli_live_session_cleanup_timeout",
      provider: "claude-cli",
    });
    const copy =
      "⚠️ The previous session for this chat did not finish closing in time. Check for earlier results before resending your message.";
    expect(await settleWithSavedLogin(failure)).toEqual([]);
    for (const controlUi of [true, false]) {
      expect(await presentFailure(failure, controlUi)).toEqual({ message: copy, notice: copy });
    }
  });

  it("keeps a provider rate limit attributed to the provider and its saved login", async () => {
    const limit = createCliExitFailoverError({
      context: { provider: "claude-cli", model: "sonnet" },
      candidates: [
        'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed the rate limit for your organization of 50 requests per minute."}}',
      ],
      retryEmptyFailure: false,
    });

    expect(limit).toMatchObject({ reason: "rate_limit", status: 429 });
    expect(await settleWithSavedLogin(limit)).toEqual(["rate_limit"]);
    for (const controlUi of [true, false]) {
      const { message, notice } = await presentFailure(limit, controlUi);
      expect(message).toMatch(/AI service|rate limit/i);
      expect(message).not.toMatch(/memory|host/i);
      expect(notice).toBe(message);
    }
  });
});
