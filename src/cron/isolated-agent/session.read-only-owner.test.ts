import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveCronRunSessionKeys } from "./session-key.js";
import { resolveCronSession } from "./session.js";

const NOW_MS = 1_800_000_000_000;
const OWNER = "agent:main:main";
const RUN = "agent:main:cron:job1";

function resolve(params: {
  ownerMode?: SessionEntry["permissionMode"];
  forceNew: boolean;
  withPermissionSource: boolean;
}) {
  const store: Record<string, SessionEntry> = {
    [OWNER]: {
      sessionId: "owner",
      updatedAt: NOW_MS - 10,
      ...(params.ownerMode ? { permissionMode: params.ownerMode } : {}),
    },
  };
  return resolveCronSession({
    cfg: {},
    sessionKey: RUN,
    ...(params.withPermissionSource ? { permissionSourceSessionKey: OWNER } : {}),
    agentId: "main",
    nowMs: NOW_MS,
    forceNew: params.forceNew,
    exactRunSession: true,
    store,
    lifecycleTimestamps: {},
  });
}

describe("detached cron runs and a read-only scheduling conversation", () => {
  it.each(["isolated", "current"] as const)("keeps read-only on a fresh %s run row", () => {
    const result = resolve({ ownerMode: "read-only", forceNew: true, withPermissionSource: true });
    expect(result.sessionEntry.permissionMode).toBe("read-only");
  });

  it.each([undefined, "guarded", "workspace", "full"] as const)(
    "does not add a mode when the owner is %s",
    (ownerMode) => {
      const result = resolve({ ownerMode, forceNew: true, withPermissionSource: true });
      expect(result.sessionEntry.permissionMode).toBeUndefined();
    },
  );

  it("adds nothing without a scheduling conversation", () => {
    const result = resolve({ ownerMode: "read-only", forceNew: true, withPermissionSource: false });
    expect(result.sessionEntry.permissionMode).toBeUndefined();
  });
});

describe("resolveCronRunSessionKeys permission source", () => {
  const cfg = {};
  const job = (sessionTarget: string, owner = true) =>
    ({
      id: "job1",
      sessionTarget,
      payload: { kind: "agentTurn", message: "x" },
      ...(owner
        ? {
            owner: { agentId: "main", sessionKey: OWNER, accountId: "default" },
            scheduledToolPolicy: {
              version: 1,
              mode: "account",
              ownerSessionKey: OWNER,
              ownerAccountId: "default",
            },
          }
        : {}),
    }) as never;

  it("names the owner conversation for isolated and current jobs", () => {
    for (const target of ["isolated", "current"]) {
      const keys = resolveCronRunSessionKeys({ job: job(target), agentId: "main", cfg });
      expect(keys.permissionSourceSessionKey).toBe(OWNER);
    }
  });

  it("names none for in-session targets or ownerless (operator) jobs", () => {
    expect(
      resolveCronRunSessionKeys({ job: job("main"), agentId: "main", cfg })
        .permissionSourceSessionKey,
    ).toBeUndefined();
    expect(
      resolveCronRunSessionKeys({ job: job("isolated", false), agentId: "main", cfg })
        .permissionSourceSessionKey,
    ).toBeUndefined();
  });
});
