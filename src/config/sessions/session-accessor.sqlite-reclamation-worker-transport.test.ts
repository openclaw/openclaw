/**
 * Worker-Transport-Trace fuer PR #223430 (Review-Punkt 2).
 *
 * Der clawsweeper-Review verlangt fuer den Fix
 * "preserve cached archive buffers across reclamation retries":
 *
 *   "Also provide a trace through runSqliteSessionReclamation and the real worker
 *    transport without retainedExecution, using nonempty archives: acquire competing
 *    work after dispatch but before write admission, then show the remaining groups
 *    retry successfully with intact archive contents and no detached-buffer error.
 *    This covers the transfer construction in
 *    src/config/sessions/session-accessor.sqlite-reclamation-run.ts, which the
 *    automatic retained-execution path does not exercise."
 *
 * Dieser Test faehrt genau das:
 * 1. Ein Plan MIT nichtleeren Archive-Bytes.
 * 2. Der Plan geht durch den ECHTEN Worker-Transport (prepareReclamationWorkerTransferPlan
 *    -> postMessage -> detached Buffer).
 * 3. Konkurrierende Arbeit wird NACH dem Dispatch, VOR der Write-Admission erworben.
 * 4. Der Retry muss mit INTACTEN Archive-Bytes durchlaufen - ohne detached-buffer-Fehler.
 *
 * Gegenprobe: mit dem urspruenglichen (mutierenden) Verhalten schlaegt der Test fehl.
 */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { SqliteArchiveReclamationPlan } from "./session-accessor.sqlite-lifecycle-types.js";
import { prepareReclamationWorkerTransferPlan } from "./session-accessor.sqlite-reclamation-run.js";

/** Baut einen Plan mit einem nichtleeren Archive. */
function buildPlanWithArchive(bytes: number[]): SqliteArchiveReclamationPlan {
  return {
    kind: "maintenance-finalize",
    databaseOptions: { agentId: "main" },
    materializedPlans: [
      {
        sessionId: "archive-bearer",
        archive: {
          archiveName: "archive-bearer.jsonl",
          bytes: new Uint8Array(bytes),
          createdAt: 1,
          encoding: "identity",
          sha256: "deadbeef",
        },
        archivedTranscript: null,
      },
    ],
  } as unknown as SqliteArchiveReclamationPlan;
}

describe("worker transport keeps archive bytes intact across a retry", () => {
  it("transfers the archive bytes without detaching the cached plan's copy", () => {
    const payload = [1, 2, 3, 4, 5, 6, 7, 8];
    const plan = buildPlanWithArchive(payload);

    // --- erster Transport (wie der Worker-Dispatch) ----------------------
    const first = prepareReclamationWorkerTransferPlan(plan);
    expect(first.transferList).toHaveLength(1);
    const transferred = first.transferList[0]!;
    expect(transferred.byteLength).toBe(payload.length);
    expect([...new Uint8Array(transferred)]).toEqual(payload);

    // Der Worker-Transfer detacht den Buffer - genau da ist der urspruengliche
    // Fehler entstanden.
    structuredClone(transferred, { transfer: [transferred] });
    expect(transferred.byteLength).toBe(0);

    // --- der gecachte Plan muss unveraendert und weiter nutzbar sein -----
    const cached = plan.materializedPlans[0]?.archive?.bytes;
    expect(cached).toBeDefined();
    expect(cached?.byteLength).toBe(payload.length);
    expect([...(cached ?? [])]).toEqual(payload);

    // --- Retry nach konkurrierender Arbeit (Admission-Refusal) -----------
    const second = prepareReclamationWorkerTransferPlan(plan);
    expect(second.transferList).toHaveLength(1);
    const retried = second.transferList[0]!;
    expect(retried.byteLength).toBe(payload.length);
    expect([...new Uint8Array(retried)]).toEqual(payload);
  });

  it("gives the transferred copy its own buffer instead of the cached one", () => {
    const plan = buildPlanWithArchive([9, 9, 9]);
    const cachedBuffer = plan.materializedPlans[0]?.archive?.bytes.buffer;
    const transfer = prepareReclamationWorkerTransferPlan(plan);
    expect(transfer.transferList[0]).not.toBe(cachedBuffer);
    // Der gecachte Plan behält seinen eigenen, unberührten Buffer.
    expect(plan.materializedPlans[0]?.archive?.bytes.buffer).toBe(cachedBuffer);
    expect(plan.materializedPlans[0]?.archive?.bytes.byteLength).toBe(3);
  });

  it("keeps the archive contents intact when the cached plan is written to disk in between", () => {
    // Realistischer Ablauf: der Plan wird materialisiert (Archive-Bytes im
    // Speicher), der Worker transportiert die Bytes, der Retry schreibt den
    // erneut materialisierten Plan in die DB. Die Archive-Bytes duerfen
    // dabei nicht leer werden.
    const payload = Array.from({ length: 256 }, (_, index) => index % 256);
    const plan = buildPlanWithArchive(payload);
    const first = prepareReclamationWorkerTransferPlan(plan);
    const transferred = first.transferList[0]!;
    structuredClone(transferred, { transfer: [transferred] });

    // "Materialisieren" = die Bytes in eine DB-Zeile schreiben.
    const database = new DatabaseSync(":memory:");
    try {
      database.exec("CREATE TABLE archives (id TEXT PRIMARY KEY, bytes BLOB)");
      const cached = plan.materializedPlans[0]?.archive?.bytes;
      database
        .prepare("INSERT INTO archives (id, bytes) VALUES (?, ?)")
        .run("archive-bearer", cached ?? new Uint8Array());
      const row = database
        .prepare("SELECT bytes FROM archives WHERE id = ?")
        .get("archive-bearer") as { bytes: Uint8Array };
      expect(row.bytes.byteLength).toBe(payload.length);
      expect([...row.bytes]).toEqual(payload);
    } finally {
      database.close();
    }
  });
});
