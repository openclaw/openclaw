import { describe, expect, it } from "vitest";
import { resolveChildAdmission } from "../../agents/child-admission.js";
import { getSubagentDepthFromEntryLookup } from "../../agents/subagents/spawn/subagent-depth-policy.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveCronRunSessionKeys } from "./session-key.js";
import { resolveCronSession } from "./session.js";

const NOW_MS = 1_800_000_000_000;
const OWNER = "agent:main:main";
const RUN = "agent:main:cron:job1";

function resolveDetached(params?: {
  ownerDepth?: number;
  withDepthSource?: boolean;
  forceNew?: boolean;
}) {
  const store: Record<string, SessionEntry> = {
    [OWNER]: {
      sessionId: "owner-session",
      updatedAt: NOW_MS - 10,
      ...(params?.ownerDepth !== undefined ? { spawnDepth: params.ownerDepth } : {}),
    },
  };
  return resolveCronSession({
    cfg: {},
    sessionKey: RUN,
    ...(params?.withDepthSource ? { depthSourceSessionKey: OWNER } : {}),
    agentId: "main",
    nowMs: NOW_MS,
    forceNew: params?.forceNew ?? true,
    exactRunSession: true,
    store,
    lifecycleTimestamps: {},
  });
}

describe("detached cron run creator spawn depth", () => {
  it("carries the creator's spawn depth onto a fresh run session", () => {
    const result = resolveDetached({ ownerDepth: 1, withDepthSource: true });
    expect(result.sessionEntry.spawnDepth).toBe(1);
  });

  it("leaves root creators at depth zero", () => {
    expect(
      resolveDetached({ ownerDepth: 0, withDepthSource: true }).sessionEntry.spawnDepth,
    ).toBeUndefined();
    expect(resolveDetached({ withDepthSource: true }).sessionEntry.spawnDepth).toBeUndefined();
  });

  it("does not copy a creator's depth when no depth source is supplied", () => {
    expect(
      resolveDetached({ ownerDepth: 2, withDepthSource: false }).sessionEntry.spawnDepth,
    ).toBeUndefined();
  });

  it("makes the run's sessions_spawn hit the creator's depth limit", () => {
    const result = resolveDetached({ ownerDepth: 1, withDepthSource: true });
    const runKey = `${RUN}:run:${result.sessionEntry.sessionId}`;
    const callerDepth = getSubagentDepthFromEntryLookup(runKey, (key) =>
      key === runKey ? result.sessionEntry : undefined,
    );
    expect(callerDepth).toBe(1);
    const admission = resolveChildAdmission({
      callerDepth,
      maxSpawnDepth: 1,
      collect: false,
      activeChildren: 0,
      maxActiveChildren: 5,
    });
    expect(admission.ok).toBe(false);
    if (!admission.ok) {
      expect(admission.governingCap).toBe("subagents.maxSpawnDepth");
      expect(admission.error).toContain("current depth: 1, max: 1");
    }
  });
});

describe("resolveCronRunSessionKeys depth source", () => {
  const job = (sessionTarget: string, overrides: Record<string, unknown> = {}) =>
    ({
      id: "job1",
      sessionTarget,
      payload: { kind: "agentTurn", message: "x" },
      ...overrides,
    }) as never;

  it("uses the creator conversation for detached jobs", () => {
    const isolated = resolveCronRunSessionKeys({
      job: job("isolated", { owner: { agentId: "main", sessionKey: OWNER } }),
      agentId: "main",
      cfg: {},
    });
    expect(isolated.depthSourceSessionKey).toBe(OWNER);

    const sourceConversationOnly = resolveCronRunSessionKeys({
      job: job("isolated", { sourceConversation: { sessionKey: OWNER } }),
      agentId: "main",
      cfg: {},
    });
    expect(sourceConversationOnly.depthSourceSessionKey).toBe(OWNER);
  });

  it("uses the bound conversation for current-target jobs", () => {
    const bound = "agent:main:current-conversation";
    const keys = resolveCronRunSessionKeys({
      job: job("current", {
        sessionKey: bound,
        owner: { agentId: "main", sessionKey: OWNER },
      }),
      agentId: "main",
      cfg: {},
    });
    expect(keys.depthSourceSessionKey).toBe(bound);
  });

  it("names no depth source for ownerless jobs or non-detached targets", () => {
    expect(
      resolveCronRunSessionKeys({ job: job("isolated"), agentId: "main", cfg: {} })
        .depthSourceSessionKey,
    ).toBeUndefined();
    expect(
      resolveCronRunSessionKeys({
        job: job("session:agent:main:main", { owner: { agentId: "main", sessionKey: OWNER } }),
        agentId: "main",
        cfg: {},
      }).depthSourceSessionKey,
    ).toBeUndefined();
  });
});
