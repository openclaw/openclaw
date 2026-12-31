import { afterEach, describe, expect, it, vi } from "vitest";
import { handleAgentExecutionError } from "../../auto-reply/reply/agent-runner-error-handler.js";
import type { AgentTurnParams } from "../../auto-reply/reply/agent-runner-execution.types.js";
import type { CliBackendLiveSessionHandle } from "../../plugins/cli-backend.types.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { FailoverError } from "../failover-error.js";
import { markFallbackCandidateSkipped } from "../fallback-skip-cache.js";
import { runWithModelFallback } from "../model-fallback-runner.js";
import { MODEL_FALLBACK_SKIPPED_CODE } from "../model-fallback.types.js";
import * as sessionSuspension from "../session-suspension.js";
import {
  createCliLiveSessionCapability,
  ensureCliLiveSessionMemory,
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

const registered: Array<() => void> = [];
afterEach(() => {
  for (const remove of registered.splice(0)) {
    remove();
  }
  vi.clearAllMocks();
});

function registerBusyLiveSession(sessionId: string): unknown {
  const context = buildPreparedCliRunContext({ provider: "claude-cli", sessionId });
  const capability = createCliLiveSessionCapability({
    context,
    argv: ["claude", "-p"],
    env: {},
    beginCapture: () => {},
    abortSignal: new AbortController().signal,
  });
  const handle: CliBackendLiveSessionHandle = {
    generation: sessionId,
    fingerprint: capability.fingerprint,
    isIdle: () => false,
    close: () => capability.remove(handle),
    waitForExit: async () => {},
  };
  try {
    capability.register(handle);
  } catch (error) {
    return error;
  }
  registered.push(() => capability.remove(handle));
  return undefined;
}

const LIVE_SESSION_LIMIT_COPY =
  "⚠️ This host is already running as many sessions as it allows, so it could not start another one. Try again after active conversations finish.";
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

async function presentFailure(
  error: unknown,
  controlUi: boolean,
  exec?: { stall?: boolean; started?: boolean; firstRefusedAtMs?: number },
) {
  let notice: unknown;
  const result = await handleAgentExecutionError({
    turn: {
      sessionKey: "agent:main:main",
      sessionCtx: { ChatType: "direct" },
      followupRun: {
        run: {
          sessionId: "session",
          inputProvenance: exec && { kind: "internal_system", sourceTool: "exec" },
          internalEventExecution: {
            execCompletion: exec && !exec.stall ? true : undefined,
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
    threadBusyRetry: { attempts: 0, firstRefusedAtMs: exec?.firstRefusedAtMs },
    nativeWorkStarted: exec?.started ?? false,
    shouldSurfaceToControlUi: controlUi,
    timing: { logIfSlow: () => {} } as never,
    resolveVisibleReplyDelivery: async () => false,
    modelPatch: { fail: async () => {} },
  });
  if (result.kind === "retry") {
    return { retry: true, notice, message: undefined };
  }
  return { message: result.kind === "final" ? result.payload.text : undefined, notice };
}

describe("a local CLI live-session refusal versus a provider rate limit", () => {
  it("keeps the saved login usable and explains the host, not the provider", async () => {
    const refusal = await ensureCliLiveSessionMemory(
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

  it("rechecks the memory floor only when the admitted process was retired", async () => {
    const createCapability = () =>
      createCliLiveSessionCapability({
        context: buildPreparedCliRunContext({ provider: "claude-cli", sessionId: "replaced" }),
        argv: ["claude", "-p"],
        env: {},
        beginCapture: () => {},
        abortSignal: new AbortController().signal,
      });
    await expect(createCapability().restart()).resolves.toBeUndefined();

    expect(registerBusyLiveSession("replaced")).toBeUndefined();
    const settingsChange = createCapability();
    await expect(settingsChange.restart()).resolves.toBeUndefined();
    expect(settingsChange.current()).toBeUndefined();

    expect(registerBusyLiveSession("replaced")).toBeUndefined();
    const recovery = createCapability();
    recovery.current()?.close("restart");
    expect(recovery.current()).toBeUndefined();
    await expect(recovery.restart()).rejects.toMatchObject({
      code: "cli_live_session_host_memory",
    });
  });

  function refuseAtCapacity() {
    for (let index = 0; index < 16; index += 1) {
      expect(registerBusyLiveSession(`busy-${index}`)).toBeUndefined();
    }
    return registerBusyLiveSession("over-limit");
  }

  it("retries only unstarted exec completions and explains when the host stays full", async ({
    onTestFinished,
  }) => {
    const refusal = refuseAtCapacity();
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const waiting = presentFailure(refusal, true, {});
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await waiting).toEqual({ retry: true, notice: undefined });
    expect(await presentFailure(refusal, true, { stall: true })).toMatchObject({
      notice: LIVE_SESSION_LIMIT_COPY,
    });
    expect(await presentFailure(refusal, true, { started: true })).toMatchObject({
      notice: LIVE_SESSION_LIMIT_COPY,
    });
    expect(
      await presentFailure(refusal, true, { firstRefusedAtMs: Date.now() - 10 * 60_000 }),
    ).toMatchObject({ notice: expect.stringContaining("check the process result") });
  });

  it("keeps waiting for a slot when the fallback model is skipped for a recent sign-in failure", async ({
    onTestFinished,
  }) => {
    const refusal = refuseAtCapacity();
    const sessionId = "skipped-fallback";
    markFallbackCandidateSkipped({
      sessionId,
      provider: "backup-provider",
      model: "backup",
      reason: "auth",
      ttlMs: 60_000,
    });
    const run = vi.fn(async () => {
      throw refusal;
    });
    const summary = await runWithModelFallback({
      cfg: {},
      provider: "claude-cli",
      model: "sonnet",
      fallbacksOverride: ["backup-provider/backup"],
      manifestPlugins: [],
      sessionId,
      skipAuthProfileRuntime: true,
      run,
    }).catch((error: unknown) => error);
    expect(run).toHaveBeenCalledOnce();
    expect(summary).toMatchObject({ code: MODEL_FALLBACK_SKIPPED_CODE });

    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const waiting = presentFailure(summary, true, {});
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await waiting).toEqual({ retry: true, notice: undefined });
    expect(await presentFailure(summary, true, { started: true })).not.toHaveProperty("retry");
    expect(await presentFailure(summary, true, { stall: true })).not.toHaveProperty("retry");
  });

  it.each([
    { backup: "skipped", retryable: true, suspended: 0, handedOver: 1 },
    { backup: "skipped", retryable: false, suspended: 1, handedOver: 0 },
    { backup: "over quota", retryable: true, suspended: 1, handedOver: 0 },
  ])(
    "suspends $suspended times with the backup $backup and retryable=$retryable",
    async ({ backup, retryable, suspended, handedOver }) => {
      const refusal = refuseAtCapacity();
      using suspend = vi.spyOn(sessionSuspension, "suspendSession").mockResolvedValue(undefined);
      const sessionId = `suspension-${backup}-${retryable}`;
      if (backup === "skipped") {
        markFallbackCandidateSkipped({
          sessionId,
          provider: "backup-provider",
          model: "backup",
          reason: "auth",
          ttlMs: 60_000,
        });
      }
      const onCliSlotSuspension = vi.fn();
      await expect(
        runWithModelFallback({
          cfg: {},
          provider: "claude-cli",
          model: "sonnet",
          fallbacksOverride: ["backup-provider/backup"],
          manifestPlugins: [],
          sessionId,
          skipAuthProfileRuntime: true,
          onCliSlotSuspension: retryable ? onCliSlotSuspension : undefined,
          run: async (provider, model) => {
            throw provider === "claude-cli"
              ? refusal
              : new FailoverError("Quota exhausted", { reason: "rate_limit", provider, model });
          },
        }),
      ).rejects.toThrow("All models failed");
      expect(suspend).toHaveBeenCalledTimes(suspended);
      expect(onCliSlotSuspension).toHaveBeenCalledTimes(handedOver);
    },
  );

  it("explains the host's session limit instead of blaming the provider", async () => {
    const refusal = refuseAtCapacity();

    expect(refusal).toMatchObject({ reason: "overloaded", status: undefined });
    expect(await settleWithSavedLogin(refusal)).toEqual([]);
    for (const controlUi of [true, false]) {
      expect(await presentFailure(refusal, controlUi)).toEqual({
        message: LIVE_SESSION_LIMIT_COPY,
        notice: LIVE_SESSION_LIMIT_COPY,
      });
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
