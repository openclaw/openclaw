import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type {
  CliBackendLiveSessionCapability,
  CliBackendLiveSessionHandle,
} from "../../plugins/cli-backend.types.js";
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
    cliLiveSessionMax?: number;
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
  if (options.cliLiveSessionMax !== undefined) {
    context.params.config = {
      agents: { defaults: { cliLiveSessionMax: options.cliLiveSessionMax } },
    };
  }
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
    register,
    session,
    sessionId,
    sessionKey,
    waitForExit,
  };
}

async function registeredOwner(options: Parameters<typeof createOwner>[0] = {}) {
  const owner = await createOwner(options);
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
    owner.register();
    expect(getCliLiveSessionGeneration(identity)).toBe("generation-exact");

    owner.capability.remove(owner.session);
    expect(owner.capability.current()).toBeUndefined();
    expect(getCliLiveSessionGeneration(identity)).toBeUndefined();
  });

  it("reports only a process an earlier turn started as reused", async () => {
    const firstActivation = vi.fn();
    const original = await createOwner({ onProcessActivated: firstActivation });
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
        await restartCliLiveSession(next.context);
        expect(() => next.register()).not.toThrow();
      } finally {
        owner.exited.resolve();
        await observed;
        vi.useRealTimers();
      }
    },
  );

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
      const original = await registeredOwner({ sessionId: "original-owner" });
      const other = await createOwner({ sessionId: "different-owner" });
      if (retired) {
        original.capability.remove(original.session);
      }
      try {
        expect(other.capability.fingerprint).toBe(original.capability.fingerprint);
        expect(() => other.capability.register(original.session)).toThrow();
        expect(other.capability.current()).toBeUndefined();
        expect(original.capability.current()).toBe(retired ? undefined : original.session);
      } finally {
        other.capability.remove(original.session);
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
        successor.register();
        expect(successor.capability.current()).toBe(successor.session);
      } else {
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

  it.each([
    { cliLiveSessionMax: undefined, capacity: 16 },
    { cliLiveSessionMax: 2, capacity: 2 },
  ])(
    "evicts only idle owners at a capacity of $capacity",
    async ({ cliLiveSessionMax, capacity }) => {
      const owners = [];
      for (let index = 0; index < capacity; index += 1) {
        owners.push(await registeredOwner({ cliLiveSessionMax, idle: index === 0 }));
      }

      expect(owners[0]?.close).not.toHaveBeenCalled();
      const replacement = await createOwner({ cliLiveSessionMax });
      expect(() => replacement.register()).not.toThrow();
      expect(owners[0]?.close).toHaveBeenCalledWith("idle");

      const overflow = await createOwner({ cliLiveSessionMax });
      expect(() => overflow.register()).toThrow("Too many CLI live sessions are active.");
    },
  );

  it("does not evict an idle session if a retry expires during preparation", async () => {
    const idle = await registeredOwner({ idle: true });
    const waiting = await createOwner({ cliLiveSessionMax: 1 });
    waiting.context.params.cliSlotDeadlineMs = Date.now() - 1;
    expect(() => waiting.register()).toThrow("Too many CLI live sessions are active.");
    expect(idle.close).not.toHaveBeenCalled();
  });

  it("honors a lower cap without evicting active sessions", async () => {
    const active = await registeredOwner();
    const idle = await registeredOwner({ idle: true });
    const waiting = await createOwner({ cliLiveSessionMax: 1 });
    expect(() => waiting.register()).toThrow("Too many CLI live sessions are active.");
    expect(active.close).not.toHaveBeenCalled();
    vi.spyOn(active.session, "isIdle").mockReturnValue(true);
    waiting.register();
    expect(active.close).toHaveBeenCalledWith("idle");
    expect(idle.close).toHaveBeenCalledWith("idle");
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
