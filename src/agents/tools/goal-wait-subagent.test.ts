// The wait belongs to the session that owns the goal, bound by the host for the
// run. There is no run-origin or session-key-shape restriction: every admitted
// run may wait on its host-bound session, including spawned (hidden, nested,
// incognito, visible, bound), cron and cron-run sessions. The tool writes and
// wakes only the bound session; a distinct trusted owner bound by the host wins
// over untrusted tool options, the spawner's goal is never inferred via
// spawnedBy, and an unbound invocation refuses before any state change.
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cancelGoalWaitTimer,
  disposeGoalWaitTimers,
  peekGoalWaitTimer,
} from "../../auto-reply/reply/goal-wait.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { resolveGoalWaitBinding, resolveGoalWaitSessionKey } from "../goal-wait-invocation.js";
import { GOAL_WAIT_UNWAKEABLE_RUN_REFUSAL, createGoalWaitTool } from "./goal-tools.js";

// The rule never consults channel bindings; an active binding must not change
// the host binding or the session target. The spy proves the lookup is not used.
const bindingLookups = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../infra/outbound/session-binding-service.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../infra/outbound/session-binding-service.js")>();
  return {
    ...actual,
    listSessionBindingsBySessionAsync: async (sessionKey: string) => {
      void sessionKey;
      bindingLookups.count += 1;
      return [] as Awaited<ReturnType<typeof actual.listSessionBindingsBySessionAsync>>;
    },
  };
});

const tempDirs = useSessionStoreTempDirs(
  (cleanup) => afterAll(cleanup),
  "openclaw-goal-wait-subagent-",
);
afterAll(() => disposeGoalWaitTimers());

function makeGoal(overrides: Partial<NonNullable<SessionEntry["goal"]>> = {}) {
  return {
    schemaVersion: 1 as const,
    id: "goal-1",
    objective: "ship",
    status: "active" as const,
    createdAt: 1,
    updatedAt: 1,
    tokenStart: 0,
    tokenStartFresh: true,
    tokensUsed: 0,
    continuationTurns: 0,
    ...overrides,
  };
}

function makeTemplate() {
  return path.join(tempDirs.make(), "{agentId}", "sessions.json");
}

function makeConfig(template: string, goalWait = true) {
  return {
    session: { store: template },
    agents: { defaults: { experimental: { goalWait } } },
  } as OpenClawConfig;
}

function scopeOn(
  template: string,
  sessionKey: string,
  entry: Partial<SessionEntry> = {},
  options: { goalWait?: boolean } = {},
) {
  const agentId = sessionKey.split(":")[1]!;
  const storePath = resolveSessionStorePathCore(template, { agentId });
  const config = makeConfig(template, options.goalWait ?? true);
  const seed = () =>
    upsertSessionEntryCore({ storePath, sessionKey }, {
      sessionId: `sess-${agentId}`,
      createdAt: 1,
      updatedAt: 1,
      totalTokens: 10,
      totalTokensFresh: true,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
      ...entry,
    } as SessionEntry);
  return {
    sessionKey,
    storePath,
    config,
    seed,
    tool: (
      toolOptions: {
        agentSessionKey?: string;
        runSessionKey?: string;
        bindingSessionKey?: string | null;
      } = {},
    ) => {
      const bindingSessionKey =
        toolOptions.bindingSessionKey === undefined ? sessionKey : toolOptions.bindingSessionKey;
      return createGoalWaitTool({
        agentSessionKey: toolOptions.agentSessionKey ?? sessionKey,
        runSessionKey: toolOptions.runSessionKey ?? sessionKey,
        sessionAgentId: agentId,
        config,
        ...(bindingSessionKey
          ? {
              goalWaitBinding: resolveGoalWaitBinding({
                sessionKey: bindingSessionKey,
                agentId,
                config,
              }),
            }
          : {}),
      });
    },
    readGoal: () => loadSessionEntry({ storePath, sessionKey })?.goal,
  };
}

function scope(
  sessionKey: string,
  entry: Partial<SessionEntry> = {},
  options: { goalWait?: boolean } = {},
) {
  return scopeOn(makeTemplate(), sessionKey, entry, options);
}

/** The refusal every unbound run shares: code, text, no state change. */
const refusal = {
  status: "error",
  code: "goal-wait-unwakeable-run",
  error: GOAL_WAIT_UNWAKEABLE_RUN_REFUSAL,
};

beforeEach(() => {
  bindingLookups.count = 0;
  disposeGoalWaitTimers();
});

describe("goal_wait run eligibility", () => {
  it("allows a session that owns an active goal and reports the stored wait", async () => {
    const s = scope("agent:ops:main", { goal: makeGoal() });
    await s.seed();
    const result = await s.tool().execute("call-top-level", {
      seconds: 900,
      reason: "waiting for the deploy",
      expect: "deploy finished",
    });

    expect(result.details).toMatchObject({ status: "waiting", reason: "waiting for the deploy" });
    const stored = s.readGoal()?.wait;
    expect(stored?.reason).toBe("waiting for the deploy");
    // Exactly one armed timer: removing it succeeds once and then finds nothing.
    expect(peekGoalWaitTimer(s.sessionKey)).toBe(stored?.untilMs);
    expect(cancelGoalWaitTimer(s.sessionKey)).toBe(true);
    expect(cancelGoalWaitTimer(s.sessionKey)).toBe(false);
    expect(peekGoalWaitTimer(s.sessionKey)).toBeUndefined();
  });

  it.each([
    ["a cron run", "agent:ops:cron:backup:run:abc123", {}],
    ["a hidden subagent", "agent:ops:subagent:child-1", {}],
    ["a nested grandchild", "agent:ops:subagent:child-1:subagent:grand-1", {}],
    ["an incognito subagent", "agent:ops:subagent:incognito-private", {}],
    [
      "a visible spawned session",
      "agent:ops:dashboard:spawned-task",
      { createdVia: "spawn", spawnedBy: "agent:ops:main", spawnDepth: 1 },
    ],
    ["a bound subagent session", "agent:ops:subagent:child-bound", {}],
  ] as const)(
    "allows %s that owns an active goal to wait on that session",
    async (name, sessionKey, entry) => {
      const s = scope(sessionKey, { ...entry, goal: makeGoal() });
      await s.seed();
      const result = await s.tool().execute(`call-${name}`, {
        seconds: 900,
        reason: `waiting (${name})`,
      });

      expect(result.details).toMatchObject({ status: "waiting", reason: `waiting (${name})` });
      const stored = s.readGoal()?.wait;
      expect(stored?.reason).toBe(`waiting (${name})`);
      expect(peekGoalWaitTimer(sessionKey)).toBe(stored?.untilMs);
      expect(bindingLookups.count).toBe(0);
    },
  );

  it("writes a distinct trusted owner bound by the host, not the run's own session", async () => {
    const template = makeTemplate();
    const run = scopeOn(template, "agent:ops:main", { goal: makeGoal() });
    const owner = scopeOn(template, "agent:ops:owner", { goal: makeGoal() });
    await run.seed();
    await owner.seed();
    const result = await run.tool({ bindingSessionKey: "agent:ops:owner" }).execute("call-owner", {
      seconds: 900,
      reason: "waiting on the owner",
    });

    expect(result.details).toMatchObject({ status: "waiting", reason: "waiting on the owner" });
    expect(owner.readGoal()?.wait?.reason).toBe("waiting on the owner");
    expect(peekGoalWaitTimer("agent:ops:owner")).toBe(owner.readGoal()?.wait?.untilMs);
    expect(run.readGoal()?.wait).toBeUndefined();
    expect(run.readGoal()?.waitCount ?? 0).toBe(0);
    expect(peekGoalWaitTimer("agent:ops:main")).toBeUndefined();
  });

  it("keeps an unrelated goal untouched when tool options name another session", async () => {
    const template = makeTemplate();
    const bound = scopeOn(template, "agent:ops:main", { goal: makeGoal() });
    const other = scopeOn(template, "agent:ops:other", { goal: makeGoal() });
    await bound.seed();
    await other.seed();
    const result = await bound
      .tool({
        agentSessionKey: "agent:ops:other",
        runSessionKey: "agent:ops:other",
        bindingSessionKey: "agent:ops:main",
      })
      .execute("call-cross", { seconds: 900, reason: "waiting on the bound session" });

    expect(result.details).toMatchObject({
      status: "waiting",
      reason: "waiting on the bound session",
    });
    expect(bound.readGoal()?.wait?.reason).toBe("waiting on the bound session");
    expect(peekGoalWaitTimer("agent:ops:main")).toBe(bound.readGoal()?.wait?.untilMs);
    expect(other.readGoal()?.wait).toBeUndefined();
    expect(other.readGoal()?.waitCount ?? 0).toBe(0);
    expect(peekGoalWaitTimer("agent:ops:other")).toBeUndefined();
  });

  it("never infers the spawner's goal for a run whose own session has none", async () => {
    const template = makeTemplate();
    const parent = scopeOn(template, "agent:ops:main", { goal: makeGoal() });
    const child = scopeOn(template, "agent:ops:subagent:child-no-goal", {
      createdVia: "spawn",
      spawnedBy: "agent:ops:main",
      spawnDepth: 1,
    });
    await parent.seed();
    await child.seed();
    const result = await child.tool().execute("call-no-goal", {
      seconds: 60,
      reason: "waiting for CI",
    });

    expect(result.details).toMatchObject({ status: "error", error: "goal not found" });
    expect(parent.readGoal()).toMatchObject({ id: "goal-1", status: "active" });
    expect(parent.readGoal()?.wait).toBeUndefined();
    expect(parent.readGoal()?.waitCount ?? 0).toBe(0);
    expect(peekGoalWaitTimer("agent:ops:main")).toBeUndefined();
    expect(peekGoalWaitTimer("agent:ops:subagent:child-no-goal")).toBeUndefined();
  });

  it("refuses every run while the switch is off and changes nothing", async () => {
    const s = scope("agent:ops:main", { goal: makeGoal() }, { goalWait: false });
    await s.seed();
    const result = await s.tool().execute("call-switch-off", {
      seconds: 60,
      reason: "waiting for CI",
    });

    const details = result.details as { status: string; error: string; code?: string };
    expect(details.status).toBe("error");
    expect(details.error).toContain("goal_wait is disabled");
    expect(details.code).toBeUndefined();
    expect(s.readGoal()?.wait).toBeUndefined();
    expect(peekGoalWaitTimer(s.sessionKey)).toBeUndefined();
  });

  it("refuses a run the host bound to no session", async () => {
    const s = scope("agent:ops:main", { goal: makeGoal() });
    await s.seed();
    const tool = s.tool({ bindingSessionKey: null });
    const result = await tool.execute("call-unbound", { seconds: 60, reason: "waiting for CI" });

    expect(result.details).toMatchObject(refusal);
    expect(s.readGoal()?.wait).toBeUndefined();
    expect(peekGoalWaitTimer(s.sessionKey)).toBeUndefined();
  });

  it("refuses an unbound run even when tool options name a goal-owning session", async () => {
    const template = makeTemplate();
    const main = scopeOn(template, "agent:ops:main", { goal: makeGoal() });
    const forged = scopeOn(template, "agent:ops:forged", { goal: makeGoal() });
    await main.seed();
    await forged.seed();
    const result = await main
      .tool({
        agentSessionKey: "agent:ops:forged",
        runSessionKey: "agent:ops:forged",
        bindingSessionKey: null,
      })
      .execute("call-unbound-target", { seconds: 60, reason: "waiting for CI" });

    expect(result.details).toMatchObject(refusal);
    expect(main.readGoal()?.wait).toBeUndefined();
    expect(forged.readGoal()?.wait).toBeUndefined();
    expect(peekGoalWaitTimer("agent:ops:main")).toBeUndefined();
    expect(peekGoalWaitTimer("agent:ops:forged")).toBeUndefined();
  });
});

describe("goal_wait session binding", () => {
  it("binds the trusted host session for every run origin and session key shape", () => {
    for (const sessionKey of [
      "agent:ops:main",
      "agent:ops:cron:backup",
      "agent:ops:cron:backup:run:abc123",
      "agent:ops:subagent:child-1",
      "agent:ops:subagent:child-1:subagent:grand-1",
      "agent:ops:dashboard:spawned-task",
    ]) {
      expect(resolveGoalWaitSessionKey({ sessionKey })).toBe(sessionKey);
      expect(resolveGoalWaitSessionKey({ sessionKey: ` ${sessionKey} ` })).toBe(sessionKey);
    }
  });

  it("binds no session without a host session key (never falls back)", () => {
    expect(resolveGoalWaitSessionKey({})).toBeUndefined();
    expect(resolveGoalWaitSessionKey({ sessionKey: " " })).toBeUndefined();
  });
});
