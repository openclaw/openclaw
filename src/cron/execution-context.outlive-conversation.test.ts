import { describe, expect, it } from "vitest";
import {
  buildScheduledExecutionContext,
  resolveOutlivedParentSessionId,
  type ScheduledAdmissionFacts,
  type ScheduledExecutionFacts,
} from "./execution-context.js";
import type { CronStoredJob } from "./types.js";

const PARENT_KEY = "agent:main:dashboard:parent";
const RUN_KEY = "agent:main:cron:job-1:run:run-session";
const MAIN_KEY = "agent:main:main";
const SOURCE = { sessionKey: PARENT_KEY, sessionId: "parent-session", lifecycleRevision: "rev-1" };
const LIVE = {
  sessionId: "parent-session",
  lifecycleRevision: "rev-1",
  archived: false,
  sandboxRequired: false,
  workspaceDir: "/work/parent",
};

function linked(overrides: Partial<CronStoredJob> = {}): CronStoredJob {
  return {
    id: "job-1",
    agentId: "main",
    name: "Reminder",
    enabled: true,
    createdAtMs: 0,
    updatedAtMs: 0,
    schedule: { kind: "cron", expr: "0 9 * * 1-5" },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "remind", toolsAllow: ["*"] },
    delivery: { mode: "none" },
    state: {},
    owner: { agentId: "main", sessionKey: PARENT_KEY, accountId: "default" },
    scheduledToolPolicy: {
      version: 1,
      mode: "account",
      ownerSessionKey: PARENT_KEY,
      ownerAccountId: "default",
    },
    sourceConversation: SOURCE,
    createdActor: { type: "human", source: "profile", id: "profile-1" },
    ...overrides,
  } as CronStoredJob;
}

const outliving = (overrides: Partial<CronStoredJob> = {}) =>
  linked({ outliveConversation: true, ...overrides });

function facts(overrides: Partial<ScheduledAdmissionFacts> = {}): ScheduledAdmissionFacts {
  return {
    trigger: "cron",
    occurrence: { runId: "run-1" },
    agentId: "main",
    runSessionKey: RUN_KEY,
    agentMainSessionKey: MAIN_KEY,
    agentSandboxMode: "off",
    parentRow: LIVE,
    requesterCheck: { owner: true },
    ...overrides,
  };
}

function ready(job: CronStoredJob, f: ScheduledAdmissionFacts): ScheduledExecutionFacts {
  const result = buildScheduledExecutionContext(job, f);
  if (result.status !== "ready") {
    throw new Error(`expected ready, got ${JSON.stringify(result)}`);
  }
  return result.facts;
}

const ARCHIVED = { ...LIVE, archived: true };
const REMOVED = { missing: true } as const;

describe("a job that outlives its creating conversation", () => {
  it.each([
    ["archived", ARCHIVED],
    ["removed", REMOVED],
  ] as const)(
    "still pauses without the opt-in when its conversation is %s",
    (reason, parentRow) => {
      expect(buildScheduledExecutionContext(linked(), facts({ parentRow }))).toEqual({
        status: "pause",
        reason,
        parentSessionKey: PARENT_KEY,
      });
      expect(resolveOutlivedParentSessionId(linked(), parentRow)).toBeUndefined();
    },
  );

  it("runs detached, on its own memory, workspace and board, once its conversation is archived", () => {
    const context = ready(outliving(), facts({ parentRow: ARCHIVED }));
    expect(context.placement).toBe("detached");
    expect(context.principal).toMatchObject({
      kind: "parent",
      parent: { sessionKey: PARENT_KEY, sessionId: "parent-session" },
    });
    expect(context.authority).toMatchObject({ owner: true, basis: "profile-role" });
    expect(context.resources).toMatchObject({
      memory: { source: "run-session" },
      workspace: { source: "run-session" },
      boardSessionKey: RUN_KEY,
      mediaSessionKey: RUN_KEY,
      eventTargetSessionKey: MAIN_KEY,
      sandbox: { required: false, basis: [] },
    });
    expect(context.toolPolicy.automations).toEqual({ scope: "self", jobId: "job-1" });
  });

  it("keeps an archived conversation's sandbox requirement", () => {
    const context = ready(
      outliving(),
      facts({ parentRow: { ...ARCHIVED, sandboxRequired: true } }),
    );
    expect(context.resources.sandbox).toEqual({ required: true, basis: ["parent-row"] });
  });

  it("requires a sandbox once its conversation is deleted, since the requirement can no longer be read", () => {
    const context = ready(outliving(), facts({ parentRow: REMOVED }));
    expect(context.placement).toBe("detached");
    expect(context.principal).toMatchObject({
      kind: "parent",
      parent: { sessionKey: PARENT_KEY, sessionId: "parent-session" },
    });
    expect(context.resources.sandbox).toEqual({ required: true, basis: ["parent-row"] });
    expect(resolveOutlivedParentSessionId(outliving(), REMOVED)).toBe("parent-session");
  });

  it("never gains owner authority when its requester check fails", () => {
    const context = ready(
      outliving(),
      facts({ parentRow: ARCHIVED, requesterCheck: { owner: false } }),
    );
    expect(context.authority).toMatchObject({ owner: false, basis: "profile-role" });
    expect(context.toolPolicy.automations).toEqual({ scope: "self", jobId: "job-1" });
  });

  it("behaves as any linked child while its conversation is live", () => {
    const context = ready(outliving(), facts());
    expect(context.placement).toBe("child");
    expect(context.resources.memory).toMatchObject({ source: "parent" });
    expect(context.resources.workspace).toEqual({ source: "parent-row", dir: "/work/parent" });
    expect(resolveOutlivedParentSessionId(outliving(), LIVE)).toBeUndefined();
  });
});
