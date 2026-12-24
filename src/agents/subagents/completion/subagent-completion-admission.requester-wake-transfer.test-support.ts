import { expectDefined } from "@openclaw/normalization-core/expect";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, onTestFinished, vi } from "vitest";
import { SqliteWorkerError } from "../../../infra/sqlite-worker-contract.js";
import * as operationAdmission from "../../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../../../infra/sqlite-worker-owner-probe.test-support.js";
import {
  createSqliteWorkerTransferOwner,
  SQLITE_WORKER_TRANSFER_FRAME_BYTES,
} from "../../../infra/sqlite-worker-transfer.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import * as stateWorker from "../../../state/openclaw-state-worker-store.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import { restoreSubagentRunsFromDisk } from "../registry/subagent-registry-persistence.js";
import {
  mutateRequesterSettleWakeBatch,
  type RequesterWakeMutationReceipt,
} from "../registry/subagent-registry-requester-wake-mutation.js";
import { loadSubagentRegistryFromSqlite as loadRegistry } from "../registry/subagent-registry-state.fixture.test-support.js";
import type { useCompletionDatabase } from "./completion-database.test-support.js";
import {
  armRequesterWake,
  reopenCompletionFixtureOwners as reopenOwners,
  records,
  requesterWakeDriver,
  seedSubagentCompletionDelivery,
  settleRequesterCompletionBatch,
} from "./subagent-completion-admission.test-helpers.js";

export function registerRequesterWakeTransferTests({
  db,
  persistOwner,
  wakeBatch,
}: {
  db: ReturnType<typeof useCompletionDatabase>;
  persistOwner: (input: ReturnType<typeof records>) => unknown;
  wakeBatch: (...names: string[]) => ReturnType<typeof armRequesterWake>[];
}) {
  function oversizedRequesterBatch(kind: "settle" | "complete") {
    const inputs = wakeBatch("first", "second", "retired");
    const entries = inputs.map(({ subagent }) => subagent);
    for (const input of inputs) {
      const { subagent } = input;
      subagent.taskRunId = subagent.runId;
      subagent.delivery = { status: "pending", generation: 1 };
      if (subagent.runId === "completion-retired") {
        subagent.requesterSettleWake!.retireAfterSettle = true;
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
    input.subagent.requesterSettleWake!.retireAfterSettle = true;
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
}
