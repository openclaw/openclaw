import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  upsertSessionEntryCore as upsertSessionEntry,
  patchSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../state/openclaw-agent-db.js";
import {
  RATE_LIMIT_RESUME_MAX_HORIZON_MS,
  cancelRateLimitResume,
  claimRateLimitResume,
  planRateLimitResume,
  recordRateLimitResume,
} from "./rate-limit-resume.js";

const NOW = 1_000_000;
const HOUR = 3_600_000;

describe("planRateLimitResume", () => {
  it("writes one record at the reset time", () => {
    expect(planRateLimitResume({ turnId: "t1", resetAtMs: NOW + HOUR, nowMs: NOW })).toEqual({
      action: "write",
      record: { dueAtMs: NOW + HOUR, turnId: "t1", recordedAtMs: NOW },
    });
  });

  it("keeps the minimum reset for a later failure of the same turn", () => {
    const first = planRateLimitResume({ turnId: "t1", resetAtMs: NOW + 2 * HOUR, nowMs: NOW });
    if (first.action !== "write") {
      throw new Error("expected write");
    }
    const earlier = planRateLimitResume({
      existing: first.record,
      turnId: "t1",
      resetAtMs: NOW + HOUR,
      nowMs: NOW,
    });
    expect(earlier).toMatchObject({ action: "write", record: { dueAtMs: NOW + HOUR } });
    const later = planRateLimitResume({
      existing: first.record,
      turnId: "t1",
      resetAtMs: NOW + 3 * HOUR,
      nowMs: NOW,
    });
    expect(later).toMatchObject({ action: "write", record: { dueAtMs: NOW + 2 * HOUR } });
  });

  it.each([
    ["unknown reset", undefined, "no-reset"],
    ["null reset", null, "no-reset"],
    ["NaN reset", Number.NaN, "no-reset"],
    ["past reset", NOW - 1, "past"],
    ["more than 35 days", NOW + RATE_LIMIT_RESUME_MAX_HORIZON_MS + 1, "too-far"],
  ] as const)("skips: %s", (_name, resetAtMs, reason) => {
    expect(planRateLimitResume({ turnId: "t1", resetAtMs, nowMs: NOW })).toEqual({
      action: "skip",
      reason,
    });
  });

  it("accepts exactly 35 days", () => {
    expect(
      planRateLimitResume({
        turnId: "t1",
        resetAtMs: NOW + RATE_LIMIT_RESUME_MAX_HORIZON_MS,
        nowMs: NOW,
      }).action,
    ).toBe("write");
  });

  it("never reschedules once attempted (loop guard), even for the resumed run's own id", () => {
    expect(
      planRateLimitResume({
        existing: { dueAtMs: NOW - 1, turnId: "t1", attempted: true },
        turnId: "resumed-run",
        resetAtMs: NOW + HOUR,
        nowMs: NOW,
      }),
    ).toEqual({ action: "skip", reason: "already-attempted" });
  });

  it("a different turn replaces a pending record", () => {
    expect(
      planRateLimitResume({
        existing: { dueAtMs: NOW + HOUR, turnId: "t1" },
        turnId: "t2",
        resetAtMs: NOW + 5 * HOUR,
        nowMs: NOW,
      }),
    ).toMatchObject({ action: "write", record: { turnId: "t2", dueAtMs: NOW + 5 * HOUR } });
  });
});

describe("rate-limit resume record store", () => {
  const tempDirs = createTempDirTracker();
  let scope: { agentId: string; sessionKey: string; storePath: string };
  const read = () => readSessionEntryReadOnlyInWorker({ ...scope, readConsistency: "latest" });

  beforeEach(async () => {
    const dir = tempDirs.make("openclaw-rl-resume-");
    scope = {
      agentId: "main",
      sessionKey: "agent:main:main",
      storePath: path.join(dir, "sessions.json"),
    };
    await upsertSessionEntry(scope, { sessionId: "s1", updatedAt: 1 });
  });

  afterEach(async () => {
    for (const dir of tempDirs.dirs) {
      await closeOpenClawAgentDatabasesAsync(dir);
      closeOpenClawAgentDatabasesForTest(dir);
    }
    tempDirs.cleanup();
  });

  it("persists exactly one record at the minimum reset", async () => {
    const now = Date.now();
    await recordRateLimitResume(scope, { turnId: "t1", resetAtMs: now + 2 * HOUR, nowMs: now });
    const second = await recordRateLimitResume(scope, {
      turnId: "t1",
      resetAtMs: now + HOUR,
      nowMs: now,
    });
    expect(second?.dueAtMs).toBe(now + HOUR);
    expect((await read())?.rateLimitResume).toEqual({
      dueAtMs: now + HOUR,
      turnId: "t1",
      recordedAtMs: now,
    });
  });

  it("writes nothing without a usable reset", async () => {
    const now = Date.now();
    expect(await recordRateLimitResume(scope, { turnId: "t1", resetAtMs: null, nowMs: now })).toBe(
      undefined,
    );
    expect(
      await recordRateLimitResume(scope, {
        turnId: "t1",
        resetAtMs: now + RATE_LIMIT_RESUME_MAX_HORIZON_MS + 1,
        nowMs: now,
      }),
    ).toBe(undefined);
    expect((await read())?.rateLimitResume).toBeUndefined();
  });

  it("claims a due record once, leaving an attempted tombstone without authority", async () => {
    const now = Date.now();
    await recordRateLimitResume(scope, {
      turnId: "t1",
      resetAtMs: now + HOUR,
      nowMs: now,
      operatorSource: { kind: "unavailable" },
    });
    expect(await claimRateLimitResume(scope, now)).toBeUndefined();
    const claimed = await claimRateLimitResume(scope, now + HOUR);
    expect(claimed?.record.operatorSource).toEqual({ kind: "unavailable" });
    expect(claimed?.sessionId).toBe("s1");
    expect(await claimRateLimitResume(scope, now + 2 * HOUR)).toBeUndefined();
    expect((await read())?.rateLimitResume).toEqual({
      dueAtMs: now + HOUR,
      turnId: "t1",
      attempted: true,
    });
    // Loop guard: the resumed run failing again does not reschedule.
    expect(
      await recordRateLimitResume(scope, {
        turnId: "resumed",
        resetAtMs: now + 3 * HOUR,
        nowMs: now + HOUR,
      }),
    ).toBeUndefined();
  });

  it("cancel deletes the record", async () => {
    const now = Date.now();
    await recordRateLimitResume(scope, { turnId: "t1", resetAtMs: now + HOUR, nowMs: now });
    expect(await cancelRateLimitResume(scope)).toBe(true);
    expect(await cancelRateLimitResume(scope)).toBe(false);
    expect((await read())?.rateLimitResume).toBeUndefined();
  });

  it("a model or account change cancels the record; unrelated writes keep it", async () => {
    const now = Date.now();
    await recordRateLimitResume(scope, { turnId: "t1", resetAtMs: now + HOUR, nowMs: now });
    await patchSessionEntryCore(scope, () => ({ label: "unrelated" }));
    expect((await read())?.rateLimitResume?.turnId).toBe("t1");
    await patchSessionEntryCore(scope, () => ({ modelOverride: "other-model" }));
    expect((await read())?.rateLimitResume).toBeUndefined();

    await recordRateLimitResume(scope, { turnId: "t2", resetAtMs: now + HOUR, nowMs: now });
    await patchSessionEntryCore(scope, () => ({ authProfileOverride: "anthropic:work" }));
    expect((await read())?.rateLimitResume).toBeUndefined();
  });
});
