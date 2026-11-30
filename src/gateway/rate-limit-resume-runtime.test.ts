import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { recordNativeChildRateLimitResume } from "../agents/command/native-child-rate-limit-resume.js";
import { FailoverError } from "../agents/failover/error.js";
import { cancelChildRateLimitResume } from "../agents/subagents/registry/subagent-control-kill-runtime.js";
import { createRunEntry } from "../agents/subagents/registry/subagent-registry-lifecycle-controller.test-support.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { scheduleRateLimitResumeForFailure } from "../auto-reply/reply/agent-runner-rate-limit-resume.js";
import { upsertSessionEntryCore as upsertSessionEntry } from "../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import {
  rateLimitResumeSkipReason,
  restartResumeSkipReason,
} from "../config/sessions/session-run-lifecycle-projection.js";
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
  completeChild: vi.fn(),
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
vi.mock("../agents/subagents/registry/subagent-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/subagents/registry/subagent-registry.js")>()),
  completeSubagentRunWithRecovery: mocks.completeChild,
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

  describe("subagent children", () => {
    const CHILD_KEY = "agent:main:subagent:child-1";
    let child: { agentId: string; sessionKey: string; storePath: string };
    const readChild = () =>
      readSessionEntryReadOnlyInWorker({ ...child, readConsistency: "latest" });
    const limited = (resetAtMs: number) =>
      new FailoverError("limited", {
        reason: "rate_limit",
        provider: "claude-cli",
        model: "sonnet",
        soonestCooldownExpiry: resetAtMs,
      } as never);
    const schedule = (resetAtMs: number) =>
      scheduleRateLimitResumeForFailure({
        error: limited(resetAtMs),
        runId: "child-turn",
        sessionKey: CHILD_KEY,
        storePath: scope.storePath,
        agentId: "main",
      });

    beforeEach(async () => {
      child = { ...scope, sessionKey: CHILD_KEY };
      await upsertSessionEntry(child, { sessionId: "child-s1", updatedAt: 1 });
      subagentRuns.clear();
    });
    afterEach(() => subagentRuns.clear());

    const registerChildRun = (requesterOperatorSource?: unknown) =>
      subagentRuns.set(
        "child-run",
        createRunEntry({
          runId: "child-run",
          childSessionKey: CHILD_KEY,
          childAgentId: "main",
          requesterSessionKey: scope.sessionKey,
          ...(requesterOperatorSource
            ? { requesterOperatorSource: requesterOperatorSource as never }
            : {}),
        }),
      );

    it("defers under the authority its spawning requester delegated", async () => {
      start();
      registerChildRun(SOURCE);
      const text = await schedule(Date.now() + HOUR);
      expect(text).toMatch(/^Resuming automatically at /u);
      expect((await readChild())?.rateLimitResume).toMatchObject({
        turnId: "child-turn",
        operatorSource: SOURCE,
      });
    });

    it("native child recording ignores non-child sessions", async () => {
      start();
      expect(
        await recordNativeChildRateLimitResume({
          error: limited(Date.now() + HOUR),
          runId: "t",
          sessionKey: scope.sessionKey,
          storePath: scope.storePath,
        }),
      ).toBeUndefined();
      expect((await read())?.rateLimitResume).toBeUndefined();
    });

    it("writes nothing when no delegated authority was recorded", async () => {
      start();
      registerChildRun(undefined);
      expect(await schedule(Date.now() + HOUR)).toBeUndefined();
      expect((await readChild())?.rateLimitResume).toBeUndefined();
    });

    it("writes nothing for a child session with no registered run", async () => {
      start();
      expect(await schedule(Date.now() + HOUR)).toBeUndefined();
      expect((await readChild())?.rateLimitResume).toBeUndefined();
    });

    it("restart: re-arms the child's record and fires the resume into the child session", async () => {
      const now = Date.now();
      await recordRateLimitResume(child, {
        turnId: "child-turn",
        resetAtMs: now + 30,
        nowMs: now,
        operatorSource: SOURCE,
      });
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 60);
      });
      mocks.captureTarget.mockResolvedValue({ sessionId: "child-s1" });
      start();
      expect(await rearmPersistedRateLimitResumes()).toBe(1);
      await vi.waitFor(() => expect(mocks.enqueue).toHaveBeenCalledTimes(1));
      expect(mocks.enqueue.mock.calls[0]?.[1]).toMatchObject({
        source: "restart",
        sessionKey: CHILD_KEY,
      });
      expect(mocks.recordFailure).not.toHaveBeenCalled();
    });

    it("a kill, or a user message into the child, clears the record and the wake", async () => {
      const now = Date.now();
      start();
      for (const clear of [
        () => cancelChildRateLimitResume(child),
        () => cancelRateLimitResumeForUserTurn(child),
      ]) {
        await recordRateLimitResume(child, {
          turnId: "child-turn",
          resetAtMs: now + HOUR,
          nowMs: now,
          operatorSource: SOURCE,
        });
        armRateLimitResume(child, { dueAtMs: now + HOUR });
        await clear();
        expect((await readChild())?.rateLimitResume).toBeUndefined();
        expect(scheduler.nextWakeAtMs).toBeNull();
      }
    });

    it("authority that cannot be restored ends the parked child as a failure naming the reset", async () => {
      const now = Date.now();
      await recordRateLimitResume(child, {
        turnId: "child-turn",
        resetAtMs: now + 30,
        nowMs: now,
      });
      registerChildRun(undefined);
      const run = subagentRuns.get("child-run")!;
      run.pauseReason = "rate_limit_resume";
      run.execution.endedAt = now;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 60);
      });
      start();
      await rearmPersistedRateLimitResumes();
      await vi.waitFor(() => expect(mocks.completeChild).toHaveBeenCalledTimes(1));
      expect(mocks.completeChild.mock.calls[0]?.[0]).toMatchObject({
        runId: "child-run",
        settleYielded: true,
        outcome: {
          status: "error",
          error: expect.stringMatching(/Rate limit reset at .*not resumed automatically/u),
        },
      });
      expect(mocks.enqueue).not.toHaveBeenCalled();
    });

    it("restart resume still skips children; only the rate-limit path waives it", () => {
      expect(restartResumeSkipReason(CHILD_KEY)).toBe("subagent");
      expect(rateLimitResumeSkipReason(CHILD_KEY)).toBeUndefined();
      expect(rateLimitResumeSkipReason("agent:main:cron:job")).toBe("cron");
      expect(rateLimitResumeSkipReason("agent:main:acp:x")).toBe("external-owner");
    });
  });

  describe("review fixes", () => {
    const SCOPE_ENV = "OPENCLAW_GATEWAY_RESTART_RESUME_SCOPE";
    afterEach(() => vi.unstubAllEnvs());

    const recordSoon = async (ms = 40) => {
      const now = Date.now();
      await recordRateLimitResume(scope, {
        turnId: "turn-1",
        resetAtMs: now + ms,
        nowMs: now,
        operatorSource: SOURCE,
      });
    };
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      });

    it("supervisor scope: re-arm retires a record written under another scope", async () => {
      vi.stubEnv(SCOPE_ENV, "scope-a");
      await recordSoon(HOUR);
      expect((await read())?.rateLimitResume?.scope).toBe("scope-a");
      vi.stubEnv(SCOPE_ENV, "scope-b");
      start();
      expect(await rearmPersistedRateLimitResumes()).toBe(0);
      expect(scheduler.nextWakeAtMs).toBeNull();
      expect((await read())?.rateLimitResume).toBeUndefined();
      expect(mocks.enqueue).not.toHaveBeenCalled();
    });

    it("supervisor scope: firing refuses when the scope changed after arming", async () => {
      vi.stubEnv(SCOPE_ENV, "scope-a");
      await recordSoon(60);
      start();
      expect(await rearmPersistedRateLimitResumes()).toBe(1);
      vi.stubEnv(SCOPE_ENV, "scope-b");
      await sleep(200);
      expect(mocks.enqueue).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("supervisor scope changed"));
    });

    it("stop: firing refuses a session marked aborted", async () => {
      await recordSoon(40);
      await upsertSessionEntry(scope, { abortedLastRun: true });
      await sleep(80);
      start();
      await rearmPersistedRateLimitResumes();
      await sleep(150);
      expect(mocks.enqueue).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("was stopped"));
    });

    it("stop: firing refuses when the stop cutoff is newer than the record", async () => {
      await recordSoon(40);
      await upsertSessionEntry(scope, { abortCutoffTimestamp: Date.now() + 1 });
      await sleep(80);
      start();
      await rearmPersistedRateLimitResumes();
      await sleep(150);
      expect(mocks.enqueue).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("stopped after the failure"));
    });

    it("stop: the stop writer cancels the pending record", async () => {
      await recordSoon(HOUR);
      const entry = (await read())!;
      const store = { [scope.sessionKey]: entry };
      const { persistAbortTargetEntry } =
        await import("../auto-reply/reply/commands-session-store.js");
      await persistAbortTargetEntry({
        entry: entry as never,
        key: scope.sessionKey,
        sessionStore: store as never,
        storePath: scope.storePath,
      });
      const after = await read();
      expect(after?.abortedLastRun).toBe(true);
      expect(after?.rateLimitResume).toBeUndefined();
    });

    it("upgrade: a session entry without rateLimitResume loads, round-trips and accepts a record", async () => {
      const legacy = { sessionId: "legacy-s", updatedAt: 5, sessionStartedAt: 3 };
      await upsertSessionEntry(scope, legacy);
      const loaded = await read();
      expect(loaded?.sessionId).toBe("legacy-s");
      expect(loaded && "rateLimitResume" in loaded && loaded.rateLimitResume).toBeFalsy();
      await upsertSessionEntry(scope, { label: "kept" } as never);
      expect((await read())?.sessionId).toBe("legacy-s");
      await recordSoon(HOUR);
      expect((await read())?.rateLimitResume?.turnId).toBe("turn-1");
      expect(await cancelRateLimitResumeForSession(scope)).toBeUndefined();
      const final = await read();
      expect(final?.rateLimitResume).toBeUndefined();
      expect(final?.sessionId).toBe("legacy-s");
    });
  });
});
