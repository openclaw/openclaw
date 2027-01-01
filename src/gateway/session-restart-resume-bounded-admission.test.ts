import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import type { SessionEventReceipt } from "../auto-reply/reply/session-event-contract.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { loadExactSessionEntry } from "../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createAgentDatabaseStartupObservation } from "../state/agent-database-startup-observation.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { decideChannelOwnerPrincipal } from "./operator-admission.js";
import { captureChannelOperatorRunAuthority } from "./operator-run-authority.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import * as completion from "./session-restart-resume-custody.js";
import { acceptRestartResumeReceipt } from "./session-restart-resume-failure.js";
import { resumeMarkedSessions } from "./session-restart-resume.js";
import { pendingYieldWake } from "./session-restart-resume.lifecycle.test-support.js";
import * as authority from "./session-sharing-authorization-async.js";

it("reports execution and delivery when an accepted restart input later fails", async ({
  signal,
}) => {
  const settled = createDeferredCore<Awaited<SessionEventReceipt["settled"]>>();
  const released = createDeferredCore();
  const warn = vi.fn();
  await withinTest(
    acceptRestartResumeReceipt(
      {
        id: "restart-input",
        accepted: Promise.resolve({ ok: true }),
        settled: settled.promise,
        cancel: () => false,
      },
      "agent:main:restart",
      { release: released.resolve },
      { warn },
    ),
    signal,
  );
  expect(warn).not.toHaveBeenCalled();
  const facts = {
    errorReason: "rate_limit",
    executionStarted: true,
    conversationResultCommitted: true,
    deliveryAttempted: true,
    deliveryAmbiguous: true,
    delivered: false,
  } as const;
  settled.resolve({
    status: "failed",
    ...facts,
    error: "Reply failed",
    summary: "Private turn text",
  });
  await withinTest(released.promise, signal);
  expect(warn.mock.calls).toStrictEqual([
    ["Restart resume input failed for agent:main:restart: Reply failed", facts],
  ]);
});

it(
  "admits independent sessions during a stalled admission and retries only pending markers after restart",
  { timeout: 20_000 },
  ({ signal }) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      let cfg = {
        agents: { entries: { main: {} }, defaults: { maxConcurrent: 1 } },
        commands: { ownerAllowFrom: ["telegram:111", "telegram:222"] },
      };
      setRuntimeConfigSnapshot(cfg);
      const capture = (senderId: string) => {
        const owner = decideChannelOwnerPrincipal(cfg, {
          channelId: "telegram",
          accountId: "default",
          senderId,
        });
        if (!owner) {
          throw new Error("Recovery fixture requires an owner");
        }
        return captureQueuedOperatorRecoverySource(
          captureChannelOperatorRunAuthority({ ...owner, getRuntimeConfig: () => cfg }),
        );
      };
      const source = capture("111");
      const revokedSource = capture("222");
      const targets = Array.from({ length: 8 }, (_, index) => ({
        agentId: "main",
        sessionKey: `agent:main:resume-${index}`,
        sessionId: `resume-${index}`,
      }));
      const revoked = targets.at(-1);
      for (const target of targets) {
        const entry = { sessionId: target.sessionId, updatedAt: 1 };
        replaceSessionEntrySync(target, entry);
        replaceSessionEntrySync(target, {
          ...entry,
          resumeAfterRestart: {
            sourceRunId: target.sessionId,
            operatorSource: target === revoked ? revokedSource : source,
          },
        });
        expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeDefined();
      }
      const stopped = new AbortController();
      const firstWaveEnqueued = createDeferredCore();
      const initialWave = createDeferredCore();
      const held = createDeferredCore<Awaited<SessionEventReceipt["accepted"]>>();
      const drainFirstWave = createDeferredCore<Awaited<SessionEventReceipt["accepted"]>>();
      const firstWave = new Set(targets.slice(0, 4).map(({ sessionKey }) => sessionKey));
      const accepted: string[] = [];
      let firstWaveCount = 0;
      const firstTarget = expectDefined(targets[0], "first restart fixture session");
      const first = firstTarget.sessionKey;
      const prepared = authority.prepareSessionSystemTurnAuthority;
      let running = 0;
      let maximum = 0;
      let boot = 1;
      let initialWaveReleased = false;
      using authorityObserver = vi
        .spyOn(authority, "prepareSessionSystemTurnAuthority")
        .mockImplementation(async (params) => {
          running++;
          maximum = Math.max(maximum, running);
          try {
            if (boot === 1) {
              if (running === 4 && !initialWaveReleased) {
                initialWaveReleased = true;
                cfg = { ...cfg, commands: { ownerAllowFrom: ["telegram:111"] } };
                setRuntimeConfigSnapshot(cfg);
                initialWave.resolve();
              }
              await racePromiseWithAbortSignal(initialWave.promise, stopped.signal);
            }
            return await prepared(params);
          } finally {
            running--;
          }
        });
      const execution = createDeferredCore<Awaited<SessionEventReceipt["settled"]>>();
      using enqueued = vi
        .spyOn(sessionEvents, "enqueueSessionEventForHost")
        .mockImplementation((_, options) => {
          const sessionKey = options.sessionKey;
          let receipt = Promise.resolve<Awaited<SessionEventReceipt["accepted"]>>({ ok: true });
          if (boot === 1 && firstWave.has(sessionKey)) {
            receipt = sessionKey === first ? held.promise : drainFirstWave.promise;
            if (++firstWaveCount === firstWave.size) {
              firstWaveEnqueued.resolve();
            }
          }
          void receipt.then((result) => {
            if (result.ok) {
              accepted.push(sessionKey);
            }
          });
          return {
            accepted: receipt,
            id: "accepted-restart",
            settled: execution.promise,
            cancel: () => false,
          };
        });
      const recover = (abortSignal: AbortSignal) => {
        const owner = createAgentDatabaseStartupObservation(new Map(), abortSignal);
        const context = createContext([], () => cfg);
        context.agentDatabaseStartup = owner;
        context.resolveGatewayContext = () => context;
        const warn = vi.fn();
        const work = resumeMarkedSessions({ context, signal: abortSignal, log: { warn } });
        return { owner, work, warn };
      };
      const { owner, work: firstBoot, warn } = recover(AbortSignal.any([signal, stopped.signal]));
      try {
        await withinTest(firstWaveEnqueued.promise, signal);
        await yieldToEventLoop();
        expect(authorityObserver).toHaveBeenCalledTimes(4);
        drainFirstWave.resolve({ ok: true });
        const independent = targets.slice(1);
        await withinTest(
          Promise.all(
            independent.map(({ agentId, sessionKey }) =>
              expectDefined(
                owner.waitForAgentPreparation(agentId, { sessionKey, forInput: true }),
                sessionKey,
              ),
            ),
          ),
          signal,
        );
        expect(enqueued).toHaveBeenCalledTimes(targets.length - 1);
        expect(accepted).toHaveLength(targets.length - 2);
        for (const target of independent) {
          expect(
            loadExactSessionEntry(target)?.entry.resumeAfterRestart,
            JSON.stringify(warn.mock.calls),
          ).toBeUndefined();
        }
        expect(loadExactSessionEntry(firstTarget)?.entry.resumeAfterRestart).toBeDefined();
        expect(maximum).toBe(4);
        const error = new Error("Second Gateway restart during admission");
        stopped.abort(error);
        held.resolve({ ok: false, error: error.message, cause: error });
        await expect(firstBoot).rejects.toBe(error);
        expect(loadExactSessionEntry(firstTarget)?.entry.resumeAfterRestart).toBeDefined();
        boot = 2;
        await recover(signal).work;
        expect(accepted.toSorted()).toEqual(
          targets.filter((target) => target !== revoked).map((target) => target.sessionKey),
        );
      } finally {
        stopped.abort();
        drainFirstWave.resolve({ ok: false, error: "Test finished" });
        held.resolve({ ok: false, error: "Test finished" });
        execution.resolve({ status: "completed", executionStarted: true, delivered: false });
        await firstBoot.catch(() => {});
      }
    }),
);

it("uses one slot for shared child custody while independent recovery proceeds", ({ signal }) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const key = (name: string) => `agent:main:${name}`;
    const names = ["a-requester-a", "a-requester-b", "b-child-a", "b-child-b", "independent"];
    for (const name of names) {
      const target = { agentId: "main", sessionKey: key(name) };
      const entry = { sessionId: name, updatedAt: 1 };
      replaceSessionEntrySync(target, entry);
      replaceSessionEntrySync(target, { ...entry, resumeAfterRestart: { sourceRunId: name } });
    }
    const children = ["a", "b"].map((suffix) => {
      const childRun = `b-child-${suffix}`;
      const requesterRun = `a-requester-${suffix}`;
      return createSubagentRunRecord({
        runId: childRun,
        requesterAgentId: "main",
        requesterSessionKey: key(requesterRun),
        childSessionKey: key(childRun),
        pauseReason: "sessions_yield",
        requesterSettleWake: pendingYieldWake(requesterRun, childRun),
      });
    });
    for (const child of children) {
      subagentRuns.set(child.runId, child);
    }
    const held = createDeferredCore();
    const prepared = new Set<string>();
    const independent = createDeferredCore();
    const childrenWaiting = createDeferredCore();
    const childKeys = new Set(children.map(({ childSessionKey }) => childSessionKey));
    let childChecks = 0;
    using _ = vi
      .spyOn(completion, "prepareRestartCompletionCustody")
      .mockImplementation(async ({ signal: admissionSignal }, { entries }) => {
        const sessionKey = expectDefined(entries[0], "custody fixture session").sessionKey;
        expect(prepared.has(sessionKey)).toBe(false);
        prepared.add(sessionKey);
        if (childKeys.has(sessionKey)) {
          if (++childChecks === childKeys.size) {
            childrenWaiting.resolve();
          }
          await racePromiseWithAbortSignal(held.promise, admissionSignal);
        } else if (sessionKey === key("independent")) {
          independent.resolve();
        }
        return {
          assertCurrent: () => admissionSignal.throwIfAborted(),
          ownsInput: () => false,
          resume: () => Promise.resolve(),
        };
      });
    const context = createContext([], () => cfg);
    const boot = resumeMarkedSessions({ context, signal, log: { warn: vi.fn() } });
    try {
      await withinTest(Promise.all([childrenWaiting.promise, independent.promise]), signal);
      expect(childChecks).toBe(2);
    } finally {
      held.resolve();
      try {
        await boot;
      } finally {
        for (const child of children) {
          subagentRuns.delete(child.runId);
        }
      }
    }
    expect(prepared.size).toBe(names.length);
  }));
