import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../../test/helpers/promise.js";
import { useSqliteWorkerFault } from "../../../../test/helpers/sqlite-worker-fault.js";
import { captureRuntimeConfigAsyncReader } from "../../../config/io.runtime.js";
import * as sessionAccessor from "../../../config/sessions/session-accessor.js";
import {
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../../config/sessions/session-accessor.js";
import * as sessionEntryReadRuntime from "../../../config/sessions/session-entry-read-runtime.js";
import { createGatewayRequestContext } from "../../../gateway/server-request-context.js";
import { makeContextParams } from "../../../gateway/server-request-context.test-support.js";
import { bindGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import { mutateRequesterSettleWakeBatch } from "../registry/subagent-registry-requester-wake-mutation.js";
import { settleSubagentCompletionInHistory } from "./subagent-completion-admission.store.js";
import {
  armRequesterWake,
  records,
  requesterWakeDriver,
  seedSubagentCompletionOwner,
  updateCompletionOwner,
  withSubagentCompletionWorkerState,
} from "./subagent-completion-admission.test-helpers.js";

// mock-isolation: The test driver owns registry lifecycle and must not install the global registry.
vi.mock("../registry/subagent-registry.js", () => ({ resumeSubagentRun: vi.fn() }));

const transcriptFault = useSqliteWorkerFault(
  ["subagent-completion", "subagent-completion-notice"].map((customType, index) => ({
    name: `reject_child_status_${index}`,
    match: /^insert into transcript_events\b/iu,
    sql: `CREATE TEMP TRIGGER reject_child_status_${index} BEFORE INSERT ON main.transcript_events
      WHEN json_extract(NEW.event_json, '$.customType') = '${customType}'
      BEGIN SELECT RAISE(ABORT, 'transient child status write failure'); END`,
  })),
);

it.each(["subagent-completion", "subagent-completion-notice"] as const)(
  "retries a failed SQLite %s write without redelivering or losing the result",
  async (failedType) => {
    await withSubagentCompletionWorkerState(async (database) => {
      const input = armRequesterWake(records());
      const scope = {
        agentId: "main",
        sessionKey: input.subagent.requesterSessionKey,
        sessionId: "notice-retry-requester",
        storePath: path.join(process.env.OPENCLAW_STATE_DIR!, "sessions.json"),
      };
      await replaceSessionEntry(scope, {
        sessionId: scope.sessionId,
        lifecycleRevision: "original",
        updatedAt: Date.now(),
      });
      Object.assign(input.subagent, {
        requesterStorePath: scope.storePath,
        cleanup: "delete",
        retireAfterSettle: true,
      });
      seedSubagentCompletionOwner({ subagent: input.subagent, databaseOptions: { database } });
      using driver = requesterWakeDriver([input]);
      const transport = vi.fn();
      driver.wake.mockImplementation(async (params) => {
        transport();
        await params.completeBatch([params.settledEntry], 1, {
          delivered: false,
          path: "none",
          error: "requester failed",
        });
        return true;
      });
      const rows = async (customType: string) =>
        (await loadTranscriptEvents(scope)).filter(
          (event) =>
            isRecord(event) && event.type === "custom_message" && event.customType === customType,
        );
      try {
        transcriptFault.enable(failedType === "subagent-completion" ? 0 : 1);
        await driver.run();
        expect(transport).toHaveBeenCalledOnce();
        expect(subagentRuns.get(input.subagent.runId)?.requesterSettleWake).toBeDefined();
        expect(await rows("subagent-completion")).toHaveLength(
          failedType === "subagent-completion" ? 0 : 1,
        );
        expect(await rows("subagent-completion-notice")).toHaveLength(0);
        transcriptFault.disable();
        await driver.sweep();
        await driver.sweep();
        expect(transport).toHaveBeenCalledOnce();
        const status = await rows("subagent-completion");
        expect(status).toHaveLength(1);
        expect(status[0]).toMatchObject({
          display: false,
          content: expect.stringContaining("canonical result"),
        });
        expect(await rows("subagent-completion-notice")).toHaveLength(1);
        expect(subagentRuns.get(input.subagent.runId)?.requesterSettleWake).toBeUndefined();
      } finally {
        transcriptFault.disable();
      }
    });
  },
);

it.each(["hidden status", "visible notice"] as const)(
  "rejects a stopped pause before writing its %s",
  async (cut) => {
    await withSubagentCompletionWorkerState(async (database) => {
      const input = armRequesterWake(records());
      const scope = {
        agentId: "main",
        sessionKey: input.subagent.requesterSessionKey,
        sessionId: "paused-requester",
        storePath: path.join(process.env.OPENCLAW_STATE_DIR!, "sessions.json"),
      };
      await replaceSessionEntry(scope, {
        sessionId: scope.sessionId,
        lifecycleRevision: "original",
        updatedAt: Date.now(),
      });
      input.subagent.requesterStorePath = scope.storePath;
      input.subagent.pauseReason = "sessions_yield";
      input.subagent.execution.outcome = undefined;
      input.subagent.completion = { required: true };
      input.subagent.delivery = { status: "pending", generation: 1 };
      input.subagent.requesterSettleWake!.pauseNotice = { acknowledgment: "Need input." };
      seedSubagentCompletionOwner({ subagent: input.subagent, databaseOptions: { database } });
      using driver = requesterWakeDriver([input]);
      const entered = createDeferred();
      const release = createDeferred();
      const append = sessionAccessor.appendSessionTranscriptReport;
      let writeCount = 0;
      using _ = vi
        .spyOn(sessionAccessor, "appendSessionTranscriptReport")
        .mockImplementation(async (...args) => {
          writeCount += 1;
          if (writeCount === (cut === "hidden status" ? 1 : 2)) {
            entered.resolve();
            await release.promise;
          }
          return append(...args);
        });
      const pending = mutateRequesterSettleWakeBatch(
        driver.controller,
        [input.subagent],
        1,
        {
          kind: "settle",
          outcome: { delivered: false, path: "none", error: "requester failed" },
        },
        captureOpenClawStateWorkerContext(),
        {},
      );
      try {
        await awaitGateBeforeSettlement(entered.promise, pending, "No pause append was attempted");
        const killIntent = { requestedAt: Date.now(), reason: "stop" };
        await updateCompletionOwner(input.subagent.runId, (current) => ({
          ...current,
          killIntent,
        }));
        expect(subagentRuns.get(input.subagent.runId)).toMatchObject({
          killIntent,
          requesterSettleWake: { rearmGeneration: 1 },
          delivery: { generation: 1 },
        });
        release.resolve();
        await expect(pending).rejects.toThrow(
          "Subagent requester wake cohort changed before mutation",
        );
        const events = (await loadTranscriptEvents(scope)).filter(
          (event) => isRecord(event) && event.type === "custom_message",
        );
        if (cut === "hidden status") {
          expect(events).toEqual([]);
        } else {
          expect(events).toHaveLength(1);
          expect(events[0]).toMatchObject({
            customType: "subagent-completion",
            display: false,
            content: expect.stringContaining("waiting for instructions"),
          });
        }
        expect(subagentRuns.get(input.subagent.runId)?.killIntent).toEqual(killIntent);
      } finally {
        release.resolve();
        await Promise.allSettled([pending]);
      }
    });
  },
);

it.each([
  "requester reset",
  "run replaced",
  "run retired",
  "gateway revoked",
  "gateway revoked after status",
] as const)(
  "does not write a stale child result when %s happens before the append",
  async (change) => {
    await withSubagentCompletionWorkerState(async (database) => {
      const input = armRequesterWake(records());
      const scope = {
        agentId: "main",
        sessionKey: input.subagent.requesterSessionKey,
        sessionId: "original-requester",
        storePath: path.join(process.env.OPENCLAW_STATE_DIR!, "sessions.json"),
      };
      await replaceSessionEntry(scope, {
        sessionId: scope.sessionId,
        lifecycleRevision: "original",
        updatedAt: Date.now(),
      });
      input.subagent.requesterStorePath = scope.storePath;
      input.subagent.retireAfterSettle = true;
      let ownerActive = true;
      const gateway = createGatewayRequestContext(makeContextParams());
      bindGatewayContextResolver(input.subagent, () => (ownerActive ? gateway : undefined));
      seedSubagentCompletionOwner({ subagent: input.subagent, databaseOptions: { database } });
      using driver = requesterWakeDriver([input]);
      const entered = createDeferred();
      const release = createDeferred();
      const append = sessionAccessor.appendSessionTranscriptReport;
      let writeCount = 0;
      using _ = vi
        .spyOn(sessionAccessor, "appendSessionTranscriptReport")
        .mockImplementation(async (...args) => {
          writeCount += 1;
          if (writeCount === (change === "gateway revoked after status" ? 2 : 1)) {
            entered.resolve();
            await release.promise;
          }
          return append(...args);
        });
      const pending = mutateRequesterSettleWakeBatch(
        driver.controller,
        [input.subagent],
        1,
        {
          kind: "settle",
          outcome: { delivered: false, path: "none", error: "requester failed" },
        },
        captureOpenClawStateWorkerContext(),
        {},
      );
      try {
        await awaitGateBeforeSettlement(
          entered.promise,
          pending,
          "No transcript append was attempted",
        );
        if (change === "requester reset") {
          await replaceSessionEntry(scope, {
            sessionId: "replacement-requester",
            lifecycleRevision: "replacement",
            updatedAt: Date.now(),
          });
        } else if (change === "run replaced") {
          subagentRuns.set(input.subagent.runId, {
            ...input.subagent,
            generation: (input.subagent.generation ?? 0) + 1,
          });
        } else if (change === "run retired") {
          subagentRuns.delete(input.subagent.runId);
        } else {
          ownerActive = false;
        }
        release.resolve();
        const result = await Promise.allSettled([pending]);
        expect(result[0]).not.toEqual({ status: "fulfilled", value: true });
        const original = await loadTranscriptEvents(scope);
        const custom = original.filter(
          (event) => isRecord(event) && event.type === "custom_message",
        );
        if (change === "gateway revoked after status") {
          expect(custom).toHaveLength(1);
          expect(custom[0]).toMatchObject({ customType: "subagent-completion", display: false });
        } else {
          expect(custom).toEqual([]);
        }
        if (change === "requester reset") {
          const replacement = await loadTranscriptEvents({
            ...scope,
            sessionId: "replacement-requester",
          });
          expect(
            replacement.filter((event) => isRecord(event) && event.type === "custom_message"),
          ).toEqual([]);
        }
      } finally {
        release.resolve();
        await Promise.allSettled([pending]);
      }
    });
  },
);

it.each(["run replaced", "run retired", "gateway revoked"] as const)(
  "keeps a legacy suspended result when %s precedes its history append",
  async (change) => {
    await withSubagentCompletionWorkerState(async (database) => {
      const input = records();
      const scope = {
        agentId: "main",
        sessionKey: input.subagent.requesterSessionKey,
        sessionId: "legacy-requester",
        storePath: path.join(process.env.OPENCLAW_STATE_DIR!, "sessions.json"),
      };
      await replaceSessionEntry(scope, {
        sessionId: scope.sessionId,
        lifecycleRevision: "original",
        updatedAt: Date.now(),
      });
      input.subagent.requesterStorePath = scope.storePath;
      input.subagent.delivery = { status: "suspended", suspendedAt: 1, suspendedReason: "expiry" };
      let ownerActive = true;
      const gateway = createGatewayRequestContext(makeContextParams());
      bindGatewayContextResolver(input.subagent, () => (ownerActive ? gateway : undefined));
      seedSubagentCompletionOwner({ subagent: input.subagent, databaseOptions: { database } });
      const entered = createDeferred();
      const release = createDeferred();
      const append = sessionAccessor.appendSessionTranscriptReport;
      using _ = vi
        .spyOn(sessionAccessor, "appendSessionTranscriptReport")
        .mockImplementationOnce(async (...args) => {
          entered.resolve();
          await release.promise;
          return append(...args);
        });
      const pending = settleSubagentCompletionInHistory({ subagent: input.subagent });
      try {
        await awaitGateBeforeSettlement(
          entered.promise,
          pending,
          "No legacy status append was attempted",
        );
        if (change === "run replaced") {
          subagentRuns.set(input.subagent.runId, {
            ...input.subagent,
            generation: (input.subagent.generation ?? 0) + 1,
          });
        } else if (change === "run retired") {
          subagentRuns.delete(input.subagent.runId);
        } else {
          ownerActive = false;
        }
        release.resolve();
        const result = await Promise.allSettled([pending]);
        expect(result[0]).not.toEqual({ status: "fulfilled", value: true });
        const events = await loadTranscriptEvents(scope);
        expect(
          events.filter((event) => isRecord(event) && event.type === "custom_message"),
        ).toEqual([]);
      } finally {
        release.resolve();
        await Promise.allSettled([pending]);
      }
    });
  },
);

it.each(["unchanged", "requester reset", "run replaced", "gateway revoked"] as const)(
  "settles a legacy suspended result without an explicit requester store: %s",
  async (change) => {
    await withSubagentCompletionWorkerState(async (database) => {
      await captureRuntimeConfigAsyncReader()();
      const input = records();
      const scope = {
        agentId: "main",
        sessionKey: input.subagent.requesterSessionKey,
        sessionId: "legacy-default-requester",
      };
      await replaceSessionEntry(scope, {
        sessionId: scope.sessionId,
        lifecycleRevision: "original",
        updatedAt: Date.now(),
      });
      delete input.subagent.requesterStorePath;
      input.subagent.delivery = { status: "suspended", suspendedAt: 1, suspendedReason: "expiry" };
      let ownerActive = true;
      const gateway = createGatewayRequestContext(makeContextParams());
      bindGatewayContextResolver(input.subagent, () => (ownerActive ? gateway : undefined));
      seedSubagentCompletionOwner({ subagent: input.subagent, databaseOptions: { database } });
      const entered = createDeferred();
      const release = createDeferred();
      using read = vi.spyOn(sessionEntryReadRuntime, "readSessionEntryReadOnlyInWorker");
      const append = sessionAccessor.appendSessionTranscriptReport;
      using statusAppend = vi
        .spyOn(sessionAccessor, "appendSessionTranscriptReport")
        .mockImplementationOnce(async (...args) => {
          entered.resolve();
          await release.promise;
          return append(...args);
        });
      const pending = settleSubagentCompletionInHistory({ subagent: input.subagent });
      try {
        await awaitGateBeforeSettlement(
          entered.promise,
          pending,
          "No legacy status append was attempted",
        );
        const selected = read.mock.calls.find(
          ([request]) => request.sessionKey === scope.sessionKey,
        )?.[0];
        expect(selected?.storePath).toBeTruthy();
        expect(statusAppend.mock.calls[0]?.[0]).toMatchObject({
          agentId: selected?.agentId,
          sessionKey: selected?.sessionKey,
          storePath: selected?.storePath,
          sessionId: scope.sessionId,
          expectedLifecycleRevision: "original",
        });
        if (change === "requester reset") {
          await replaceSessionEntry(scope, {
            sessionId: "legacy-replacement-requester",
            lifecycleRevision: "replacement",
            updatedAt: Date.now(),
          });
        } else if (change === "run replaced") {
          subagentRuns.set(input.subagent.runId, {
            ...input.subagent,
            generation: (input.subagent.generation ?? 0) + 1,
          });
        } else if (change === "gateway revoked") {
          ownerActive = false;
        }
        release.resolve();
        const result = await Promise.allSettled([pending]);
        if (change === "unchanged") {
          expect(result[0]).toEqual({ status: "fulfilled", value: true });
          const events = (await loadTranscriptEvents(scope)).filter(
            (event) => isRecord(event) && event.type === "custom_message",
          );
          expect(events).toHaveLength(2);
          expect(events[0]).toMatchObject({
            customType: "subagent-completion",
            display: false,
            content: expect.stringContaining("canonical result"),
          });
          expect(events[1]).toMatchObject({
            customType: "subagent-completion-notice",
            display: true,
          });
          expect(subagentRuns.get(input.subagent.runId)?.delivery?.status).toBe("delivered");
          await settleSubagentCompletionInHistory({
            subagent: subagentRuns.get(input.subagent.runId)!,
          });
          expect(
            (await loadTranscriptEvents(scope)).filter(
              (event) => isRecord(event) && event.type === "custom_message",
            ),
          ).toHaveLength(2);
        } else {
          expect(result[0]).not.toEqual({ status: "fulfilled", value: true });
          expect(
            (await loadTranscriptEvents(scope)).filter(
              (event) => isRecord(event) && event.type === "custom_message",
            ),
          ).toEqual([]);
          if (change === "requester reset") {
            expect(
              (
                await loadTranscriptEvents({ ...scope, sessionId: "legacy-replacement-requester" })
              ).filter((event) => isRecord(event) && event.type === "custom_message"),
            ).toEqual([]);
          }
          expect(subagentRuns.get(input.subagent.runId)?.delivery?.status).toBe("suspended");
        }
      } finally {
        release.resolve();
        await Promise.allSettled([pending]);
      }
    });
  },
);
