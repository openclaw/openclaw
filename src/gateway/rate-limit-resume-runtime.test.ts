import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { FailoverError } from "../agents/failover/error.js";
import { scheduleRateLimitResumeForFailure } from "../auto-reply/reply/agent-runner-rate-limit-resume.js";
import { upsertSessionEntryCore as upsertSessionEntry } from "../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { recordRateLimitResume } from "../sessions/rate-limit-resume.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../state/openclaw-agent-db.js";
import { OperatorRefusalError } from "./operator-refusal.js";

const mocks = vi.hoisted(() => ({
  prepareAuthority: vi.fn(),
  captureTarget: vi.fn(),
  enqueue: vi.fn(),
  recordFailure: vi.fn(),
  discover: vi.fn(),
}));

vi.mock("./session-sharing-authorization-async.js", () => ({
  prepareSessionSystemTurnAuthority: mocks.prepareAuthority,
}));
vi.mock("../auto-reply/reply/session-event-handoff.js", () => ({
  captureSessionEventTargetForHost: mocks.captureTarget,
  enqueueSessionEventForHost: mocks.enqueue,
}));
vi.mock("../sessions/session-run-error.js", () => ({
  recordGatewaySessionRunFailure: mocks.recordFailure,
}));
vi.mock("./session-restart-resume-discovery.js", () => ({
  discoverRestartSessionStores: mocks.discover,
}));

const {
  armRateLimitResume,
  cancelRateLimitResumeForSession,
  isRateLimitResumeRuntimeActive,
  rearmPersistedRateLimitResumes,
  startRateLimitResumeRuntime,
} = await import("./rate-limit-resume-runtime.js");
const { cancelRateLimitResumeForUserTurn } =
  await import("../auto-reply/reply/agent-runner-rate-limit-resume.js");

const HOUR = 3_600_000;
const SOURCE = {
  kind: "gateway",
  snapshot: { scopes: ["operator.sessions.write"] },
} as never;

describe("rate-limit resume runtime", () => {
  const tempDirs = createTempDirTracker();
  let scope: { agentId: string; sessionKey: string; storePath: string };
  let scheduler: GatewayScheduler;
  let stop: (() => Promise<void>) | undefined;
  const warn = vi.fn();
  const release = vi.fn();
  const read = () => readSessionEntryReadOnlyInWorker({ ...scope, readConsistency: "latest" });
  const start = () => {
    stop = startRateLimitResumeRuntime({
      scheduler,
      context: { resolveGatewayContext: () => undefined } as never,
      log: { warn },
    });
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    const dir = tempDirs.make("openclaw-rl-resume-rt-");
    scope = {
      agentId: "main",
      sessionKey: "agent:main:main",
      storePath: path.join(dir, "sessions.json"),
    };
    await upsertSessionEntry(scope, { sessionId: "s1", updatedAt: 1 });
    scheduler = new GatewayScheduler();
    mocks.discover.mockResolvedValue([{ ...scope, physicalAgentId: "main" }]);
    mocks.prepareAuthority.mockResolvedValue({ authority: { id: "restored" }, release });
    mocks.captureTarget.mockResolvedValue({ sessionId: "s1" });
    mocks.enqueue.mockReturnValue({
      accepted: Promise.resolve({ ok: true }),
      settled: Promise.resolve({ status: "completed" }),
    });
  });

  afterEach(async () => {
    await stop?.();
    stop = undefined;
    await scheduler.stop();
    for (const dir of tempDirs.dirs) {
      await closeOpenClawAgentDatabasesAsync(dir);
      closeOpenClawAgentDatabasesForTest(dir);
    }
    tempDirs.cleanup();
  });

  it("restart: an overdue persisted record is re-armed and fires with restored authority", async () => {
    const now = Date.now();
    // Written while the Gateway was down: due in the past once the process restarts.
    await recordRateLimitResume(scope, {
      turnId: "turn-1",
      resetAtMs: now + 50,
      nowMs: now,
      operatorSource: SOURCE,
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 80);
    });
    start();
    expect(await rearmPersistedRateLimitResumes()).toBe(1);
    await vi.waitFor(() => expect(mocks.enqueue).toHaveBeenCalledTimes(1));
    expect(mocks.prepareAuthority).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: scope.sessionKey,
        operatorSource: SOURCE,
        preserveRecordedSource: true,
      }),
    );
    expect(mocks.enqueue.mock.calls[0]?.[1]).toMatchObject({
      source: "restart",
      sourceRunId: "turn-1",
      sessionKey: scope.sessionKey,
    });
    await vi.waitFor(() => expect(release).toHaveBeenCalled());
    // Attempted tombstone: no authority kept, never rearmed.
    expect((await read())?.rateLimitResume).toEqual({
      dueAtMs: expect.any(Number),
      turnId: "turn-1",
      attempted: true,
    });
    expect(await rearmPersistedRateLimitResumes()).toBe(0);
  });

  it("a future record is armed at its due time and does not fire early", async () => {
    const now = Date.now();
    await recordRateLimitResume(scope, {
      turnId: "turn-1",
      resetAtMs: now + HOUR,
      nowMs: now,
      operatorSource: SOURCE,
    });
    start();
    expect(await rearmPersistedRateLimitResumes()).toBe(1);
    expect(scheduler.nextWakeAtMs).toBe((await read())!.rateLimitResume!.dueAtMs);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("unrestorable authority posts a notice and never runs the turn", async () => {
    const now = Date.now();
    await recordRateLimitResume(scope, { turnId: "turn-2", resetAtMs: now + 20, nowMs: now });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 40);
    });
    start();
    await rearmPersistedRateLimitResumes();
    await vi.waitFor(() => expect(mocks.recordFailure).toHaveBeenCalledTimes(1));
    expect(mocks.prepareAuthority).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.recordFailure.mock.calls[0]?.[0].notice).toMatch(
      /rate limit has reset.*not resumed automatically.*Send a message to retry/u,
    );
  });

  it("an admission refusal posts a notice and never runs the turn", async () => {
    mocks.prepareAuthority.mockRejectedValue(new OperatorRefusalError("owner-removed"));
    const now = Date.now();
    await recordRateLimitResume(scope, {
      turnId: "turn-3",
      resetAtMs: now + 20,
      nowMs: now,
      operatorSource: SOURCE,
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 40);
    });
    start();
    await rearmPersistedRateLimitResumes();
    await vi.waitFor(() => expect(mocks.recordFailure).toHaveBeenCalledTimes(1));
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.recordFailure.mock.calls[0]?.[0].notice).toMatch(/rate limit has reset/u);
  });

  it("a user message cancels the record and the armed wake", async () => {
    const now = Date.now();
    start();
    await recordRateLimitResume(scope, {
      turnId: "turn-4",
      resetAtMs: now + HOUR,
      nowMs: now,
      operatorSource: SOURCE,
    });
    armRateLimitResume(scope, { dueAtMs: now + HOUR });
    expect(scheduler.nextWakeAtMs).not.toBeNull();
    await cancelRateLimitResumeForUserTurn(scope);
    expect((await read())?.rateLimitResume).toBeUndefined();
    expect(scheduler.nextWakeAtMs).toBeNull();
  });

  it("an explicit cancel also clears an attempted tombstone", async () => {
    const now = Date.now();
    start();
    await recordRateLimitResume(scope, { turnId: "t", resetAtMs: now + HOUR, nowMs: now });
    await cancelRateLimitResumeForSession(scope);
    expect((await read())?.rateLimitResume).toBeUndefined();
  });

  describe("reply notice", () => {
    const failure = (
      soonestCooldownExpiry: number | null,
      reason: "rate_limit" | "billing" = "rate_limit",
    ) =>
      new FailoverError("limited", {
        reason,
        provider: "claude-cli",
        model: "sonnet",
        soonestCooldownExpiry,
      } as never);
    const notice = (error: unknown) =>
      scheduleRateLimitResumeForFailure({
        error,
        runId: "turn-n",
        sessionKey: scope.sessionKey,
        storePath: scope.storePath,
        agentId: "main",
      });

    it("appears only when a record was written", async () => {
      start();
      const now = Date.now();
      expect(await notice(failure(null))).toBeUndefined();
      expect(await notice(failure(now + 36 * 24 * HOUR))).toBeUndefined();
      expect(await notice(failure(now + HOUR, "billing"))).toBeUndefined();
      expect((await read())?.rateLimitResume).toBeUndefined();
      const text = await notice(failure(now + HOUR));
      expect(text).toMatch(/^Resuming automatically at .+\.$/u);
      expect((await read())?.rateLimitResume?.dueAtMs).toBe(now + HOUR);
    });

    it("second failure keeps one record at the minimum", async () => {
      start();
      const now = Date.now();
      await notice(failure(now + 2 * HOUR));
      await notice(failure(now + HOUR));
      await notice(failure(now + 3 * HOUR));
      expect((await read())?.rateLimitResume?.dueAtMs).toBe(now + HOUR);
    });

    it("is not promised without a running Gateway runtime", async () => {
      expect(isRateLimitResumeRuntimeActive()).toBe(false);
      expect(await notice(failure(Date.now() + HOUR))).toBeUndefined();
      expect((await read())?.rateLimitResume).toBeUndefined();
    });

    it("loop guard: a failure after the attempted resume does not reschedule", async () => {
      start();
      const now = Date.now();
      await recordRateLimitResume(scope, { turnId: "turn-n", resetAtMs: now + 20, nowMs: now });
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 40);
      });
      const { claimRateLimitResume } = await import("../sessions/rate-limit-resume.js");
      await claimRateLimitResume(scope, Date.now());
      expect(await notice(failure(Date.now() + HOUR))).toBeUndefined();
    });
  });
});
