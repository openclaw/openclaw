import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { observeHostDataSql } from "../../../../test/helpers/sqlite-statement-execution-counter.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../config/runtime-snapshot.js";
import * as sessionAccessor from "../../../config/sessions/session-accessor.js";
import {
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../../config/sessions/session-accessor.js";
import { SqliteWorkerError } from "../../../infra/sqlite-worker-contract.js";
import * as operationAdmission from "../../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../../../infra/sqlite-worker-owner-probe.test-support.js";
import {
  createSqliteWorkerTransferOwner,
  SQLITE_WORKER_TRANSFER_FRAME_BYTES,
} from "../../../infra/sqlite-worker-transfer.js";
import { runOpenClawStateWriteTransaction } from "../../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import * as stateWorker from "../../../state/openclaw-state-worker-store.js";
import {
  loadPendingFinalDeliveryPayload,
  resolveSubagentDeliveryStatus,
} from "../registry/subagent-delivery-state.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import { restoreSubagentRunsFromDisk } from "../registry/subagent-registry-persistence.js";
import { subscribeSubagentRunChanges } from "../registry/subagent-registry-publication.js";
import {
  mutateRequesterSettleWakeBatch,
  type RequesterWakeMutationReceipt,
} from "../registry/subagent-registry-requester-wake-mutation.js";
import { loadSubagentRegistryFromSqlite as loadRegistry } from "../registry/subagent-registry-state.fixture.test-support.js";
import type { SubagentRunRecord } from "../registry/subagent-registry.types.js";
import { getSubagentRunRuntimeKey } from "../registry/subagent-run-generation.js";
import { useCompletionDatabase } from "./completion-database.test-support.js";
import { registerRequesterWakeOwnershipTests } from "./subagent-completion-admission.requester-wake-ownership.test-support.js";
import {
  settleSubagentCompletionInHistory,
  mutateRequesterCompletionBatch,
} from "./subagent-completion-admission.store.js";
import {
  currentCompletionRun as currentRun,
  readCompletionSystemEvents as systemEvents,
  advanceRequesterWakeTime as advanceWake,
  armRequesterWake,
  reopenCompletionFixtureOwners as reopenOwners,
  failedRecords,
  records,
  requesterWakeDriver,
  observeRequesterOutcomePublication,
  seedSubagentCompletionDelivery,
  seedSubagentCompletionOwner,
  settleRequesterCompletionBatch,
  updateCompletionOwner,
} from "./subagent-completion-admission.test-helpers.js";
import { mutateSubagentCompletionInDatabase } from "./subagent-completion-mutation.kernel.js";
import type { RequesterWakeCommittedWrite } from "./subagent-completion-mutation.types.js";

vi.mock("../registry/subagent-registry.js", () => ({ resumeSubagentRun: vi.fn() }));

describe("persisted subagent requester wakes", () => {
  const db = useCompletionDatabase("openclaw-subagent-wake-");

  const persistOwner = (input: ReturnType<typeof records>) =>
    seedSubagentCompletionOwner({
      subagent: input.subagent,
      databaseOptions: { database: db.value },
    });

  const stored = (input: ReturnType<typeof records>) => loadRegistry().get(input.subagent.runId);
  const settleOne = (
    input: ReturnType<typeof records>,
    outcome: NonNullable<Parameters<typeof settleRequesterCompletionBatch>[0]["outcome"]>,
  ) =>
    settleRequesterCompletionBatch({
      entries: [input.subagent],
      outcome,
    });
  const expectNoRejection = (driver: ReturnType<typeof requesterWakeDriver>) =>
    expect(driver.warn).not.toHaveBeenCalledWith(
      "failed to persist requester settle wake rejection",
      expect.any(Object),
    );
  function wakeBatch(...names: string[]) {
    const inputs = names.map((name) => {
      const input = records();
      input.subagent.runId = `completion-${name}`;
      if (name !== "run") {
        input.subagent.childSessionKey = `agent:main:subagent:${name}`;
      }
      return input;
    });
    const ids = inputs.map(({ subagent }) => subagent.runId);
    return inputs.map((input) => armRequesterWake(input, ids));
  }

  registerRequesterWakeOwnershipTests({ database: () => db.value, persistOwner });

  it("releases a child source receipt captured only by archive cleanup", async () => {
    setRuntimeConfigSnapshot({});
    onTestFinished(clearRuntimeConfigSnapshot);
    const input = records();
    input.subagent.cleanup = "delete";
    input.subagent.cleanupCompletedAt = Date.now() - 1_000;
    input.subagent.archiveAtMs = Date.now() - 1;
    input.subagent.expectsCompletionMessage = false;
    input.subagent.completion = { required: false };
    input.subagent.delivery = { status: "delivered", deliveredAt: Date.now() - 1_000 };
    await replaceSessionEntry(
      { agentId: "main", sessionKey: input.subagent.childSessionKey },
      { ...input.subagent.childSessionIdentity!, updatedAt: Date.now() },
    );
    persistOwner(input);
    using driver = requesterWakeDriver([input]);
    const key = getSubagentRunRuntimeKey(subagentRuns.get(input.subagent.runId)!);
    const capture = driver.controller.captureChildCleanupSource;
    using captured = vi
      .spyOn(driver.controller, "captureChildCleanupSource")
      .mockImplementation((...args) => {
        const selected = capture(...args);
        expect(driver.controller.childSessionCleanupSources.has(key)).toBe(true);
        return selected;
      });
    await driver.sweep();
    expect(captured).toHaveBeenCalledOnce();
    expect(subagentRuns.has(input.subagent.runId)).toBe(false);
    expect(driver.controller.childSessionCleanupSources.has(key)).toBe(false);
  });

  it("keeps delete-cleanup results until the requester history entry commits", async () => {
    const batch = wakeBatch("optional", "delivered", "required");
    const optional = expectDefined(batch[0], "optional child");
    const delivered = expectDefined(batch[1], "delivered child");
    const input = expectDefined(batch[2], "required child");
    optional.subagent.expectsCompletionMessage = false;
    optional.subagent.delivery = { status: "not_required" };
    optional.subagent.retireAfterSettle = true;
    delivered.subagent.delivery = { status: "delivered" };
    input.subagent.retireAfterSettle = true;
    input.subagent.cleanup = "delete";
    input.subagent.execution.outcome = { status: "error", error: "Gateway stopped" };
    for (const member of batch) {
      member.subagent.requesterStorePath = path.join(
        process.env.OPENCLAW_STATE_DIR!,
        "sessions.json",
      );
    }
    const scope = {
      agentId: "main",
      sessionKey: input.subagent.requesterSessionKey,
      storePath: input.subagent.requesterStorePath,
      sessionId: "restart-requester",
    };
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: Date.now() });
    persistOwner(input);
    persistOwner(optional);
    persistOwner(delivered);
    const append = vi
      .spyOn(sessionAccessor, "appendSessionTranscriptReport")
      .mockRejectedValueOnce(new Error("synthetic notice write failure"));
    onTestFinished(() => append.mockRestore());
    const outcome = {
      delivered: false,
      path: "direct",
    } as const;
    const settle = () =>
      settleRequesterCompletionBatch({
        entries: batch.map(({ subagent }) => subagent),
        outcome,
      });
    await expect(settle()).rejects.toThrow("synthetic notice write failure");
    expect(stored(input)?.requesterSettleWake).toBeDefined();
    append.mockRestore();
    await settle();
    expect(stored(input)).toBeUndefined();
    const notices = (await loadTranscriptEvents(scope)).filter(
      (event) =>
        isRecord(event) &&
        event.type === "custom_message" &&
        event.customType === "subagent-completion",
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      display: false,
      content: expect.stringContaining(input.subagent.childSessionKey),
    });
    expect(notices[0]).not.toHaveProperty("excludeFromContext");
    expect(notices[0]).toMatchObject({ content: expect.stringContaining("Gateway restart") });
  });

  function oversizedRequesterBatch(kind: "settle" | "complete") {
    const inputs = wakeBatch("first", "second", "retired");
    const entries = inputs.map(({ subagent }) => subagent);
    for (const input of inputs) {
      const { subagent } = input;
      subagent.taskRunId = subagent.runId;
      subagent.delivery = { status: "pending", generation: 1 };
      if (subagent.runId === "completion-retired") {
        subagent.retireAfterSettle = true;
      } else {
        subagent.task = subagent.runId + "x".repeat(16 * 1024 * 1024);
      }
      persistOwner(input);
    }
    const driver = requesterWakeDriver(inputs);
    const receipt: RequesterWakeMutationReceipt = {};
    const context = captureOpenClawStateWorkerContext();
    const published = vi.fn();
    const settle = () =>
      mutateRequesterSettleWakeBatch(
        driver.controller,
        entries,
        1,
        kind === "settle" ? { kind, outcome: { delivered: true, path: "direct" } } : { kind },
        context,
        receipt,
        published,
      );
    return { entries, receipt, published, settle, [Symbol.dispose]: driver[Symbol.dispose] };
  }

  it.each(["settle", "complete"] as const)(
    "settles and reconciles requester siblings larger than one worker receipt (%s)",
    async (kind) => {
      using batch = oversizedRequesterBatch(kind);
      const { entries, receipt, settle, published } = batch;
      const grants: string[] = [];
      let sequence = 0;
      using _ = probe.admission(operationAdmission, (request, grant, admit) => {
        const { facts, stage } = request;
        if (isRecord(facts) && facts.kind === "requester-completion") {
          const envelope = facts.transfer;
          if (!isRecord(envelope) || !Array.isArray(envelope.frames)) {
            throw new Error("Missing requester frame");
          }
          const frame: unknown = envelope.frames[0];
          if (!isRecord(frame) || envelope.frames.length !== 1) {
            throw new Error("Expected one requester frame per admission");
          }
          expect(frame.sequence).toBe(sequence++);
          if (frame.done) {
            expect(stage).toBe("commit");
            expect(sequence).toBeGreaterThan(2);
            sequence = 0;
          } else {
            expect(stage).toBe("transaction");
            if (!ArrayBuffer.isView(frame.bytes)) {
              throw new Error("Missing requester frame payload");
            }
            expect(frame.bytes.byteLength).toBeLessThanOrEqual(SQLITE_WORKER_TRANSFER_FRAME_BYTES);
          }
          expect(published).toHaveBeenCalledTimes(grants.length);
          if (stage === "commit") {
            grants.push(String(facts.writeId));
          }
        }
        admit(request, grant);
      });
      const emptyReplies: boolean[] = [];
      let lostReply = false;
      const commands = probe.command(stateWorker, async (command, options, scope) => {
        const reply = await scope.execute(command, options);
        if (command.type === "sessionDelivery.mutateSubagentCompletion") {
          emptyReplies.push(reply === undefined);
          if (kind === "settle" && !lostReply) {
            lostReply = true;
            throw new SqliteWorkerError("Lost requester reply after commit", "outcome-unknown");
          }
        }
        return reply;
      });
      onTestFinished(() => commands.mockRestore());
      expect(await settle()).toBe(true);
      expect(lostReply).toBe(kind === "settle");
      expect(published).toHaveBeenCalledOnce();
      const committed = expectDefined(receipt.committed, "committed requester batch");
      expect(committed.result.retiredRunIds).toEqual(["completion-retired"]);
      const first = expectDefined(
        committed.result.records.find(({ subagent }) => subagent.runId === "completion-first"),
        "first sibling receipt",
      );
      seedSubagentCompletionDelivery({
        subagent: { ...first.subagent, label: "newer stored label" },
        databaseOptions: { database: db.value },
      });
      const version = db.value.db.prepare("PRAGMA data_version");
      const before = version.get();
      expect(await settle()).toBe(true);
      expect(version.get()).toEqual(before);
      expect(new Set(grants).size).toBe(2);
      expect(grants).toHaveLength(2);
      expect(emptyReplies).toEqual([true, true]);
      expect(published).toHaveBeenCalledTimes(2);
      expect(subagentRuns.get("completion-first")?.label).toBe("newer stored label");
      db.value = await reopenOwners();
      expect(subagentRuns.has("completion-retired")).toBe(false);
      for (const entry of entries.slice(0, 2)) {
        const restored = expectDefined(subagentRuns.get(entry.runId), "retained sibling");
        expect(restored.delivery?.status).toBe(kind === "settle" ? "delivered" : "pending");
        expect(restored.requesterSettleWake).toBeUndefined();
        expect(restored.task === entry.task).toBe(true);
      }
    },
  );

  it.each(["mid-transfer", "before grant", "owner lost"] as const)(
    "rolls back every requester sibling when interrupted %s",
    async (cut) => {
      using batch = oversizedRequesterBatch("settle");
      let interrupted = false;
      let frames = 0;
      using _ = probe.admission(operationAdmission, (request, grant, admit) => {
        const { facts, stage } = request;
        if (isRecord(facts) && facts.kind === "requester-completion") {
          if (cut === "mid-transfer" && stage === "transaction" && ++frames === 2) {
            interrupted = true;
            throw new Error("Interrupted requester transfer");
          }
          if (cut !== "mid-transfer" && stage === "commit") {
            interrupted = true;
            if (cut === "before grant") {
              return admit(request, () => false);
            }
            subagentRuns.delete("completion-second");
          }
        }
        admit(request, grant);
      });
      await expect(batch.settle()).rejects.toMatchObject({ outcome: "not-committed" });
      expect(interrupted).toBe(true);
      expect(batch.receipt.committed).toBeUndefined();
      expect(batch.published).not.toHaveBeenCalled();
      db.value = await reopenOwners();
      for (const entry of batch.entries) {
        const restored = expectDefined(subagentRuns.get(entry.runId), "rolled back sibling");
        expect(restored.requesterSettleWake?.rearmGeneration).toBe(1);
        expect(restored.delivery?.status).toBe("pending");
      }
    },
  );

  it.each([
    ["partial transfer", "not-committed"],
    ["missing sibling", "not-committed"],
    ["duplicate retirement", "not-committed"],
    ["missing marker", "unknown"],
    ["wrong transfer", "committed"],
    ["stale write", "committed"],
  ] as const)("never publishes a requester candidate with a %s", async (cut, outcome) => {
    const input = armRequesterWake(records());
    input.subagent.retireAfterSettle = true;
    persistOwner(input);
    const kind = "requester-completion";
    const runId = input.subagent.runId;
    const retiredRunIds = cut === "missing sibling" ? [] : [runId];
    if (cut === "duplicate retirement") {
      retiredRunIds.push(runId);
    }
    let granted = false;
    let markerReplaced = false;
    const owner = createSqliteWorkerTransferOwner();
    using requests = probe.admission(operationAdmission, (request, grant, admit) => {
      if (request.stage !== "commit" || typeof request.facts !== "string") {
        return admit(request, grant);
      }
      const writeId = request.facts;
      const value = { writeId, applied: true, records: [], retiredRunIds };
      const handle = owner.start([{ kind, value }].values(), { kinds: [kind] });
      const frame = () => ({
        kind,
        writeId,
        transfer: { handle, frames: [owner.next(handle.id)] },
      });
      try {
        admit({ stage: "transaction", facts: frame() }, () => true);
        admit({ stage: "commit", facts: cut === "partial transfer" ? writeId : frame() }, () => {
          granted = grant();
          return granted;
        });
      } finally {
        owner.cancel();
      }
    });
    using _ = probe.command(stateWorker, async (command, options, scope) => {
      const reply = await scope.execute(command, options);
      if (command.type === "sessionDelivery.mutateSubagentCompletion") {
        const result = requests.mock.results.at(-1);
        if (result?.type !== "return") {
          throw new Error("Missing requester admission");
        }
        const native = result.value.committed?.facts;
        if (!isRecord(native) || typeof native.writeId !== "string") {
          throw new Error("Missing native inline receipt");
        }
        const facts = {
          kind,
          writeId: cut === "stale write" ? "previous-write" : native.writeId,
          transferId: cut === "wrong transfer" ? 2 : 1,
        };
        Object.defineProperty(result.value, "committed", {
          value: cut === "missing marker" ? undefined : { facts },
        });
        markerReplaced = true;
      }
      return reply;
    });
    const published = vi.fn();
    const committed = vi.fn();
    await expect(
      settleRequesterCompletionBatch({
        entries: [input.subagent],
        onPublished: published,
        onCommitted: committed,
      }),
    ).rejects.toMatchObject({ outcome });
    expect(granted).toBe(outcome !== "not-committed");
    expect(markerReplaced).toBe(granted);
    expect(published).not.toHaveBeenCalled();
    expect(committed).not.toHaveBeenCalled();
    expect(subagentRuns.get(runId)).toBe(input.subagent);
    expect(loadRegistry().has(runId)).toBe(!granted);
    if (granted) {
      await restoreSubagentRunsFromDisk({ runs: subagentRuns });
      expect(subagentRuns.has(runId)).toBe(false);
    }
  });

  it("reconciles an acknowledged retirement without even a no-op data write", async () => {
    const input = armRequesterWake(records());
    input.subagent.expectsCompletionMessage = false;
    input.subagent.delivery = { status: "not_required" };
    input.subagent.retireAfterSettle = true;
    persistOwner(input);
    let committed: RequesterWakeCommittedWrite | undefined;
    await expect(
      mutateRequesterCompletionBatch({
        entries: [input.subagent],
        operation: { kind: "complete" },
        context: captureOpenClawStateWorkerContext(),
        assertCurrent() {
          if (subagentRuns.get(input.subagent.runId) !== input.subagent) {
            throw new Error("Retirement lost its exact registered owner");
          }
        },
        onCommitted: (receipt) => {
          committed = receipt;
        },
        onPublished: () => {},
      }),
    ).resolves.toEqual({ applied: true, publication: "published" });
    if (!committed) {
      throw new Error("Retirement did not return its native receipt");
    }
    const receipt = committed;
    expect(loadRegistry().has(input.subagent.runId)).toBe(false);
    runOpenClawStateWriteTransaction(
      () => {
        const sql = observeHostDataSql();
        try {
          const result = mutateSubagentCompletionInDatabase(db.value, {
            kind: "requesterWake",
            entries: receipt.entries,
            operation: { kind: "complete" },
            committed: receipt,
          });
          expect(result).toMatchObject({ applied: true, retiredRunIds: [input.subagent.runId] });
          const isSelectedRead = (query: string) =>
            /^\s*select\b/i.test(query) && query.includes("subagent_runs");
          const selectedPreparations = sql.calls[0]!.mock.calls.filter(
            ([query]) => typeof query === "string" && isSelectedRead(query),
          ).length;
          expect(sql.queries.filter(isSelectedRead).length).toBeGreaterThan(selectedPreparations);
          expect(
            sql.queries.filter((query) => /^\s*(?:insert|update|delete)\b/i.test(query)),
          ).toEqual([]);
        } finally {
          sql.restore();
        }
      },
      { database: db.value, path: db.value.path },
    );
    expect(loadRegistry().has(input.subagent.runId)).toBe(false);
  });

  it.each([true, false])(
    "keeps active cleanup after requester settlement (delivered=%s)",
    async (delivered) => {
      const input = armRequesterWake(records());
      input.subagent.cleanupCompletedAt = undefined;
      persistOwner(input);
      const driver = requesterWakeDriver([input]);
      const generation = driver.controller.bumpCleanupGeneration(input.subagent);

      await settleOne(input, {
        delivered,
        path: "direct",
        error: delivered ? undefined : "requester unavailable",
      });

      expect(driver.controller.isCleanupAttemptCurrent(input.subagent, generation)).toBe(true);
      expect(currentRun(input).requesterSettleWake).toBeUndefined();
      expect(stored(input)?.cleanupHandled).toBe(false);
    },
  );

  it.each(["delivered", "rejected", "overlapping"] as const)(
    "retains restored completion custody after child lifecycle turnover (%s)",
    async (outcome) => {
      const inputs = wakeBatch("run", "sibling");
      for (const input of inputs) {
        input.subagent.execution.lifecycleGeneration = "original-lifecycle";
        input.subagent.delivery = { status: "pending" };
        input.subagent.requesterSettleWake!.requesterYieldBatch = true;
        persistOwner(input);
      }
      db.value = await reopenOwners();
      for (const input of inputs) {
        input.subagent = subagentRuns.get(input.subagent.runId)!;
      }
      using driver = requesterWakeDriver(inputs);
      driver.wake.mockImplementationOnce(async (params) => {
        for (const input of inputs) {
          await updateCompletionOwner(input.subagent.runId, (current) => ({
            ...current,
            execution: { ...current.execution, lifecycleGeneration: "cleaned-lifecycle" },
            requesterSettleWake: {
              ...current.requesterSettleWake!,
              ...(outcome === "overlapping" && { batchRunIds: [current.runId] }),
            },
          }));
        }
        if (outcome === "delivered") {
          await params.completeBatch(
            inputs.map(({ subagent }) => subagent),
            1,
            {
              delivered: true,
              path: "direct",
            },
          );
          return true;
        }
        await params.transitionBatch(
          inputs.map(({ subagent }) => subagent),
          { ...params.settledEntry.requesterSettleWake!, status: "dispatching", attemptCount: 1 },
          () => {},
        );
        return false;
      });
      await driver.run();
      expectNoRejection(driver);
      if (outcome !== "delivered") {
        for (const input of inputs) {
          expect(currentRun(input).delivery?.status).toBe("pending");
          expect(currentRun(input).requesterSettleWake).toBeDefined();
        }
      }
      driver.wake.mockImplementation(async (params) => {
        const batch = params.settledEntry.requesterSettleWake!.batchRunIds!.map((runId) =>
          subagentRuns.get(runId)!,
        );
        await params.completeBatch(batch, 1, { delivered: true, path: "direct" });
        return true;
      });
      await driver.sweep();
      db.value = await reopenOwners();
      for (const input of inputs) {
        expect(currentRun(input).requesterSettleWake).toBeUndefined();
        expect(currentRun(input).delivery?.status).toBe("delivered");
        expect(currentRun(input).execution.lifecycleGeneration).toBe("cleaned-lifecycle");
      }
    },
  );

  it("settles a rejected dispatch transition after rollback without another wake", async () => {
    const input = armRequesterWake(records());
    persistOwner(input);
    using driver = requesterWakeDriver([input]);
    db.value.db.exec(
      "CREATE TRIGGER reject_dispatch BEFORE UPDATE ON subagent_runs WHEN json_extract(NEW.payload_json, '$.requesterSettleWake.status') = 'dispatching' BEGIN SELECT RAISE(ABORT, 'dispatch write failed'); END",
    );
    driver.wake.mockImplementation(async (params) => {
      await params.transitionBatch(
        [input.subagent],
        { status: "dispatching", attemptCount: 1, rearmGeneration: 1 },
        () => {},
      );
      throw new Error("transport must not start");
    });
    await driver.run();
    expect(currentRun(input).requesterSettleWake).toBeUndefined();
    expect(currentRun(input).delivery).toMatchObject({
      status: "delivered",
      disposition: "delivered",
    });
    db.value.db.exec("DROP TRIGGER reject_dispatch");
    db.value = await reopenOwners();
    expect(subagentRuns.get(input.subagent.runId)?.requesterSettleWake).toBeUndefined();
    expect(driver.wake).toHaveBeenCalledOnce();
  });

  it.each(["dispatch", "complete"])(
    "preserves newer same-generation progress before %s admission",
    async (operation) => {
      vi.useFakeTimers({ toNotFake: ["hrtime", "performance"] });
      const input = armRequesterWake(records());
      persistOwner(input);
      const driver = requesterWakeDriver([input]);
      const advancedWake = {
        ...input.subagent.requesterSettleWake!,
        status: "dispatching" as const,
        attemptCount: 2,
        nextAttemptAt: Date.now() + 30_000,
      };
      const published = vi.fn();
      driver.wake.mockImplementation(async (params) => {
        await updateCompletionOwner(input.subagent.runId, (current) => ({
          ...current,
          requesterSettleWake: advancedWake,
        }));
        if (operation === "complete") {
          await params.completeBatch([params.settledEntry], 1);
        } else {
          await params.transitionBatch(
            [params.settledEntry],
            { ...input.subagent.requesterSettleWake!, status: "dispatching", attemptCount: 1 },
            published,
          );
        }
        return false;
      });
      try {
        await driver.run();
        expect(published).not.toHaveBeenCalled();
        expect(currentRun(input).requesterSettleWake).toEqual(advancedWake);
        expect(stored(input)?.requesterSettleWake).toEqual(advancedWake);
        expect(driver.wake).toHaveBeenCalledOnce();
      } finally {
        driver.controller.clearRuntimeState();
        vi.useRealTimers();
      }
    },
  );

  it.each(["second run write", "retirement"] as const)(
    "commits the entire requester batch or nothing when %s refuses settlement",
    async (cut) => {
      const inputs = wakeBatch("run", "second");
      for (const input of inputs) {
        if (cut === "retirement") {
          input.subagent.retireAfterSettle = true;
        }
        persistOwner(input);
      }
      const liveBefore = inputs.map(({ subagent }) => structuredClone(subagent));
      db.value.db.exec(
        cut === "second run write"
          ? "CREATE TRIGGER reject_batch AFTER UPDATE ON subagent_runs WHEN NEW.run_id = 'completion-second' BEGIN SELECT RAISE(ABORT, 'cut:second'); END"
          : "CREATE TRIGGER reject_batch AFTER DELETE ON subagent_runs WHEN OLD.run_id = 'completion-second' BEGIN SELECT RAISE(ABORT, 'cut:retirement'); END",
      );
      const snapshot = () =>
        ["subagent_runs", "delivery_queue_entries"].map((table) =>
          db.value.db.prepare("SELECT * FROM " + table + " ORDER BY rowid").all(),
        );
      const before = snapshot();
      const driver = requesterWakeDriver(inputs);
      let settle:
        | Parameters<typeof driver.controller.options.maybeWakeRequesterAfterAllChildrenSettled>[0]
        | undefined;
      driver.wake.mockImplementation(async (params) => {
        settle = params;
        return false;
      });
      const observed = vi.fn(() =>
        inputs.map(({ subagent }) =>
          structuredClone(subagentRuns.get(subagent.runId)?.requesterSettleWake),
        ),
      );
      const unsubscribe = subscribeSubagentRunChanges("persistence", observed);
      try {
        await driver.run();
        await expect(
          settle!.completeBatch(
            inputs.map(({ subagent }) => subagent),
            1,
            {
              delivered: false,
              path: "none",
              error: "requester unavailable",
            },
          ),
        ).rejects.toThrow();
        expect(inputs.map(({ subagent }) => subagent)).toEqual(liveBefore);
        expect(snapshot()).toEqual(before);
        expect(observed).not.toHaveBeenCalled();
        db.value.db.exec("DROP TRIGGER reject_batch");
        db.value = await reopenOwners();
        expect(snapshot()).toEqual(before);
        for (const input of inputs) {
          input.subagent = subagentRuns.get(input.subagent.runId)!;
        }
        using retry = requesterWakeDriver(inputs);
        await retry.run();
        expect(observed).toHaveBeenCalledOnce();
        expect(observed.mock.results[0]?.value).toEqual([undefined, undefined]);
        expect(systemEvents(db.value)).toEqual([]);
        db.value = await reopenOwners();
        for (const input of inputs) {
          expect(subagentRuns.get(input.subagent.runId)?.requesterSettleWake).toBeUndefined();
          expect(subagentRuns.has(input.subagent.runId)).toBe(cut !== "retirement");
        }
      } finally {
        unsubscribe();
        driver.controller.clearRuntimeState();
      }
    },
  );

  it.each([false, true])(
    "records the settled completion outcome before retention or retirement (retire=%s)",
    async (retire) => {
      const input = armRequesterWake(records());
      input.subagent.retireAfterSettle = retire ? true : undefined;
      const receipt = input.subagent.delivery!;
      receipt.payload = loadPendingFinalDeliveryPayload(input.subagent);
      receipt.attemptCount = 2;
      const before = structuredClone(receipt);
      persistOwner(input);
      using driver = requesterWakeDriver([input]);
      driver.wake.mockImplementation(async (params) => {
        await params.completeBatch([input.subagent], 1, { delivered: true, path: "direct" });
        return true;
      });
      await driver.run();
      expect(receipt).toEqual(before);
      db.value = await reopenOwners();
      if (retire) {
        expect(subagentRuns.has(input.subagent.runId)).toBe(false);
        const removed = db.value.db
          .prepare(
            "SELECT payload_json FROM session_state_events WHERE kind = 'child_delivery_removed' AND run_id = ?",
          )
          .all(input.subagent.runId);
        expect(removed).toHaveLength(1);
        expect(JSON.parse(String(removed[0]!.payload_json))).toMatchObject({
          outcome: "delivered",
          reason: "requester_settled",
          deliveredAt: expect.any(Number),
        });
      } else {
        const restored = subagentRuns.get(input.subagent.runId)!;
        expect(restored.delivery).toMatchObject({ status: "delivered" });
        expect(restored.delivery?.payload).toBeUndefined();
        expect(restored.delivery?.attemptCount).toBeUndefined();
        expect(restored.requesterSettleWake).toBeUndefined();
      }
    },
  );

  it.each([
    { change: "rearmed", delivered: true, cut: "rejected" },
    { change: "retired", delivered: true, cut: "rejected" },
    { change: "replaced", delivered: true, cut: "rejected" },
    { change: "blocked", delivered: true, cut: "rejected" },
    { change: "blocked retirement", delivered: true, cut: "rejected" },
    { change: "blocked newer wave", delivered: true, cut: "rejected" },
    { change: "rearmed", delivered: false, cut: "rejected" },
    { change: "retired", delivered: false, cut: "rejected" },
    { change: "rearmed", delivered: true, cut: "committed" },
    { change: "retired", delivered: true, cut: "committed" },
  ] as const)(
    "retains the known outcome for unchanged siblings when one member is $change (delivered=$delivered, cut=$cut)",
    async ({ change, delivered, cut }) => {
      vi.useFakeTimers();
      const originalStateDir = process.env.OPENCLAW_STATE_DIR!;
      const inputs = wakeBatch("run", "second", "third");
      const [first, second, third] = [inputs[0]!, inputs[1]!, inputs[2]!];
      for (const input of inputs) {
        if (input === second && change === "blocked retirement") {
          input.subagent.retireAfterSettle = true;
        }
        input.subagent.requesterSettleWake!.status = "dispatching";
        input.subagent.requesterSettleWake!.attemptCount = 1;
        persistOwner(input);
      }
      const driver = requesterWakeDriver(inputs);
      const finalized = vi.fn();
      const transport = vi.fn();
      const newerWakes: SubagentRunRecord[] = [];
      const publication = await observeRequesterOutcomePublication(cut, originalStateDir);
      driver.wake.mockImplementation(async (params) => {
        if (params.settledEntry.requesterSettleWake?.rearmGeneration === 2) {
          newerWakes.push(params.settledEntry);
          return false;
        }
        transport();
        await params.completeBatch(
          inputs.map(({ subagent }) => subagent),
          1,
          {
            delivered,
            path: "direct",
            requesterVisibleFinalDelivered: delivered ? true : undefined,
            error: delivered ? undefined : "requester unavailable",
          },
          finalized,
        );
        return true;
      });
      await updateCompletionOwner(first.subagent.runId, (current) => ({
        ...current,
        execution: { ...current.execution, lifecycleGeneration: "cleaned-lifecycle" },
      }));
      if (cut === "rejected") {
        db.value.db.exec(
          "CREATE TRIGGER reject_outcome AFTER UPDATE ON subagent_runs BEGIN SELECT RAISE(ABORT, 'cut:outcome'); END",
        );
      }
      try {
        await driver.run();
        expect(driver.wake).toHaveBeenCalledOnce();
        expect(finalized).not.toHaveBeenCalled();
        if (cut === "committed") {
          expect(publication.retainedBeforePublication).toBe(true);
          process.env.OPENCLAW_STATE_DIR = originalStateDir;
          expect(stored(first)?.delivery?.status).toBe("delivered");
          expect(currentRun(first).requesterSettleWake).toBeDefined();
          await restoreSubagentRunsFromDisk({ runs: subagentRuns });
        } else {
          db.value.db.exec("DROP TRIGGER reject_outcome");
        }
        const blocked = change.startsWith("blocked");
        if (blocked) {
          expect(
            await settleSubagentCompletionInHistory({
              subagent: second.subagent,
            }),
          ).toBe(true);
          expect(currentRun(second).requesterSettleWake?.rearmGeneration).toBe(1);
        }
        const successor = structuredClone(currentRun(second));
        if (change === "retired") {
          await updateCompletionOwner(second.subagent.runId, () => null);
        } else if (!blocked || change === "blocked newer wave") {
          if (change === "replaced") {
            successor.generation = (successor.generation ?? 0) + 1;
          }
          successor.requesterSettleWake = {
            status: "pending",
            attemptCount: 0,
            rearmGeneration: 2,
            batchRunIds: [successor.runId],
            nextAttemptAt: Date.now() + 600_000,
          };
          await updateCompletionOwner(successor.runId, (current) => ({
            ...current,
            generation: successor.generation,
            requesterSettleWake: successor.requesterSettleWake,
          }));
        }
        const newerWake = structuredClone(successor.requesterSettleWake);
        if (cut === "committed") {
          db.value.db.exec(
            "CREATE TRIGGER reject_outcome AFTER UPDATE ON subagent_runs BEGIN SELECT RAISE(ABORT, 'committed outcome must not replay'); END",
          );
        }
        await advanceWake(30_000, () =>
          driver.controller.resumeRequesterSettleWake(first.subagent.runId, first.subagent),
        );
        expect(transport).toHaveBeenCalledOnce();
        expect(newerWakes).toEqual(
          ["rearmed", "replaced", "blocked newer wave"].includes(change)
            ? [
                expect.objectContaining({
                  runId: second.subagent.runId,
                  requesterSettleWake: expect.objectContaining({ rearmGeneration: 2 }),
                }),
              ]
            : [],
        );
        for (const input of [first, third]) {
          expect(currentRun(input).requesterSettleWake).toBeUndefined();
          expect(currentRun(input).delivery?.status).toBe("delivered");
        }
        expect(finalized).toHaveBeenCalledOnce();
        if (change !== "retired" && change !== "blocked retirement") {
          expect(currentRun({ subagent: successor }).requesterSettleWake).toEqual(
            change === "blocked" ? undefined : newerWake,
          );
          expect(currentRun({ subagent: successor }).delivery?.status).toBe(
            blocked ? "delivered" : cut === "committed" ? "delivered" : "in_progress",
          );
        } else {
          expect(subagentRuns.has(second.subagent.runId)).toBe(false);
        }
        if (cut === "committed") {
          await advanceWake(0, () =>
            driver.controller.resumeRequesterSettleWake(first.subagent.runId, first.subagent),
          );
          expect(transport).toHaveBeenCalledOnce();
          expect(finalized).toHaveBeenCalledOnce();
          expect(publication.reconciledBatches).toEqual([
            [first.subagent.runId, third.subagent.runId],
          ]);
          expectNoRejection(driver);
          db.value.db.exec("DROP TRIGGER reject_outcome");
        }
        db.value = await reopenOwners();
        for (const input of [first, third]) {
          expect(subagentRuns.get(input.subagent.runId)?.requesterSettleWake).toBeUndefined();
        }
        expect(subagentRuns.get(second.subagent.runId)?.requesterSettleWake).toEqual(
          ["retired", "blocked", "blocked retirement"].includes(change) ? undefined : newerWake,
        );
        expect(systemEvents(db.value)).toEqual([]);
      } finally {
        process.env.OPENCLAW_STATE_DIR = originalStateDir;
        publication.restore();
        db.value.db.exec("DROP TRIGGER IF EXISTS reject_outcome");
        driver.controller.clearRuntimeState();
        vi.useRealTimers();
      }
    },
  );

  it.each(["failed", "timed_out", "yielded"] as const)(
    "settles an uncaptured %s wake without changing the child result",
    async (status) => {
      const input =
        status === "yielded"
          ? armRequesterWake(records())
          : failedRecords(status, { status: status === "timed_out" ? "timeout" : "error" });
      input.subagent.completion = { required: true };
      if (status === "yielded") {
        Object.assign(input.subagent, {
          pauseReason: "sessions_yield",
          delivery: { status: "pending" },
          cleanupHandled: false,
          cleanupCompletedAt: undefined,
        });
        input.subagent.execution.outcome = undefined;
        input.subagent.retireAfterSettle = true;
      }
      persistOwner(input);
      const before = structuredClone(input.subagent);
      using driver = requesterWakeDriver([input]);
      if (status === "yielded") {
        driver.wake.mockImplementation(async (params) => {
          await params.completeBatch([params.settledEntry], 1, { delivered: true, path: "direct" });
          return true;
        });
      }
      await driver.run();
      expectNoRejection(driver);
      db.value = await reopenOwners();
      const restored = subagentRuns.get(input.subagent.runId)!;
      expect(restored.requesterSettleWake).toBeUndefined();
      if (status === "yielded") {
        expect(restored).toEqual({ ...before, requesterSettleWake: undefined });
      } else {
        expect([restored.execution, restored.completion]).toEqual([
          before.execution,
          before.completion,
        ]);
      }
      expect(systemEvents(db.value)).toEqual([]);
      expect(driver.wake).toHaveBeenCalledOnce();
    },
  );

  it("settles a delivered pause notice across reopen", async () => {
    const paused = records();
    const sibling = records();
    sibling.subagent.runId = "running-sibling";
    sibling.subagent.childSessionKey = "agent:main:subagent:sibling";
    sibling.subagent.execution = { status: "running", startedAt: Date.now() };
    const batchRunIds = [paused.subagent.runId, sibling.subagent.runId];
    for (const input of [paused, sibling]) {
      armRequesterWake(input, batchRunIds);
    }
    paused.subagent.pauseReason = "sessions_yield";
    paused.subagent.execution.outcome = undefined;
    paused.subagent.completion = { required: true };
    paused.subagent.delivery = { status: "pending" };
    paused.subagent.cleanupHandled = false;
    paused.subagent.cleanupCompletedAt = undefined;
    const completionWake = structuredClone(paused.subagent.requesterSettleWake);
    paused.subagent.requesterSettleWake!.pauseNotice = { acknowledgment: "Need a continuation." };
    for (const input of [paused, sibling]) {
      persistOwner(input);
    }
    const siblingBefore = structuredClone(sibling.subagent);

    await settleOne(paused, {
      delivered: true,
      path: "direct",
    });
    db.value = await reopenOwners();
    const restored = subagentRuns.get(paused.subagent.runId)!;
    expect(restored.requesterSettleWake).toEqual(completionWake);
    expect(restored.pauseReason).toBe("sessions_yield");
    expect(restored.execution.outcome).toBeUndefined();
    expect(restored.delivery).toEqual({ status: "pending" });
    expect(subagentRuns.get(sibling.subagent.runId)).toEqual(siblingBefore);
    expect(systemEvents(db.value)).toEqual([]);
  });

  it.each(["unchanged", "run generation"])(
    "reconciles a retired cancellation wake only with its current owner: %s",
    async (change) => {
      const input = failedRecords("cancelled", { status: "error", error: "stopped" });
      const endedAt = Date.now() - 9 * 24 * 60 * 60_000;
      input.subagent.execution.endedAt = endedAt;
      input.subagent.cleanupCompletedAt = endedAt;
      input.subagent.completion = { required: true };
      input.subagent.delivery = { status: "pending" };
      persistOwner(input);
      db.value = await reopenOwners();
      input.subagent = subagentRuns.get(input.subagent.runId)!;
      const before = structuredClone(input.subagent);
      using driver = requesterWakeDriver([input]);
      driver.wake.mockImplementation(async () => {
        if (change !== "unchanged") {
          await updateCompletionOwner(input.subagent.runId, (current) => ({
            ...current,
            generation: (current.generation ?? 0) + 1,
          }));
        }
        throw new Error("requester unavailable");
      });
      await driver.run();
      expectNoRejection(driver);
      db.value = await reopenOwners();
      const restored = subagentRuns.get(input.subagent.runId)!;
      expect(restored.execution).toEqual(before.execution);
      expect(restored.cleanupCompletedAt).toBe(endedAt);
      if (change === "unchanged") {
        expect(restored.requesterSettleWake).toBeUndefined();
        expect(restored.completion).toEqual(before.completion);
        expect(restored.delivery).toMatchObject({
          status: "delivered",
          disposition: "delivered",
        });
      } else {
        expect(restored.requesterSettleWake).toBeDefined();
        expect(restored.completion).toEqual(before.completion);
        expect(restored.delivery).toEqual(before.delivery);
      }
      expect(db.value.db.prepare("SELECT COUNT(*) AS count FROM task_runs").get()?.count).toBe(0);
      expect(systemEvents(db.value)).toEqual([]);
    },
  );

  it("retains a frozen wake and source-owned not_required disposition across rejected commits", async () => {
    const input = armRequesterWake(records());
    input.subagent.suppressCompletionDelivery = true;
    input.subagent.delivery = {
      status: "not_required",
      generation: 1,
    };
    input.subagent.requesterSettleWake!.requesterYieldBatch = true;
    persistOwner(input);
    const before = structuredClone(input.subagent);
    const settleFrozen = () => settleOne(input, { delivered: true, path: "direct" });
    db.value.db.exec(
      "CREATE TRIGGER reject_closed_wake AFTER UPDATE ON subagent_runs BEGIN SELECT RAISE(ABORT, 'temporary closed-wake write failure'); END",
    );
    try {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        await expect(settleFrozen()).rejects.toThrow("temporary closed-wake write failure");
        expect(input.subagent).toEqual(before);
        expect(stored(input)).toMatchObject({
          delivery: before.delivery,
          requesterSettleWake: before.requesterSettleWake,
          suppressCompletionDelivery: true,
        });
      }
    } finally {
      db.value.db.exec("DROP TRIGGER reject_closed_wake");
    }
    await settleFrozen();
    expect(currentRun(input).delivery).toEqual(before.delivery);
    expect(currentRun(input).completion?.resultText).toBeUndefined();
    expect(stored(input)?.completion).toEqual(before.completion);
    expect(currentRun(input).suppressCompletionDelivery).toBe(true);
    expect(currentRun(input).requesterSettleWake).toBeUndefined();
    expect(systemEvents(db.value)).toEqual([]);
  });
  it.each([
    [true, "delivered"],
    [false, "consumed_privately"],
    // A batch settled from its consumed input after a restart has no delivery evidence.
    [undefined, "delivered"],
  ] as const)(
    "settles a private batch with requesterVisibleFinalDelivered=%s as %s",
    async (requesterVisibleFinalDelivered, label) => {
      const input = armRequesterWake(records());
      input.subagent.completionTarget = "parent";
      persistOwner(input);
      await settleOne(input, {
        delivered: true,
        path: "direct",
        requesterVisibleFinalDelivered,
      });
      expect(resolveSubagentDeliveryStatus(stored(input)!)).toBe(label);
    },
  );
});
