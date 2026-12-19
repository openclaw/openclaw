import { describe, expect, it } from "vitest";
import type { SqliteArchiveReclamationPlan } from "./session-accessor.sqlite-lifecycle-types.js";
import { prepareReclamationWorkerTransferPlan } from "./session-accessor.sqlite-reclamation-run.js";

function buildPlan(): SqliteArchiveReclamationPlan {
  return {
    kind: "maintenance-finalize",
    databaseOptions: { agentId: "main" },
    materializedPlans: [
      {
        sessionId: "busy-session",
        archive: {
          archiveName: "busy.jsonl",
          bytes: new Uint8Array([1, 2, 3, 4, 5]),
          createdAt: 1,
          encoding: "identity",
          sha256: "abc",
        },
        archivedTranscript: null,
      },
    ],
  } as unknown as SqliteArchiveReclamationPlan;
}

describe("prepareReclamationWorkerTransferPlan", () => {
  it("keeps the cached plan usable for a retry after the worker transfer", () => {
    const plan = buildPlan();
    const originalBytes = plan.materializedPlans[0]?.archive?.bytes;

    const first = prepareReclamationWorkerTransferPlan(plan);
    expect(first.transferList).toHaveLength(1);
    const transferred = first.transferList[0]!;
    const transferredLength = transferred.byteLength;
    // Der Worker-Transfer detacht die Buffer - genau das war die Fehlerquelle.
    structuredClone(transferred, { transfer: [transferred] });
    expect(transferred.byteLength).toBe(0);

    // Der GECACHTE Plan muss unveraendert bleiben: seine Bytes sind noch da
    // und haben noch Inhalt.
    const cachedBytes = plan.materializedPlans[0]?.archive?.bytes;
    expect(cachedBytes).toBeDefined();
    expect(cachedBytes?.byteLength).toBe(originalBytes?.byteLength);
    expect([...(cachedBytes ?? [])]).toEqual([...(originalBytes ?? [])]);

    // Der Retry muss wieder dasselbe Ergebnis liefern.
    const second = prepareReclamationWorkerTransferPlan(plan);
    expect(second.transferList).toHaveLength(1);
    expect(second.transferList[0]!.byteLength).toBe(transferredLength);
  });

  it("gives the transferred copy its own buffer instead of the cached one", () => {
    const plan = buildPlan();
    const cachedBuffer = plan.materializedPlans[0]?.archive?.bytes.buffer;
    const first = prepareReclamationWorkerTransferPlan(plan);
    expect(first.transferList[0]).not.toBe(cachedBuffer);
    expect(plan.materializedPlans[0]?.archive?.bytes.buffer).toBe(cachedBuffer);
  });
});
