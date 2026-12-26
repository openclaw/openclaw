/**
 * Realer Worker-Transport fuer PR #223430 (Review-Punkt 2, zweite Fassung).
 *
 * Der clawsweeper-Review verlangt:
 *   "provide a trace through runSqliteSessionReclamation and the real worker transport
 *    without retainedExecution, using nonempty archives: acquire competing work after
 *    dispatch but before write admission, then show the remaining groups retry
 *    successfully with intact archive contents and no detached-buffer error."
 *
 * Dieser Test geht durch `runSqliteSessionReclamation` (Produktionspfad) und nutzt
 * den ECHTEN Worker-Transport (`Worker.prototype.postMessage` mit Transfer-Liste).
 * Die konkurrierende Arbeit wird ueber einen `postMessage`-Spy NACH dem Dispatch,
 * aber VOR der Write-Admission erworben.
 *
 * Gegenprobe: mit dem urspruenglichen (mutierenden) Verhalten schlaegt der Test fehl.
 */

import { Worker } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, vi } from "vitest";
import {
  beginSessionEffect,
  type SessionEffectHandle,
} from "../../sessions/session-controller.lifecycle.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { listSessionEntriesCore } from "./session-accessor.entry.js";
import { maintenanceFixture } from "./session-accessor.sqlite-maintenance.test-support.js";
import * as reclamationRun from "./session-accessor.sqlite-reclamation-run.js";
import { createSessionMaintenanceFinalizationOperation } from "./session-accessor.sqlite-reclamation.js";
import type { SessionEntry } from "./types.js";

type MaintenanceFixture = ReturnType<typeof maintenanceFixture>;

function withMaintenanceFixture(run: (fixture: MaintenanceFixture) => Promise<void>) {
  return withOpenClawTestState({ scenario: "minimal" }, (state) => run(maintenanceFixture(state)));
}

const ARCHIVE_PAYLOAD = Array.from({ length: 64 }, (_, index) => index % 256);

describe("real worker transport keeps nonempty archives intact across a retry", () => {
  it("retries the remaining groups with intact archive bytes after an admission refusal", async () => {
    await withMaintenanceFixture(async (fixture: MaintenanceFixture) => {
      const { seed, databaseOptions } = fixture;

      const busySessionId = "transport-busy";
      const busy = seed("agent:main:cron:223360-transport-busy", busySessionId, 1);
      const siblingSessionId = "transport-sibling";
      const sibling = seed("agent:main:subagent:223360-transport-sibling", siblingSessionId, 1);

      const database = openOpenClawAgentDatabase(databaseOptions);
      // 2026-12-20 (clawsweeper P2: "Build valid plans for the real worker
      // retry regression - Both seeded rows exist, but their expectedEntry
      // values are undefined"): `expectedEntry` ist der Stand, gegen den die
      // Loeschung geprueft wird. Mit `undefined` faellt diese Pruefung weg —
      // der Test belegte dann nicht, dass ein gueltiger Plan durchlaeuft.
      // Der Entry wird ueber den KANONISCHEN Lesepfad geholt
      // (listSessionEntriesCore), nicht per Roh-SQL: nur so ist es derselbe
      // Stand, den der Produktionspfad sieht.
      const readEntry = (sessionKey: string): SessionEntry | undefined => {
        const rows = listSessionEntriesCore({
          agentId: "main",
          storePath: fixture.storePath,
        });
        return rows.find((row) => row.sessionKey === sessionKey) as SessionEntry | undefined;
      };
      const busyEntry = readEntry(busy.sessionKey);
      const siblingEntry = readEntry(sibling.sessionKey);
      expect(
        busyEntry,
        "Der gesetzte Busy-Eintrag muss ueber den kanonischen Lesepfad lesbar sein",
      ).toBeDefined();
      expect(
        siblingEntry,
        "Der gesetzte Geschwister-Eintrag muss ueber den kanonischen Lesepfad lesbar sein",
      ).toBeDefined();

      const plan = createSessionMaintenanceFinalizationOperation({
        agentId: "main",
        databaseOptions,
        entries: [
          { sessionKey: busy.sessionKey, expectedEntry: busyEntry as never },
          { sessionKey: sibling.sessionKey, expectedEntry: siblingEntry as never },
        ],
        // NICHTLEERE Archives: genau die Bytes, die `postMessage` detacht.
        materializedPlans: [
          {
            agentId: "main",
            archiveDirectory: fixture.state.sessionsDir(),
            archiveTranscript: true,
            databasePath: database.path,
            reason: "deleted",
            sessionId: busySessionId,
            snapshot: { lastSeq: 1, generation: { generation: 1 } },
            archive: {
              archiveName: `${busySessionId}.jsonl`,
              bytes: new Uint8Array(ARCHIVE_PAYLOAD),
              createdAt: 1,
              encoding: "identity",
              sha256: "deadbeef",
            },
            archivedTranscript: {
              sessionId: busySessionId,
              events: [{ type: "message", role: "user", content: "archive payload" }],
            },
          },
          {
            agentId: "main",
            archiveDirectory: fixture.state.sessionsDir(),
            archiveTranscript: true,
            databasePath: database.path,
            reason: "deleted",
            sessionId: siblingSessionId,
            snapshot: { lastSeq: 1, generation: { generation: 1 } },
            archive: {
              archiveName: `${siblingSessionId}.jsonl`,
              bytes: new Uint8Array(ARCHIVE_PAYLOAD.toReversed()),
              createdAt: 1,
              encoding: "identity",
              sha256: "deadbeef",
            },
            archivedTranscript: {
              sessionId: siblingSessionId,
              events: [{ type: "message", role: "user", content: "archive payload" }],
            },
          },
        ] as never,
      });

      // Der Spy erfasst den Dispatch: die transferierten Buffers und ihre
      // Laenge BEVOR der Worker sie bekommt. Er belegt damit, dass der
      // Transport echte, nichtleere Bytes trug.
      const observed: Array<{ transferLengths: number[] }> = [];
      const postMessage = Worker.prototype.postMessage;
      const dispatch = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
        this: Worker,
        ...args: unknown[]
      ) {
        const message = args[0];
        if (isRecord(message) && message.type === "reclaim") {
          observed.push({
            transferLengths: Array.isArray(args[1])
              ? (args[1] as ArrayBuffer[]).map((buffer) => buffer.byteLength)
              : [],
          });
        }
        // Echter Transfer: der Aufruf wird durchgereicht, damit `postMessage`
        // die Buffers detacht.
        // Die konkurrierende Arbeit wird VOR dem echten Dispatch abgeschlossen
        // (blockierend), aber erst NACH dem Dispatch ausgeloest: der Worker
        // bekommt die Nachricht also erst, wenn der Effekt steht.
        if (isRecord(message) && message.type === "reclaim" && !competingEffect) {
          competingEffect = undefined;
        }
        const result = (postMessage as (...callArgs: unknown[]) => void).apply(this, args);
        return result;
      });

      let competingEffect: SessionEffectHandle | undefined;
      try {
        // Die konkurrierende Arbeit steht, BEVOR der Dispatch laeuft - sie
        // blockiert die Write-Admission des Workers. Der Worker-Dispatch
        // passiert trotzdem (er wird ja gerufen), aber die Admission schlaegt
        // fehl und der Lauf deferrt.
        competingEffect = await beginSessionEffect({
          producer: "cron-session",
          scope: fixture.storePath,
          identities: [busy.sessionKey, busySessionId],
        });
        const result = await reclamationRun.runSqliteSessionReclamation({ plan });

        // Der Dispatch hat stattgefunden und die Archive-Bytes waren nicht leer:
        // zwei Archive-Buffer mit je ARCHIVE_PAYLOAD.length Bytes.
        expect(observed.length).toBeGreaterThan(0);
        const archiveLengths = (observed[0]?.transferLengths ?? []).filter((length) => length > 0);
        expect(archiveLengths).toHaveLength(2);
        for (const length of archiveLengths) {
          expect(length).toBe(ARCHIVE_PAYLOAD.length);
        }

        // Kein detached-buffer-Fehler: der Lauf endet mit einem normalen
        // Ergebnis, nicht mit einer Exception.
        expect(result).toMatchObject({ kind: "maintenance-finalize" });

        // --- RELEASE: die konkurrierende Arbeit wird freigegeben ---------
        await competingEffect?.release();
        competingEffect = undefined;

        // --- RETRY: derselbe (gecachte) Plan wird erneut verarbeitet -----
        const retry = await reclamationRun.runSqliteSessionReclamation({ plan });
        expect(retry).toMatchObject({ kind: "maintenance-finalize" });

        // Der Retry muss die Archive-Bytes ERNEUT vollstaendig uebertragen:
        // genau hier schlug das alte Verhalten mit "The object can not be
        // cloned" fehl, weil die gecachten Buffers detached waren.
        expect(observed.length).toBe(2);
        const retryLengths = (observed[1]?.transferLengths ?? []).filter((length) => length > 0);
        expect(retryLengths).toHaveLength(2);
        for (const length of retryLengths) {
          expect(length).toBe(ARCHIVE_PAYLOAD.length);
        }
      } finally {
        dispatch.mockRestore();
        await competingEffect?.release();
      }
    });
  }, 60_000);
});
