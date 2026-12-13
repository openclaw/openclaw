// The wait belongs to an eligible invocation on the session that owns the goal.
// The host classifies the run first: a scheduler admission, a scheduled-origin
// successor, a cron envelope and every spawned subagent run are not eligible,
// and a run the host cannot classify is refused as well. Independently of that,
// cron-run keys and every subagent-envelope session - hidden, nested, incognito,
// a visible spawn and a child with an active binding - are refused too. Both
// checks run before any wait state is written, so a refused run neither stores a
// wait, nor arms a timer, nor spends wait budget.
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
import {
  classifyGoalWaitInvocation,
  isGoalWaitInvocationEligible,
  type GoalWaitInvocation,
} from "../goal-wait-invocation.js";
import { GOAL_WAIT_UNWAKEABLE_RUN_REFUSAL, createGoalWaitTool } from "./goal-tools.js";

// The rule never consults session bindings: an active binding must not make a
// subagent-envelope session eligible. The spy proves the lookup is not used.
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

function scope(
  sessionKey: string,
  entry: Partial<SessionEntry> = {},
  options: { goalWait?: boolean; invocation?: GoalWaitInvocation } = {},
) {
  const template = path.join(tempDirs.make(), "{agentId}", "sessions.json");
  const agentId = sessionKey.split(":")[1]!;
  const storePath = resolveSessionStorePathCore(template, { agentId });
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
  const config = {
    session: { store: template },
    agents: { defaults: { experimental: { goalWait: options.goalWait ?? true } } },
  } as OpenClawConfig;
  return {
    sessionKey,
    storePath,
    seed,
    config,
    tool: () =>
      createGoalWaitTool({
        agentSessionKey: sessionKey,
        runSessionKey: sessionKey,
        sessionAgentId: agentId,
        config,
        // The host classification the embedded runner supplies for an ordinary
        // conversation turn; a case that wants another one passes it explicitly.
        goalWaitInvocation: options.invocation ?? "conversation",
      }),
    readGoal: () => loadSessionEntry({ storePath, sessionKey })?.goal,
  };
}

/** The refusal every unwakeable run shares: code, text, no state change. */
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
  it("allows a top-level session that owns an active goal", async () => {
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

  it("refuses a cron run that owns an active goal and changes nothing", async () => {
    const s = scope("agent:ops:cron:backup:run:abc123", { goal: makeGoal() });
    await s.seed();
    const result = await s.tool().execute("call-cron", { seconds: 60, reason: "waiting for CI" });

    expect(result.details).toMatchObject(refusal);
    expect(s.readGoal()).toMatchObject({ id: "goal-1", status: "active" });
    expect(s.readGoal()?.wait).toBeUndefined();
    expect(peekGoalWaitTimer(s.sessionKey)).toBeUndefined();
  });

  it("refuses a hidden subagent run and points the caller at the goal owner", async () => {
    const s = scope("agent:ops:subagent:child-1", { goal: makeGoal() });
    await s.seed();
    const result = await s.tool().execute("call-hidden", { seconds: 60, reason: "waiting for CI" });

    expect(result.details).toMatchObject(refusal);
    // The refusal text is pinned verbatim, not only through the shared constant.
    expect((result.details as { error: string }).error).toBe(
      "goal_wait requires an eligible invocation: only a top-level conversation turn on the session that owns the goal may wait. Scheduler admissions, cron runs, scheduled-origin successors and every spawned subagent run are not eligible, and neither is a run the host cannot classify. Do not wait here - report the external condition to the session that owns the goal; that session can wait.",
    );
    expect(s.readGoal()?.wait).toBeUndefined();
    expect(peekGoalWaitTimer(s.sessionKey)).toBeUndefined();
  });

  it("refuses a nested grandchild subagent run", async () => {
    const s = scope("agent:ops:subagent:child-1:subagent:grand-1", { goal: makeGoal() });
    await s.seed();
    const result = await s.tool().execute("call-grandchild", {
      seconds: 60,
      reason: "waiting for CI",
    });

    expect(result.details).toMatchObject(refusal);
    expect(s.readGoal()?.wait).toBeUndefined();
    expect(peekGoalWaitTimer(s.sessionKey)).toBeUndefined();
  });

  it("refuses an incognito subagent child", async () => {
    const s = scope("agent:ops:subagent:incognito-private", { goal: makeGoal() });
    await s.seed();
    const result = await s.tool().execute("call-incognito", {
      seconds: 60,
      reason: "waiting for CI",
    });

    expect(result.details).toMatchObject(refusal);
    expect(s.readGoal()?.wait).toBeUndefined();
    expect(peekGoalWaitTimer(s.sessionKey)).toBeUndefined();
  });

  it("refuses a visible spawned session that owns an active goal", async () => {
    // A visible spawn (dashboard key with stored spawn lineage) was allowed before
    // this round; it is refused now because its measured wake cannot be delivered.
    const s = scope("agent:ops:dashboard:spawned-task", {
      createdVia: "spawn",
      spawnedBy: "agent:ops:main",
      spawnDepth: 1,
      goal: makeGoal(),
    });
    await s.seed();
    const result = await s.tool().execute("call-visible", {
      seconds: 900,
      reason: "waiting for the deploy",
    });

    expect(result.details).toMatchObject(refusal);
    expect(s.readGoal()?.wait).toBeUndefined();
    expect(peekGoalWaitTimer(s.sessionKey)).toBeUndefined();
  });

  it("refuses a bound subagent session that owns an active goal and never reads bindings", async () => {
    // A thread-bound child keeps its subagent key and holds an active binding; the
    // rule no longer consults bindings, so the binding changes nothing and the
    // lookup must not even happen.
    const s = scope("agent:ops:subagent:child-bound", { goal: makeGoal() });
    await s.seed();
    const result = await s.tool().execute("call-bound", {
      seconds: 900,
      reason: "waiting for the deploy",
    });

    expect(result.details).toMatchObject(refusal);
    expect(s.readGoal()?.wait).toBeUndefined();
    expect(peekGoalWaitTimer(s.sessionKey)).toBeUndefined();
    expect(bindingLookups.count).toBe(0);
  });

  it("refuses a subagent run that has no goal at all", async () => {
    const s = scope("agent:ops:subagent:child-no-goal");
    await s.seed();
    const result = await s.tool().execute("call-no-goal", {
      seconds: 60,
      reason: "waiting for CI",
    });

    expect(result.details).toMatchObject(refusal);
    expect(s.readGoal()).toBeUndefined();
    expect(peekGoalWaitTimer(s.sessionKey)).toBeUndefined();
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

  for (const invocation of [
    "scheduler",
    "cron",
    "scheduled-origin",
    "subagent",
    "unclassified",
  ] as const) {
    it(`refuses an invocation the host classified as ${invocation}`, async () => {
      // An in-session automation runs under its conversation's own key, so the
      // classification - not the key shape - has to refuse it.
      const s = scope("agent:ops:main", { goal: makeGoal() }, { invocation });
      await s.seed();
      const result = await s.tool().execute(`call-${invocation}`, {
        seconds: 60,
        reason: "waiting for CI",
      });

      expect(result.details).toMatchObject(refusal);
      expect(s.readGoal()?.wait).toBeUndefined();
      expect(peekGoalWaitTimer(s.sessionKey)).toBeUndefined();
    });
  }

  it("refuses a run the host did not classify", async () => {
    const s = scope("agent:ops:main", { goal: makeGoal() });
    await s.seed();
    // An adapter that supplies no classification must not be treated as an
    // eligible conversation turn.
    const tool = createGoalWaitTool({
      agentSessionKey: s.sessionKey,
      runSessionKey: s.sessionKey,
      sessionAgentId: "ops",
      config: s.config,
    });
    const result = await tool.execute("call-unclassified", {
      seconds: 60,
      reason: "waiting for CI",
    });

    expect(result.details).toMatchObject(refusal);
    expect(s.readGoal()?.wait).toBeUndefined();
    expect(peekGoalWaitTimer(s.sessionKey)).toBeUndefined();
  });
});

describe("goal_wait invocation classification", () => {
  it("narrows eligibility on every host fact", () => {
    expect(classifyGoalWaitInvocation({ admissionSource: "operator-schedule" })).toBe("scheduler");
    expect(classifyGoalWaitInvocation({ admissionSource: "requester-schedule" })).toBe("scheduler");
    expect(classifyGoalWaitInvocation({ trigger: "cron" })).toBe("cron");
    expect(classifyGoalWaitInvocation({ operatorOriginStartGrant: "operator.cron" })).toBe("cron");
    expect(classifyGoalWaitInvocation({ spawnedBy: "agent:ops:main" })).toBe("subagent");
    expect(classifyGoalWaitInvocation({ sessionEventScheduledOrigin: true })).toBe(
      "scheduled-origin",
    );
    // A plain user turn and a goal wake (an unscheduled session event) stay eligible.
    expect(classifyGoalWaitInvocation({ trigger: "user" })).toBe("conversation");
    expect(
      classifyGoalWaitInvocation({ trigger: "event", sessionEventScheduledOrigin: false }),
    ).toBe("conversation");
  });

  it("is fail-closed: empty or unreadable facts are refused, never a conversation", () => {
    // No trustworthy facts at all must not read as an eligible turn.
    expect(classifyGoalWaitInvocation({})).toBe("unclassified");
    // An internal continuation or a manual run must not widen eligibility either.
    expect(classifyGoalWaitInvocation({ trigger: "memory" })).toBe("unclassified");
    expect(classifyGoalWaitInvocation({ trigger: "overflow" })).toBe("unclassified");
    expect(classifyGoalWaitInvocation({ trigger: "manual" })).toBe("unclassified");
    expect(isGoalWaitInvocationEligible("unclassified")).toBe(false);
    // A fully populated conversation fact set stays eligible.
    expect(
      classifyGoalWaitInvocation({
        admissionSource: undefined,
        trigger: "user",
        spawnedBy: null,
        operatorOriginStartGrant: undefined,
        sessionEventScheduledOrigin: false,
      }),
    ).toBe("conversation");
  });
});
