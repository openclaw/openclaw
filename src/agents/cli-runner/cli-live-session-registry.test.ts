import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type {
  CliBackendLiveSessionCapability,
  CliBackendLiveSessionHandle,
} from "../../plugins/cli-backend.types.js";
import { createOwnedStdioProcess, OwnedStdioCleanupError } from "../../process/owned-stdio.js";
import * as childAdapter from "../../process/supervisor/adapters/child.js";
import { formatSkillsForPromptCore } from "../../skills/loading/skill-contract.js";
import { materializeSkill } from "../../skills/loading/skill-materializer.js";
import type { SkillSnapshot } from "../../skills/types.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import { hasModelFallbackStop } from "../failover-error.js";
import { createAgentCleanupScope } from "../run-cleanup-timeout.js";
import {
  acceptsCliLiveSession,
  closeCliLiveSession,
  createCliLiveSessionCapability,
  disposeAllCliLiveSessions,
  prepareCliLiveSessionStart,
  finishCliLiveSessionTurn,
  getCliLiveSessionGeneration,
  restartCliLiveSession,
} from "./cli-live-session-registry.js";
import { settlePreparedCliRun } from "./cli-run-settlement.js";

const admissions: Array<ReturnType<typeof prepareSystemAgentRunAdmission>> = [];
const sessions = new Set<CliBackendLiveSessionHandle>();
let nextOwnerId = 0;

async function createOwner(
  options: {
    sessionId?: string;
    agentAccountId?: string;
    authProfileId?: string;
    generation?: string;
    idle?: boolean;
    deferExit?: boolean;
    cleanup?: () => Promise<void>;
    systemPrompt?: string;
    skillsSnapshot?: SkillSnapshot;
    capture?: { token: string; key: string };
    requiredGeneration?: string;
    args?: string[];
    env?: Record<string, string>;
    nativeLogin?: string;
    mcpConfigHash?: string;
    onProcessActivated?: (reused: boolean) => void;
  } = {},
) {
  const index = ++nextOwnerId;
  const sessionId = options.sessionId ?? `registry-session-${index}`;
  const sessionKey = `agent:main:${sessionId}`;
  const context = buildPreparedCliRunContext({
    provider: "claude-cli",
    agentId: "main",
    runId: `registry-run-${index}`,
    sessionId,
    sessionKey,
    ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
  });
  const admission = prepareSystemAgentRunAdmission(
    {},
    context.params.runId,
    "main",
    "registry-test",
  );
  context.params.skillsSnapshot = options.skillsSnapshot;
  context.params.agentAccountId = options.agentAccountId;
  context.effectiveAuthProfileId = options.authProfileId;
  context.preparedBackend.mcpConfigHash = options.mcpConfigHash;
  if (options.nativeLogin) {
    context.cliHistoryAdmission = {
      replaysHistory: true,
      accountFingerprint: options.nativeLogin,
      bindsNativeLogin: true,
    };
  }
  admissions.push(admission);
  context.params.admittedRunContext = await admission.admit("plugin-harness");
  const controller = new AbortController();
  context.params.abortSignal = controller.signal;
  const grant = options.capture
    ? {
        transportToken: options.capture.token,
        adoptProcessToken: vi.fn(),
        revokeProcessToken: vi.fn(),
        activate: vi.fn(),
        deactivate: vi.fn(),
      }
    : undefined;
  if (grant) {
    context.preparedBackend.mcpClientGrantCapture = grant;
  }
  const beginCapture = vi.fn();
  const capability: CliBackendLiveSessionCapability = createCliLiveSessionCapability({
    context,
    argv: ["claude", "-p", ...(options.args ?? [])],
    env: options.env ?? { PATH: "/usr/bin:/bin" },
    beginCapture,
    abortSignal: controller.signal,
    ...(options.cleanup ? { claimResources: () => options.cleanup } : {}),
    ...(options.capture ? { captureKey: options.capture.key } : {}),
    ...(options.requiredGeneration ? { requiredGeneration: options.requiredGeneration } : {}),
    ...(options.onProcessActivated ? { onProcessActivated: options.onProcessActivated } : {}),
  });
  const exited = createDeferred();
  const close = vi.fn(() => {
    capability.remove(session);
    if (!options.deferExit) {
      exited.resolve();
    }
  });
  const waitForExit = vi.fn(() => exited.promise);
  const session: CliBackendLiveSessionHandle = {
    generation: options.generation ?? `generation-${index}`,
    fingerprint: capability.fingerprint,
    isIdle: vi.fn(() => options.idle ?? false),
    close,
    waitForExit,
  };
  const register = () => {
    capability.register(session);
    sessions.add(session);
    return session;
  };
  return {
    admission,
    beginCapture,
    capability,
    close,
    context,
    controller,
    exited,
    grant,
    reserve: () => prepareCliLiveSessionStart(context, controller.signal),
    register,
    session,
    sessionId,
    sessionKey,
    waitForExit,
  };
}

async function registeredOwner(options: Parameters<typeof createOwner>[0] = {}) {
  const owner = await createOwner(options);
  await owner.reserve();
  owner.register();
  return owner;
}

afterEach(() => {
  for (const session of sessions) {
    session.close("restart");
  }
  sessions.clear();
  for (const admission of admissions.splice(0)) {
    admission.close();
  }
  vi.restoreAllMocks();
});

describe("generic plugin-owned live session registry", () => {
  it.each([{ agentAccountId: "telegram-account" }, { authProfileId: "different-profile" }])(
    "retires one conversation's conflicting process before replacement: %j",
    async (scope) => {
      const enteredGate = createEnteredGate();
      const original = await registeredOwner({
        ...scope,
        cleanup: enteredGate.wait,
      });
      const next = await createOwner({ sessionId: original.sessionId });

      let restarting: Promise<void> | undefined;
      try {
        expect(next.capability.current()).toBe(original.session);
        expect(next.capability.fingerprint).not.toBe(original.session.fingerprint);
        expect(() => next.capability.activate(original.session)).toThrow("admitted run");
        restarting = next.capability.restart();
        await enteredGate.entered;
        expect(() => next.register()).toThrow("cleanup has not settled");
      } finally {
        enteredGate.release();
        await restarting;
      }
      next.register();
      expect(original.capability.current()).toBe(next.session);
      expect(original.close).toHaveBeenCalledOnce();
    },
  );

  it.each<[NonNullable<Parameters<typeof createOwner>[0]>, boolean]>([
    [{}, true],
    [{ nativeLogin: "b".repeat(64) }, false],
    [{ nativeLogin: undefined }, false],
    [{ systemPrompt: "Changed system policy." }, false],
    [{ args: ["--resume", "native-session", "--effort", "max"] }, false],
    [{ env: { PATH: "/usr/bin:/bin", CLAUDE_CODE_EFFORT_LEVEL: "max" } }, false],
    [
      { mcpConfigHash: "stable", args: ["--resume", "native-session", "--mcp-config", "/tmp/b"] },
      true,
    ],
  ])("normalizes only transient process inputs: %j", async (overrides, equal) => {
    const shared = {
      systemPrompt: "Original system policy.",
      mcpConfigHash: overrides.mcpConfigHash,
      nativeLogin: "a".repeat(64),
    };
    const fresh = await createOwner({
      ...shared,
      args: [
        "--session-id",
        "native-session",
        ...(overrides.mcpConfigHash ? ["--mcp-config", "/tmp/a"] : []),
      ],
    });
    const resumed = await createOwner({
      ...shared,
      args: ["--resume", "native-session"],
      ...overrides,
    });
    expect(resumed.capability.fingerprint === fresh.capability.fingerprint).toBe(equal);
  });

  it("exposes only an active registered generation and never revives a removed owner", async () => {
    const owner = await createOwner({ generation: "generation-exact" });
    const identity = {
      backendId: "claude-cli",
      agentId: "main",
      sessionId: owner.sessionId,
      sessionKey: owner.sessionKey,
    };

    expect(getCliLiveSessionGeneration(identity)).toBeUndefined();
    await owner.reserve();
    owner.register();
    expect(getCliLiveSessionGeneration(identity)).toBe("generation-exact");

    owner.capability.remove(owner.session);
    expect(owner.capability.current()).toBeUndefined();
    expect(getCliLiveSessionGeneration(identity)).toBeUndefined();
  });

  it("lets a backend directly replace a warm handle only after cleanup releases its slot", async () => {
    const original = await registeredOwner({ deferExit: true });
    const next = await createOwner({ sessionId: original.sessionId });
    await next.reserve();
    expect(next.capability.current()).toBe(original.session);
    original.capability.remove(original.session);
    try {
      expect(() => next.register()).toThrow("cleanup has not settled");
    } finally {
      original.exited.resolve();
      await closeCliLiveSession(original.context, "restart");
    }
    next.register();
    expect(next.capability.current()).toBe(next.session);
  });

  it("reports only a process an earlier turn started as reused", async () => {
    const firstActivation = vi.fn();
    const original = await createOwner({ onProcessActivated: firstActivation });
    await original.reserve();
    original.register();
    original.capability.activate(original.session);
    expect(firstActivation).toHaveBeenCalledExactlyOnceWith(false);

    const nextActivation = vi.fn();
    const next = await createOwner({
      sessionId: original.sessionId,
      onProcessActivated: nextActivation,
    });
    next.capability.activate(original.session);
    expect(nextActivation).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("rejects registration after cancellation", async () => {
    const owner = await createOwner();
    owner.controller.abort();
    expect(() => owner.register()).toThrow();
    expect(
      getCliLiveSessionGeneration({
        backendId: "claude-cli",
        agentId: "main",
        sessionId: owner.sessionId,
        sessionKey: owner.sessionKey,
      }),
    ).toBeUndefined();
  });

  it.each(["current", "signal"] as const)(
    "honors cancellation after cross-route process cleanup (%s)",
    async (revoked) => {
      const enteredGate = createEnteredGate();
      const owner = await registeredOwner({
        agentAccountId: "telegram-account",
        cleanup: enteredGate.wait,
      });
      const restarting = await createOwner({ sessionId: owner.sessionId });
      const run = restarting.capability.restart();
      const observed = run.then(
        () => "restarted",
        (error: unknown) => error,
      );
      try {
        await enteredGate.entered;
        expect(() => restarting.register()).toThrow("cleanup has not settled");
        if (revoked === "signal") {
          restarting.controller.abort();
        }
      } finally {
        enteredGate.release();
      }
      expect(await observed).toEqual(
        revoked === "signal" ? expect.objectContaining({ name: "AbortError" }) : "restarted",
      );
      finishCliLiveSessionTurn(restarting.controller.signal);
      expect(owner.close).toHaveBeenCalledOnce();
    },
  );

  it.each(["retained", "registered"] as const)(
    "refuses replacement when the %s process has not exited by the cleanup deadline",
    async (ownerKind) => {
      const owner = await registeredOwner({ deferExit: true });
      const restarting =
        ownerKind === "retained" ? owner : await createOwner({ sessionId: owner.sessionId });
      restarting.context.params.oneShotCliRun = true;
      const replacement = vi.fn();
      const cleanupScope = createAgentCleanupScope();
      vi.useFakeTimers();
      const observed = cleanupScope
        .run(async () => {
          await restartCliLiveSession(restarting.context);
          replacement();
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      try {
        await vi.advanceTimersByTimeAsync(10_000);
        const failure = await observed;
        expect(failure).toBeInstanceOf(Error);
        expect(failure).toMatchObject({
          message: expect.stringContaining("resource replacement refused"),
        });
        expect(hasModelFallbackStop(failure)).toBe(true);
        expect(replacement).not.toHaveBeenCalled();
        expect(owner.close).toHaveBeenCalledOnce();
        expect(owner.capability.current()).toBeUndefined();
        expect(cleanupScope.outcome).toBe("uncertain");
        const next = await createOwner({ sessionId: owner.sessionId });
        next.context.params.oneShotCliRun = true;
        const nextRestart = next.capability.restart().then(
          () => undefined,
          (error: unknown) => error,
        );
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await nextRestart).toMatchObject({
          message: expect.stringContaining("resource replacement refused"),
        });
        expect(() => next.register()).toThrow("cleanup has not settled");
        owner.exited.resolve();
        await next.capability.restart();
        expect(() => next.register()).not.toThrow();
      } finally {
        owner.exited.resolve();
        await observed;
        vi.useRealTimers();
      }
    },
  );

  it("cancels a queued replacement during shutdown before predecessor exit", async () => {
    const original = await registeredOwner({ deferExit: true });
    const next = await createOwner({ sessionId: original.sessionId });
    vi.useFakeTimers();
    const settled = vi.fn();
    const disposed = vi.fn();
    const replacement = next.capability.restart().then(() => settled("started"), settled);
    let shutdown: Promise<unknown> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(original.close).toHaveBeenCalledWith("restart");
      shutdown = disposeAllCliLiveSessions().then(disposed);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "CLI live sessions are shutting down." }),
      );
      expect(disposed).not.toHaveBeenCalled();
    } finally {
      original.exited.resolve();
      await Promise.all([replacement, shutdown]);
      vi.useRealTimers();
    }
    expect(disposed).toHaveBeenCalledOnce();
    expect(settled).toHaveBeenCalledOnce();
    expect(() => next.register()).toThrow("requires a reserved slot");
  });

  it.each(["retiring", "warm"] as const)(
    "counts %s replacement against the internal deadline without reserving a late slot",
    async (state) => {
      const original = await registeredOwner({ deferExit: true });
      if (state === "retiring") {
        original.session.close("idle");
      }
      const next = await createOwner({ sessionId: original.sessionId });
      next.context.params.trigger = "event";
      vi.useFakeTimers();
      const settled = vi.fn();
      const scope = createAgentCleanupScope();
      const waiting = scope
        .run(() => (state === "warm" ? next.capability.restart() : next.reserve()))
        .then(() => settled("started"), settled);
      try {
        await vi.advanceTimersByTimeAsync(9_999);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ code: "cli_live_session_cleanup_timeout" }),
        );
        expect(hasModelFallbackStop(settled.mock.calls[0]?.[0])).toBe(true);
        expect(scope.outcome).toBe("uncertain");
      } finally {
        original.exited.resolve();
        await closeCliLiveSession(original.context, "restart");
        await waiting;
        vi.useRealTimers();
      }
      if (state === "retiring") {
        expect(() => next.register()).toThrow("requires a reserved slot");
      }
    },
  );

  it("does not stop fallback for a warm replacement that never began after the slot deadline", async () => {
    const first = await registeredOwner();
    for (let index = 1; index < 16; index++) {
      await registeredOwner();
    }
    const attempt = await createOwner();
    attempt.context.params.trigger = "event";
    vi.useFakeTimers();
    try {
      const refused = expect(attempt.reserve()).rejects.toMatchObject({
        code: "cli_live_session_limit",
      });
      await vi.advanceTimersByTimeAsync(10_000);
      await refused;
      await closeCliLiveSession(first.context, "restart");
      const warm = await registeredOwner({ sessionId: attempt.sessionId });
      const scope = createAgentCleanupScope();
      const error = await scope
        .run(() => attempt.capability.restart())
        .catch((reason: unknown) => reason);
      expect(error).toMatchObject({ code: "cli_live_session_limit" });
      expect(hasModelFallbackStop(error)).toBe(false);
      expect(scope.outcome).toBe("closed");
      expect(warm.close).not.toHaveBeenCalled();
      expect(warm.capability.current()).toBe(warm.session);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not charge a completed cleanup callback as a capacity wait on fresh retries", async () => {
    const prior = await registeredOwner();
    await closeCliLiveSession(prior.context, "restart");
    prior.context.params.trigger = "event";
    const onWait = vi.fn();
    vi.useFakeTimers();
    try {
      for (const delay of [0, 11_000]) {
        await vi.advanceTimersByTimeAsync(delay);
        const signal = new AbortController().signal;
        try {
          await prepareCliLiveSessionStart(prior.context, signal, onWait, true);
        } finally {
          finishCliLiveSessionTurn(signal);
        }
      }
      expect(onWait).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["timeout", "rejection"])(
    "keeps required cleanup on ordinary resume after predecessor %s",
    async (outcome) => {
      const original = await registeredOwner({ deferExit: true });
      original.session.close("idle");
      const next = await createOwner({ sessionId: original.sessionId });
      next.context.params.oneShotCliRun = true;
      const scope = createAgentCleanupScope();
      const failure = new Error("previous process failed");
      vi.stubEnv("OPENCLAW_AGENT_CLEANUP_TIMEOUT_MS", "250");
      vi.useFakeTimers();
      try {
        const finished = vi.fn();
        const pending = scope.run(next.reserve).then(() => finished("started"), finished);
        await vi.advanceTimersByTimeAsync(249);
        expect(finished).not.toHaveBeenCalled();
        expect(() => next.register()).toThrow("cleanup has not settled");
        if (outcome === "rejection") {
          original.exited.reject(failure);
        }
        await vi.advanceTimersByTimeAsync(1);
        expect(finished).toHaveBeenCalledExactlyOnceWith(
          outcome === "timeout"
            ? expect.objectContaining({
                message: expect.stringContaining("resource replacement refused"),
              })
            : failure,
        );
        await pending;
        expect(hasModelFallbackStop(finished.mock.calls[0]?.[0])).toBe(true);
        expect(scope.outcome).toBe("uncertain");
      } finally {
        original.exited.resolve();
        original.waitForExit.mockResolvedValue(undefined);
        next.controller.abort();
        vi.useRealTimers();
        vi.unstubAllEnvs();
        await disposeAllCliLiveSessions();
      }
    },
  );

  it.each([false, true])(
    "settles required cleanup before a memory refusal (cleanup fails: %s)",
    async (fails) => {
      const cleanup = createDeferred();
      const owner = await registeredOwner({ cleanup: () => cleanup.promise });
      const next = await createOwner({ sessionId: owner.sessionId });
      next.context.params.config = {
        agents: { defaults: { cliLiveSessionMinFreeMiB: Number.MAX_SAFE_INTEGER } },
      };
      owner.session.close("idle");
      const pending = next.reserve().catch((error: unknown) => error);
      const failure = new Error("previous resource cleanup failed");
      if (fails) {
        cleanup.reject(failure);
        expect(await pending).toBe(failure);
        expect(hasModelFallbackStop(failure)).toBe(true);
      } else {
        cleanup.resolve();
        const refusal = await pending;
        expect(refusal).toMatchObject({ code: "cli_live_session_host_memory" });
        expect(hasModelFallbackStop(refusal)).toBe(false);
      }
    },
  );

  it.each(["native", "ordinary plugin"])(
    "charges terminal owner loss without pinning a conversation or poisoning disposal: %s",
    async (kind) => {
      const cleanup = vi.fn(async () => {});
      const original = await registeredOwner({ deferExit: true, cleanup });
      const failure =
        kind === "native"
          ? new OwnedStdioCleanupError("relay lost")
          : new Error("plugin exit unconfirmed");
      original.session.close("idle");
      const joining = await createOwner({ sessionId: original.sessionId });
      const observed = expect(joining.reserve()).rejects.toBe(failure);
      original.exited.reject(failure);
      await observed;
      expect(hasModelFallbackStop(failure)).toBe(true);
      try {
        const retry = await registeredOwner({ sessionId: original.sessionId });
        for (let index = 2; index < 16; index++) {
          await registeredOwner();
        }
        const extra = await createOwner();
        const started = vi.fn();
        const pending = extra.reserve().then(started);
        await nextTurn();
        expect(started).not.toHaveBeenCalled();
        expect(() => extra.register()).toThrow("requires a reserved slot");
        await closeCliLiveSession(retry.context, "restart");
        await pending;
        extra.register();
        await disposeAllCliLiveSessions();
        expect(cleanup).not.toHaveBeenCalled();
      } finally {
        original.waitForExit.mockResolvedValue(undefined);
        await disposeAllCliLiveSessions();
      }
      expect(cleanup).toHaveBeenCalledOnce();
    },
  );

  it.each([true, false])(
    "bounds detached cleanup without demand (early proof=%s)",
    async (early) => {
      const cleanup = vi.fn(async () => {});
      const original = await registeredOwner({ deferExit: true, cleanup });
      const idle = await registeredOwner({ idle: true });
      for (let index = 2; index < 16; index++) {
        await registeredOwner();
      }
      vi.useFakeTimers();
      try {
        const lost = new OwnedStdioCleanupError("relay lost");
        original.session.close("idle");
        original.exited.reject(lost);
        await expect(closeCliLiveSession(original.context, "restart")).rejects.toBe(lost);
        if (early) {
          original.waitForExit.mockResolvedValue(undefined);
        }
        await vi.advanceTimersByTimeAsync(6_000);
        expect(vi.getTimerCount()).toBe(0);
        expect(cleanup).toHaveBeenCalledTimes(early ? 1 : 0);
        original.waitForExit.mockResolvedValue(undefined);
        await registeredOwner();
        expect(cleanup).toHaveBeenCalledOnce();
        expect(idle.close).not.toHaveBeenCalled();
      } finally {
        original.waitForExit.mockResolvedValue(undefined);
        await disposeAllCliLiveSessions();
        vi.useRealTimers();
      }
    },
  );

  it("reclaims a cancelled startup only when the owner confirms exit after its deadline", async () => {
    const cleanup = vi.fn(async () => {});
    const original = await registeredOwner({ cleanup });
    for (let index = 1; index < 16; index++) {
      await registeredOwner();
    }
    const next = await createOwner();
    next.context.params.trigger = "user";
    const exit = createDeferred();
    vi.spyOn(childAdapter, "createChildAdapter").mockImplementationOnce(
      async ({ onSpawnCleanup }) => {
        onSpawnCleanup?.(exit.promise);
        throw new Error("cancelled startup");
      },
    );
    vi.useFakeTimers();
    try {
      const startup = createOwnedStdioProcess({ argv: ["synthetic"] }).then(() => {});
      original.waitForExit.mockReturnValue(startup);
      const lost = expect(closeCliLiveSession(original.context, "abort")).rejects.toBeInstanceOf(
        OwnedStdioCleanupError,
      );
      await vi.advanceTimersByTimeAsync(5_000);
      await lost;
      const started = vi.fn();
      const pending = next.reserve().then(started, started);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(started).not.toHaveBeenCalled();
      expect(cleanup).not.toHaveBeenCalled();
      exit.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(started).toHaveBeenCalledExactlyOnceWith(undefined);
      await pending;
      next.register();
      expect(cleanup).toHaveBeenCalledOnce();
      expect(original.waitForExit).toHaveBeenCalledOnce();
    } finally {
      exit.resolve();
      next.controller.abort();
      original.waitForExit.mockResolvedValue(undefined);
      await disposeAllCliLiveSessions();
      vi.useRealTimers();
    }
  });

  it("wakes the existing waiter on late owner confirmation without new demand", async () => {
    const original = await registeredOwner({ deferExit: true });
    for (let index = 1; index < 16; index++) {
      await registeredOwner();
    }
    const next = await createOwner();
    vi.useFakeTimers();
    try {
      original.session.close("idle");
      const lost = new OwnedStdioCleanupError("relay lost");
      original.exited.reject(lost);
      await expect(closeCliLiveSession(original.context, "restart")).rejects.toBe(lost);
      const started = vi.fn();
      const pending = next.reserve().then(started, started);
      await vi.advanceTimersByTimeAsync(2_100);
      expect(started).not.toHaveBeenCalled();
      expect(() => next.register()).toThrow("requires a reserved slot");
      original.waitForExit.mockResolvedValue(undefined);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(started).toHaveBeenCalledExactlyOnceWith(undefined);
      await pending;
      next.register();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      next.controller.abort();
      original.waitForExit.mockResolvedValue(undefined);
      await disposeAllCliLiveSessions();
      vi.useRealTimers();
    }
  });

  it("keeps a late cleanup rejection while another owner is still closing", async () => {
    const confirmed = createDeferred();
    const failure = new Error("resource release failed");
    const cleanup = vi.fn(async () => {
      throw failure;
    });
    const original = await registeredOwner({ cleanup });
    const other = await registeredOwner({ deferExit: true });
    const lost = new Error("exit not yet confirmed");
    original.waitForExit.mockRejectedValueOnce(lost).mockReturnValueOnce(confirmed.promise);
    vi.useFakeTimers();
    try {
      original.session.close("idle");
      await expect(closeCliLiveSession(original.context, "restart")).rejects.toBe(lost);
      const settled = vi.fn();
      const disposal = disposeAllCliLiveSessions().then(settled, settled);
      await vi.advanceTimersByTimeAsync(1_100);
      expect(other.close).toHaveBeenCalledOnce();
      expect(cleanup).not.toHaveBeenCalled();
      confirmed.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(cleanup).toHaveBeenCalledOnce();
      expect(settled).not.toHaveBeenCalled();
      other.exited.resolve();
      await disposal;
      expect(settled).toHaveBeenCalledExactlyOnceWith(failure);
      await disposeAllCliLiveSessions();
      expect(cleanup).toHaveBeenCalledOnce();
    } finally {
      confirmed.resolve();
      other.exited.resolve();
      vi.useRealTimers();
    }
  });

  it.each(["before", "during"] as const)(
    "joins late resource cleanup confirmed %s disposal without keeping the slot",
    async (when) => {
      const held = createDeferred();
      const cleanup = vi.fn(() => held.promise);
      const original = await registeredOwner({ cleanup });
      const lost = new Error("unconfirmed exit");
      original.waitForExit.mockRejectedValueOnce(lost);
      vi.useFakeTimers();
      try {
        original.session.close("idle");
        await expect(closeCliLiveSession(original.context, "restart")).rejects.toBe(lost);
        if (when === "before") {
          await vi.advanceTimersByTimeAsync(1_000);
          expect(cleanup).toHaveBeenCalledOnce();
          for (let index = 0; index < 16; index++) {
            await registeredOwner();
          }
        }
        const settled = vi.fn();
        const disposal = disposeAllCliLiveSessions().then(settled, settled);
        await vi.advanceTimersByTimeAsync(1_100);
        expect(cleanup).toHaveBeenCalledOnce();
        expect(settled).not.toHaveBeenCalled();
        const failure = new Error("late cleanup failed");
        held.reject(failure);
        await disposal;
        expect(settled).toHaveBeenCalledExactlyOnceWith(failure);
        await disposeAllCliLiveSessions();
        expect(cleanup).toHaveBeenCalledOnce();
      } finally {
        held.resolve();
        vi.useRealTimers();
      }
    },
  );

  it("requires fresh exit confirmation before reusing an ordinary plugin's last slot", async () => {
    const cleanup = vi.fn(async () => {});
    const original = await registeredOwner({ cleanup });
    for (let index = 1; index < 16; index++) {
      await registeredOwner();
    }
    const successor = await createOwner({ sessionId: original.sessionId });
    const lost = new Error("process exit unconfirmed");
    original.waitForExit.mockRejectedValueOnce(lost).mockRejectedValueOnce(lost);
    vi.useFakeTimers();
    try {
      original.session.close("idle");
      await expect(closeCliLiveSession(original.context, "restart")).rejects.toBe(lost);
      const settled = vi.fn();
      const pending = successor.reserve().then(settled, settled);
      await vi.advanceTimersByTimeAsync(999);
      expect(settled).not.toHaveBeenCalled();
      expect(cleanup).not.toHaveBeenCalled();
      expect(() => successor.register()).toThrow("requires a reserved slot");
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledExactlyOnceWith(undefined);
      await pending;
      successor.register();
      expect(original.waitForExit).toHaveBeenCalledTimes(3);
      expect(cleanup).toHaveBeenCalledOnce();
      expect(successor.capability.current()).toBe(successor.session);
    } finally {
      successor.controller.abort();
      await disposeAllCliLiveSessions();
      vi.useRealTimers();
    }
  });

  it("joins natural retirement that starts while restart is awaiting the previous owner", async () => {
    const held = createDeferred();
    const cleanup = vi.fn(() => held.promise);
    const original = await registeredOwner({ cleanup });
    const next = await createOwner({ sessionId: original.sessionId });
    let settled = false;
    const restarting = next.capability.restart().then(() => {
      settled = true;
    });
    original.capability.remove(original.session);
    original.exited.resolve();
    try {
      await vi.waitFor(() => expect(cleanup).toHaveBeenCalledOnce());
      expect(settled).toBe(false);
    } finally {
      held.resolve();
      await restarting;
    }
    next.register();
    expect(next.capability.current()).toBe(next.session);
    expect(original.close).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "rejects the same process handle under a different owner (retired=%s)",
    async (retired) => {
      const original = await registeredOwner({ sessionId: "original-owner", deferExit: true });
      const other = await createOwner({ sessionId: "different-owner" });
      await other.reserve();
      if (retired) {
        original.capability.remove(original.session);
      }
      try {
        expect(other.capability.fingerprint).toBe(original.capability.fingerprint);
        expect(() => other.capability.register(original.session)).toThrow(
          "CLI live session registration does not match its admitted owner.",
        );
        expect(other.capability.current()).toBeUndefined();
        expect(original.capability.current()).toBe(retired ? undefined : original.session);
      } finally {
        original.exited.resolve();
        await closeCliLiveSession(original.context, "restart");
        finishCliLiveSessionTurn(other.controller.signal);
      }
    },
  );

  it("refuses plugin restart when the exact live generation is required", async () => {
    const original = await registeredOwner({ generation: "required-live-process" });
    const resumed = await createOwner({
      sessionId: original.sessionId,
      requiredGeneration: original.session.generation,
    });
    expect(resumed.capability.current()).toBe(original.session);
    await expect(resumed.capability.restart()).rejects.toMatchObject({
      reason: "session_expired",
      code: "cli_live_session_changed",
    });
    expect(original.close).not.toHaveBeenCalled();
    expect(original.capability.current()).toBe(original.session);
  });

  it.each([
    ["refresh epoch with identical bytes", "known", "Before", 2, true],
    ["body at the same path and epoch", "known", "After", 1, false],
    ["external snapshot without a digest", "missing", "Before", 2, false],
    ["unprepared snapshot refresh epoch", "unprepared", "Before", 2, false],
  ] as const)(
    "preserves required-generation skill identity after %s",
    async (_change, identity, body, version, reusable) => {
      const snapshot = (instructions: string, epoch: number): SkillSnapshot => {
        const skill = materializeSkill({
          content: `---\nname: procedure\ndescription: Review changes\n---\n# Procedure\n${instructions}\n`,
          frontmatter: { name: "procedure", description: "Review changes" },
          name: "procedure",
          description: "Review changes",
          filePath: "/workspace/skills/procedure/SKILL.md",
          baseDir: "/workspace/skills/procedure",
          source: "test",
          sourceOptions: { source: "test" },
        });
        if (identity === "missing") {
          skill.contentHash = undefined;
        }
        return {
          prompt: formatSkillsForPromptCore([skill]),
          skills: [{ name: skill.name }],
          resolvedSkills: identity === "unprepared" ? undefined : [skill],
          version: epoch,
        };
      };
      const original = await registeredOwner({ skillsSnapshot: snapshot("Before", 1) });
      const resumed = await createOwner({
        sessionId: original.sessionId,
        requiredGeneration: original.session.generation,
        skillsSnapshot: snapshot(body, version),
      });

      if (reusable) {
        expect(resumed.capability.current()).toBe(original.session);
      } else {
        expect(() => resumed.capability.current()).toThrow(
          expect.objectContaining({ reason: "session_expired", code: "cli_live_session_changed" }),
        );
      }
      expect(original.close).not.toHaveBeenCalled();
      expect(original.capability.current()).toBe(original.session);
    },
  );

  it("transfers admitted MCP authority to the original private process before capture", async () => {
    const original = await registeredOwner({
      sessionId: "captured-owner",
      capture: { token: "process-token-a", key: "capture-a" },
    });
    const resumed = await createOwner({
      sessionId: "captured-owner",
      capture: { token: "turn-token-b", key: "capture-b" },
    });

    resumed.capability.activate(original.session);

    expect(resumed.grant?.adoptProcessToken).toHaveBeenCalledExactlyOnceWith("process-token-a");
    expect(resumed.beginCapture).toHaveBeenCalledExactlyOnceWith("capture-a");
    expect(resumed.grant?.adoptProcessToken.mock.invocationCallOrder[0]).toBeLessThan(
      resumed.beginCapture.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(resumed.capability).not.toHaveProperty("ownerKey");
    expect(resumed.capability).not.toHaveProperty("transportToken");
    expect(resumed.capability).not.toHaveProperty("captureKey");

    resumed.capability.remove(original.session);
    resumed.capability.remove(original.session);
    expect(original.grant?.revokeProcessToken).toHaveBeenCalledOnce();
    expect(resumed.grant?.revokeProcessToken).not.toHaveBeenCalled();
    expect(original.capability.current()).toBeUndefined();
  });

  it.each([true, false])(
    "rejects changed capture topology (original captured=%s)",
    async (captured) => {
      const sessionId = "changed-capture-topology-owner";
      const capture = { token: "process-token", key: "process-key" };
      const original = await registeredOwner({
        sessionId,
        ...(captured ? { capture } : {}),
      });
      const resumed = await createOwner({
        sessionId,
        ...(captured ? {} : { capture }),
      });

      expect(() => resumed.capability.activate(original.session)).toThrow("MCP topology changed");
      expect(resumed.beginCapture).not.toHaveBeenCalled();
      if (resumed.grant) {
        expect(resumed.grant.adoptProcessToken).not.toHaveBeenCalled();
      }
      expect(original.capability.current()).toBe(original.session);
    },
  );

  it("keeps claimed native skill resources until subprocess exit and cleans exactly once", async () => {
    const cleanup = vi.fn(async () => {});
    const owner = await registeredOwner({ deferExit: true, cleanup });

    const closing = closeCliLiveSession(owner.context, "restart");
    owner.capability.remove(owner.session);
    await Promise.resolve();
    expect(cleanup).not.toHaveBeenCalled();

    owner.exited.resolve();
    await closing;

    expect(owner.close).toHaveBeenCalledWith("restart");
    expect(owner.waitForExit).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "retains natural cleanup until replacement is safe (fails=%s)",
    async (fails) => {
      const held = createDeferred();
      const failure = new Error("artifact cleanup failed");
      const cleanup = vi.fn(async () => {
        await held.promise;
        if (fails) {
          throw failure;
        }
      });
      const original = await registeredOwner({ cleanup });
      original.capability.remove(original.session);
      original.exited.resolve();
      const successor = await createOwner({ sessionId: original.sessionId });
      expect(() => successor.register()).toThrow("cleanup has not settled");
      const completed = vi.fn();
      const rejected = vi.fn();
      const closing = closeCliLiveSession(original.context, "restart").then(completed, rejected);
      try {
        await vi.waitFor(() => expect(cleanup).toHaveBeenCalledOnce());
        expect(successor.close).not.toHaveBeenCalled();
        expect(completed).not.toHaveBeenCalled();
        expect(rejected).not.toHaveBeenCalled();
      } finally {
        held.resolve();
        await closing;
      }
      expect(fails ? rejected : completed).toHaveBeenCalledOnce();
      if (fails) {
        expect(rejected).toHaveBeenCalledWith(failure);
        await restartCliLiveSession(successor.context);
        await successor.reserve();
        successor.register();
        expect(successor.capability.current()).toBe(successor.session);
      } else {
        await successor.reserve();
        successor.register();
        await closeCliLiveSession(original.context, "restart");
        expect(successor.capability.current()).toBe(successor.session);
      }
    },
  );

  it.each([
    "agent-error",
    "agent-and-cleanup-error",
    "cleanup-error",
    "delivered-cleanup-error",
    "stalled",
  ] as const)("retains the natural cleanup result through settlement: %s", async (outcome) => {
    vi.useFakeTimers();
    const held = createDeferred();
    const originalError = new Error("original agent failure");
    const cleanupError = new Error("registered cleanup failure");
    const owner = await createOwner({
      cleanup: async () => {
        if (outcome === "stalled") {
          await held.promise;
        } else if (outcome !== "agent-error") {
          throw cleanupError;
        }
      },
    });
    owner.context.params.oneShotCliRun = true;
    owner.context.params.cleanupCliLiveSessionOnRunEnd = true;
    await owner.reserve();
    owner.register();
    owner.capability.remove(owner.session);
    owner.exited.resolve();
    const cleanupScope = createAgentCleanupScope();
    const result = {
      payloads: [{ text: "original delivery" }],
      meta: { durationMs: 1 },
      didSendViaMessagingTool: outcome === "delivered-cleanup-error",
      didDeliverSourceReplyViaMessageTool: outcome === "delivered-cleanup-error",
    };
    const run = cleanupScope.run(() =>
      settlePreparedCliRun({
        context: owner.context,
        run: async () => {
          if (outcome === "agent-error" || outcome === "agent-and-cleanup-error") {
            throw originalError;
          }
          return result;
        },
      }),
    );
    let settled = false;
    const observed = run
      .then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      )
      .then((settledOutcome) => {
        settled = true;
        return settledOutcome;
      });
    try {
      if (outcome === "stalled") {
        await vi.advanceTimersByTimeAsync(9999);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(await observed).toEqual(
        outcome === "agent-error" || outcome === "agent-and-cleanup-error"
          ? { error: originalError }
          : outcome === "cleanup-error"
            ? { error: cleanupError }
            : { value: result },
      );
      expect(cleanupScope.outcome).toBe(outcome === "agent-error" ? "closed" : "uncertain");
    } finally {
      held.resolve();
      vi.useRealTimers();
    }
  });

  it("does not let a previous turn close a process activated by its successor", async () => {
    const original = await registeredOwner({ sessionId: "transferred-close" });
    const successor = await createOwner({ sessionId: "transferred-close" });
    successor.capability.activate(original.session);
    await closeCliLiveSession(original.context, "restart");
    expect(original.close).not.toHaveBeenCalled();
    await closeCliLiveSession(successor.context, "restart");
    expect(original.close).toHaveBeenCalledOnce();
  });

  it.each(["finish", "stop"] as const)(
    "keeps foreground replacement priority through resource cleanup: %s",
    async (action) => {
      const held = createDeferred();
      const cleanup = vi.fn(() => held.promise);
      const owner = await registeredOwner({ cleanup });
      for (let index = 1; index < 16; index++) {
        await registeredOwner();
      }
      const internal = await createOwner();
      internal.context.params.trigger = "event";
      const replacement = await createOwner({ sessionId: owner.sessionId });
      replacement.context.params.trigger = "user";
      const starts: string[] = [];
      const waiting = internal.reserve().then(() => starts.push("internal"));
      const user = prepareCliLiveSessionStart(
        replacement.context,
        replacement.controller.signal,
        undefined,
        true,
      ).then(
        () => starts.push("user"),
        (error: unknown) => error,
      );
      try {
        await nextTurn();
        expect(cleanup).toHaveBeenCalledOnce();
        expect(starts).toEqual([]);
        if (action === "stop") {
          replacement.controller.abort();
          expect(await user).toMatchObject({ name: "AbortError" });
          await waiting;
          expect(starts).toEqual(["internal"]);
        } else {
          held.resolve();
          await user;
          expect(starts).toEqual(["user"]);
          finishCliLiveSessionTurn(replacement.controller.signal);
          await waiting;
          expect(starts).toEqual(["user", "internal"]);
        }
      } finally {
        held.resolve();
        replacement.controller.abort();
        internal.controller.abort();
        await Promise.allSettled([user, waiting]);
        finishCliLiveSessionTurn(replacement.controller.signal);
        finishCliLiveSessionTurn(internal.controller.signal);
      }
    },
  );

  it("releases ordinary capacity at confirmed exit while keeping the owner in cleanup", async () => {
    const held = createDeferred();
    const cleanup = vi.fn(() => held.promise);
    const retiring = await registeredOwner({ idle: true, deferExit: true, cleanup });
    const spare = await registeredOwner({ idle: true });
    for (let index = 2; index < 16; index++) {
      await registeredOwner();
    }
    const unrelated = await createOwner();
    const successor = await createOwner({ sessionId: retiring.sessionId });
    const admitted = vi.fn();
    const pending = unrelated.reserve().then(admitted);
    let disposal: Promise<void> | undefined;
    try {
      await nextTurn();
      expect(retiring.close).toHaveBeenCalledWith("idle");
      expect(admitted).not.toHaveBeenCalled();
      retiring.exited.resolve();
      await nextTurn();
      expect(cleanup).toHaveBeenCalledOnce();
      expect(admitted).toHaveBeenCalledOnce();
      expect(spare.close).not.toHaveBeenCalled();
      expect(() => successor.register()).toThrow("cleanup has not settled");
      unrelated.register();
      const disposed = vi.fn();
      disposal = disposeAllCliLiveSessions().then(disposed);
      await nextTurn();
      expect(disposed).not.toHaveBeenCalled();
    } finally {
      retiring.exited.resolve();
      held.resolve();
      await pending;
      finishCliLiveSessionTurn(unrelated.controller.signal);
      await disposal;
    }
    await successor.reserve();
    successor.register();
    expect(successor.capability.current()).toBe(successor.session);
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it("does not replace an idle process until it has exited and the slot is reserved", async () => {
    const idle = await registeredOwner({ idle: true, deferExit: true });
    for (let index = 1; index < 16; index++) {
      await registeredOwner();
    }
    const replacement = await createOwner();
    const pending = replacement.reserve();
    expect(idle.close).toHaveBeenCalledWith("idle");
    expect(() => replacement.register()).toThrow("requires a reserved slot");
    idle.exited.resolve();
    await pending;
    replacement.register();
    expect(replacement.capability.current()).toBe(replacement.session);
  });

  it("admits only local plugin-owned structured execution to reusable sessions", () => {
    const eligible = buildPreparedCliRunContext({ backend: { liveSession: "claude-stdio" } });
    eligible.executionTarget = {
      kind: "plugin",
      async *execute() {
        yield { type: "result" };
      },
    };

    expect(acceptsCliLiveSession(eligible)).toBe(true);

    const node = buildPreparedCliRunContext({
      backend: { liveSession: "claude-stdio" },
      sessionEntry: {
        sessionId: "node-session",
        updatedAt: 1,
        execHost: "node",
        execNode: "node-test",
      },
    });
    expect(acceptsCliLiveSession(node)).toBe(false);

    eligible.executionTarget = { kind: "process" };
    expect(acceptsCliLiveSession(eligible)).toBe(false);
  });
});
