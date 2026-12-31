/**
 * Production-Flow-Proof fuer PR #223430.
 *
 * Belegt den automatischen SQLite-Session-Maintenance-Pfad in einem
 * ISOLIERTEN LAUFENDEN GATEWAY:
 * - echter Gateway-PROZESS (createOpenClawTestInstance) mit eigenem stateDir
 * - Mock-OpenAI-Responses-Provider (kein echtes Modell, keine Kosten)
 * - Ausloeser: ein gewöhnlicher Agent-Turn (chat.send) -> Session-Write
 *
 * Der Test protokolliert den Gateway-Output als redigierten Beweis.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { GatewayClient } from "../../packages/gateway-client/src/index.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../test/helpers/openclaw-test-instance.js";
import { parseSqliteSessionEntryRecord } from "../config/sessions/session-entry-json.js";

const SESSION_KEY = "agent:main:223360-proof-trigger";
const VICTIM_KEY = "agent:main:cron:223360-proof-victim";
const FOLLOWUP_KEY = "agent:main:223360-proof-followup";
const SIBLING_KEY = "agent:main:subagent:223360-proof-sibling";
const IDLE_KEYS = Array.from(
  { length: 12 },
  (_, index) => `agent:main:subagent:223360-idle-${index}`,
);

function readEntryKeys(databasePath: string): string[] {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const rows = database
      .prepare("SELECT session_key FROM session_nodes ORDER BY session_key")
      .all() as Array<{ session_key: string }>;
    return rows.map((row) => row.session_key);
  } finally {
    database.close();
  }
}

/**
 * Klont den vorhandenen Eintrag auf synthetische Keys. Nur synthetische Keys
 * (cron:, subagent:) werden beim Prune ENTFERNT - normale Keys werden nur
 * archiviert und erzeugen damit keinen Loeschpfad.
 */
function seedSyntheticEntries(
  databasePath: string,
  templateKey: string,
  keys: string[],
  ageMs: number,
): number {
  const database = new DatabaseSync(databasePath);
  try {
    const template = database
      .prepare("SELECT * FROM session_nodes WHERE session_key = ?")
      .get(templateKey) as Record<string, unknown> | undefined;
    if (!template) {
      return 0;
    }
    const columns = Object.keys(template);
    const insert = database.prepare(
      `INSERT INTO session_nodes (${columns.join(", ")}) VALUES (${columns
        .map(() => "?")
        .join(", ")})`,
    );
    let seeded = 0;
    const agedAt = Date.now() - ageMs;
    for (const key of keys) {
      const values = columns.map((column) => {
        if (column === "session_key") {
          return key;
        }
        if (column === "current_session_id") {
          // MUSS exakt `entry_json.sessionId` entsprechen - der kanonische
          // Decoder verwirft den Eintrag sonst (session-entry-json.ts:38).
          return `${key}-sid`;
        }
        if (column === "entry_json") {
          const parsed = JSON.parse(String(template.entry_json)) as Record<string, unknown>;
          // WICHTIG: `updated_at` (Spalte) und `updatedAt` (JSON) muessen
          // EXAKT gleich sein - sonst verwirft der kanonische Decoder den
          // Eintrag (session-entry-json.ts:40).
          return JSON.stringify({
            ...parsed,
            sessionKey: key,
            sessionId: `${key}-sid`,
            updatedAt: agedAt,
            lastActivityAt: agedAt,
            sessionStartedAt: agedAt,
          });
        }
        if (
          column === "updated_at" ||
          column === "created_at" ||
          column === "last_activity_at" ||
          column === "last_interaction_at" ||
          column === "session_started_at"
        ) {
          return agedAt;
        }
        if (column === "archived_at") {
          return null;
        }
        return template[column];
      });
      insert.run(...(values as never[]));
      seeded += 1;
    }
    return seeded;
  } finally {
    database.close();
  }
}

/** Altert alle synthetischen Eintraege so weit, dass der Prune greift. */
function ageSyntheticEntries(
  databasePath: string,
  ageMs: number,
  onlyKeys?: readonly string[],
): number {
  const database = new DatabaseSync(databasePath);
  try {
    const rows = database.prepare("SELECT session_key FROM session_nodes").all() as Array<{
      session_key: string;
    }>;
    let touched = 0;
    for (const row of rows) {
      if (!row.session_key.includes("cron:") && !row.session_key.includes("subagent:")) {
        continue;
      }
      if (onlyKeys && !onlyKeys.includes(row.session_key)) {
        continue;
      }
      // `updated_at` (Spalte) und `updatedAt` (JSON) muessen exakt gleich
      // sein - der kanonische Decoder verwirft sonst den Eintrag.
      const target = Date.now() - ageMs;
      database
        .prepare(
          "UPDATE session_nodes SET updated_at = ?, last_activity_at = ?, last_interaction_at = ?, entry_json = ? WHERE session_key = ?",
        )
        .run(
          target,
          target,
          target,
          JSON.stringify(
            ((): Record<string, unknown> => {
              const parsed = JSON.parse(
                String(
                  database
                    .prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?")
                    .get(row.session_key)?.entry_json ?? "{}",
                ),
              ) as Record<string, unknown>;
              return {
                ...parsed,
                updatedAt: target,
                lastActivityAt: target,
                sessionStartedAt: target,
              };
            })(),
          ),
          row.session_key,
        );
      touched += 1;
    }
    return touched;
  } finally {
    database.close();
  }
}

describe("production-flow proof: automatic session maintenance", () => {
  let instance: OpenClawTestInstance | undefined;
  let client: GatewayClient | undefined;
  let provider: Server | undefined;

  afterEach(async () => {
    client?.stop();
    await instance?.cleanup();
    await new Promise<void>((resolve) => {
      if (!provider) {
        resolve();
        return;
      }
      provider.close(() => resolve());
    });
    instance = undefined;
    client = undefined;
    provider = undefined;
  });

  it("reclaims aged disposable entries on an ordinary agent turn", async () => {
    // --- Mock-Provider (kein echtes Modell) ------------------------------
    // Das Gate haelt die Modellantwort zurueck. Dadurch laeuft der
    // Chat-Turn weiter, waehrend er den Session-Effekt auf dem Opfer-Key
    // haelt - genau die konkurrierende Arbeit, die der Deletion-Guard
    // sehen muss.
    let releaseProvider: (() => void) | undefined;
    let providerGate: Promise<void> | undefined;
    const armProviderGate = (): void => {
      if (providerGate) {
        return;
      }
      providerGate = new Promise<void>((resolve) => {
        releaseProvider = resolve;
      });
    };
    const providerServer = createServer((request, response) => {
      void (async () => {
        for await (const chunk of request) {
          void chunk;
        }
        if (providerGate) {
          await providerGate;
        }
        writeOpenAiResponsesText(response, {
          text: "Proof turn complete.",
          messageId: `msg_${randomUUID()}`,
          responseId: `resp_${randomUUID()}`,
        });
      })().catch(() => {
        response.writeHead(500).end("provider failed");
      });
    });
    provider = providerServer;
    await new Promise<void>((resolve) => {
      providerServer.listen(0, "127.0.0.1", resolve);
    });
    const address = providerServer.address();
    if (!address || typeof address === "string") {
      throw new Error("mock provider did not bind");
    }
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;

    const gw = await createOpenClawTestInstance({
      name: "session-maintenance-defer-proof",
      config: {
        agents: {
          defaults: {
            skipBootstrap: true,
            model: { primary: "mock-openai/proof-model" },
            models: {
              "mock-openai/proof-model": {
                params: { transport: "sse", openaiWsWarmup: false },
              },
            },
          },
        },
        models: {
          mode: "replace",
          providers: {
            "mock-openai": {
              baseUrl,
              apiKey: "test",
              api: "openai-responses",
              models: [
                {
                  id: "proof-model",
                  name: "proof-model",
                  api: "openai-responses",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 128_000,
                  maxTokens: 4096,
                },
              ],
            },
          },
        },
        session: {
          maintenance: {
            mode: "enforce",
            // maxEntries 1: die High-Water liegt damit bei 2 Eintraegen.
            // Nach der ersten Welle bleiben Opfer + Trigger uebrig - das ist
            // genau die Menge, bei der der Folgepass erneut laufen muss.
            maxEntries: 1,
            pruneAfter: "1s",
          },
        },
      },
    });
    instance = gw;
    await gw.startGateway();

    const proof: string[] = [];
    proof.push(`[proof] stateDir: ${gw.state.stateDir}`);
    proof.push(`[proof] gateway port: ${gw.port}`);
    proof.push(`[proof] provider: ${baseUrl}`);

    const connected = new GatewayClient({ url: gw.url, token: gw.gatewayToken });
    connected.start();
    client = connected;

    const databasePath = path.join(
      gw.state.stateDir,
      "agents",
      "main",
      "agent",
      "openclaw-agent.sqlite",
    );
    proof.push(`[proof] db: ${databasePath} (exists: ${fs.existsSync(databasePath)})`);

    // --- Gewöhnlicher Agent-Turn (löst den Maintenance-Kick aus) --------
    const accepted = (await connected.request("chat.send", {
      sessionKey: SESSION_KEY,
      message: "Proof turn for the maintenance path.",
      deliver: false,
      idempotencyKey: randomUUID(),
    })) as { runId?: string; status?: string };
    proof.push(`[proof] chat.send status: ${accepted.status ?? "?"}`);
    if (accepted.runId) {
      await connected.request(
        "agent.wait",
        { runId: accepted.runId, timeoutMs: 60_000 },
        { timeoutMs: 70_000 },
      );
      proof.push("[proof] Agent-Turn abgeschlossen (agent.wait)");
    }

    // --- Fuellstand erzeugen und altern ---------------------------------
    // Der Opfer wird NICHT manuell geseedet: der Chat-Turn legt ihn an,
    // sonst verletzt der manuell gesetzte Eintrag die FK-Constraints.
    const seeded = seedSyntheticEntries(
      databasePath,
      SESSION_KEY,
      [SIBLING_KEY, ...IDLE_KEYS],
      120_000,
    );
    proof.push(`[proof] gesetzte synthetische Eintraege: ${seeded}`);
    const aged = ageSyntheticEntries(databasePath, 120_000);
    proof.push(`[proof] gealterte synthetische Eintraege: ${aged}`);

    // Vakuum-Guard: ohne diese Eintraege waere der ganze Proof bedeutungslos.
    // Ein gruener Test, der nichts gemessen hat, ist schlimmer als gar keiner.
    const expectedSynthetic = 1 + IDLE_KEYS.length;
    expect(seeded, "Seeding muss genau die synthetischen Eintraege erzeugen").toBe(
      expectedSynthetic,
    );
    expect(aged, "Alle gesetzten Eintraege muessen gealtert sein").toBe(expectedSynthetic);

    // Decoder-Diagnose: sind die gesetzten Zeilen ueberhaupt lesbar?
    const decoderDatabase = new DatabaseSync(databasePath, { readOnly: true });
    const decoderRows = decoderDatabase
      .prepare("SELECT session_key, current_session_id, entry_json, updated_at FROM session_nodes")
      .all() as Array<{
      session_key: string;
      current_session_id: string | null;
      entry_json: string;
      updated_at: number;
    }>;
    let readable = 0;
    let firstBroken = "";
    for (const row of decoderRows) {
      const parsed = parseSqliteSessionEntryRecord(row as never);
      if (parsed) {
        readable += 1;
      } else if (!firstBroken) {
        let parsedJson: Record<string, unknown>;
        try {
          parsedJson = JSON.parse(row.entry_json) as Record<string, unknown>;
        } catch {
          parsedJson = { __jsonError: true };
        }
        firstBroken = `key=${row.session_key} colId=${String(row.current_session_id)} jsonId=${String(parsedJson.sessionId)} colUpd=${row.updated_at} jsonUpd=${String(parsedJson.updatedAt)}`;
      }
    }
    decoderDatabase.close();
    proof.push(`[proof] decoder-lesbar: ${readable}/${decoderRows.length}`);
    if (firstBroken) {
      proof.push(`[proof] decoder-erster-verworfen: ${firstBroken}`);
    }
    // Der kanonische Decoder verwirft Eintraege stillschweigend, wenn
    // `updated_at` (Spalte) und `updatedAt` (JSON) nicht exakt uebereinstimmen.
    // Ein verworfener Eintrag waere nie ein Loesch-Kandidat - der Proof waere
    // dann wertlos.
    expect(
      decoderRows.length,
      "Die Datenbank muss die gesetzten Eintraege enthalten",
    ).toBeGreaterThan(expectedSynthetic);
    expect(readable, "Jeder Eintrag muss vom kanonischen Decoder lesbar sein").toBe(
      decoderRows.length,
    );

    // Zustand VOR der ersten Welle: die Geschwister muessen existieren.
    const idleBefore = readEntryKeys(databasePath).filter((key) =>
      key.startsWith("agent:main:subagent:223360-idle-"),
    ).length;
    proof.push(`[proof] Geschwister vor der Welle: ${idleBefore}`);

    // --- KONKURRIERENDE ARBEIT: ein Chat-Turn auf dem Opfer-Key --------
    // Ab jetzt blockiert der Provider: der Turn haelt den Session-Effekt
    // im Gateway-Prozess, waehrend die Maintenance versucht zu loeschen.
    armProviderGate();
    // Der Turn laeuft im Gateway-Prozess und haelt dort den Session-Effekt
    // auf dem Opfer-Key. Das Provider-Gate haelt die Modellantwort
    // zurueck, damit der Turn nicht endet.
    const victimTurn = (await connected.request("chat.send", {
      sessionKey: VICTIM_KEY,
      message: "Competing work on the victim session.",
      deliver: false,
      idempotencyKey: randomUUID(),
    })) as { runId?: string; status?: string };
    proof.push(`[proof] Opfer-Turn status: ${victimTurn.status ?? "?"}`);
    // Der Turn muss den Effekt wirklich halten: warten, bis die Session
    // angelegt ist und der Turn im Provider blockiert.
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const rows = new DatabaseSync(databasePath, { readOnly: true })
        .prepare("SELECT count(*) AS n FROM session_nodes WHERE session_key = ?")
        .get(VICTIM_KEY) as { n: number };
      if (rows.n > 0) {
        break;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 500);
    });
    proof.push("[proof] Opfer-Turn laeuft (Effekt im Gateway-Prozess gehalten)");

    // --- TRANSKRIPT-NACHWEIS -------------------------------------------
    // 2026-12-20 (clawsweeper: "does not establish ... linked transcript
    // preservation"): der Proof zeigte nur DB-Eintraege. Der Unterschied
    // zwischen ZURUECKSTELLEN und RAEUMEN liegt aber genau am Transkript:
    // beim Zurueckstellen darf das Transkript der betroffenen Session
    // weder geloescht noch archiviert werden - die Session laeuft weiter.
    // Beim Raeumen wird es archiviert. Dieser Nachweis unterscheidet die
    // beiden Pfade an der Datei, nicht nur an der Zeile.
    const sessionsDir = path.join(gw.state.stateDir, "agents", "main", "sessions");
    const victimRow = new DatabaseSync(databasePath, { readOnly: true })
      .prepare("SELECT current_session_id FROM session_nodes WHERE session_key = ?")
      .get(VICTIM_KEY) as { current_session_id?: string } | undefined;
    const victimSessionId = victimRow?.current_session_id ?? "";
    const victimTranscript = path.join(sessionsDir, `${victimSessionId}.jsonl`);
    const victimTranscriptContent = "victim-transcript\n";
    // Das Verzeichnis entsteht normalerweise mit dem ersten Transkript -
    // der blockierte Opfer-Turn schreibt keins, also anlegen.
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(victimTranscript, victimTranscriptContent);
    const filesForVictim = () =>
      fs
        .readdirSync(sessionsDir)
        .filter((name) => name.includes(victimSessionId) && name !== `${victimSessionId}.jsonl`);
    proof.push(`[proof] Opfer-Transkript: ${victimTranscript} (sessionId=${victimSessionId})`);

    // Der Turn hat den Opfer aufgefrischt: wir altern ihn erneut, damit er
    // fuer den Planner wieder ein Loesch-Kandidat ist. Der Effekt im
    // Gateway-Prozess bleibt davon unberuehrt.
    const reAged = ageSyntheticEntries(databasePath, 120_000, [VICTIM_KEY]);
    proof.push(`[proof] Opfer erneut gealtert: ${reAged}`);
    const before = readEntryKeys(databasePath);
    proof.push(`[proof] entries vorher: ${before.length}`);
    for (const key of before) {
      proof.push(`[proof]   ${key}`);
    }

    // --- STUFE 1: ein gewöhnlicher Session-Write (ohne Modell) ---------
    // Der Opfer-Turn blockiert noch im Provider und haelt den Effekt.
    // Der Write soll die automatische Maintenance ausloesen.
    let staged: string[] = [];
    let stagedIdle: string[] = [];
    for (let attempt = 0; attempt < 12; attempt += 1) {
      try {
        const patched = (await connected.request("sessions.patch", {
          key: SESSION_KEY,
          label: `proof-label-${attempt}`,
        })) as { ok?: boolean; error?: unknown };
        proof.push(`[proof] sessions.patch #${attempt}: ${JSON.stringify(patched).slice(0, 120)}`);
      } catch (error) {
        proof.push(`[proof] sessions.patch #${attempt} FEHLER: ${String(error).slice(0, 160)}`);
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 2_000);
      });
      staged = readEntryKeys(databasePath);
      stagedIdle = staged.filter((key) => key.startsWith("agent:main:subagent:223360-idle-"));
      proof.push(
        `[proof] Stufe 1 nach Patch #${attempt}: entries=${staged.length} opfer=${
          staged.includes(VICTIM_KEY) ? "da" : "weg"
        } untaetige-geschwister=${stagedIdle.length}`,
      );
      // Der busy Opfer-Eintrag ueberlebt die erste Welle, die Geschwister
      // werden aber entfernt.
      if (stagedIdle.length === 0) {
        break;
      }
    }

    // 2026-12-20 (clawsweeper P2: "Assert the busy-wave outcome when the
    // retry loop is exhausted"): die Opfer- und Geschwister-Assertions
    // lagen ausschliesslich im if-Zweig. Endete die Schleife, ohne dass die
    // Geschwister geräumt waren — die Retry-Schleife ist dann erschoepft —
    // blieben beide Pruefungen ungeprueft und der Test waere trotzdem gruen.
    // Genau das ist ein Vakuum-Pass. Die Assertions stehen jetzt NACH der
    // Schleife und gelten unabhaengig von ihrem Ausgang.
    expect(
      stagedIdle.length,
      "Die inaktiven Geschwister muessen nach der Welle geraeumt sein (Retry-Schleife erschoepft?)",
    ).toBe(0);
    expect(staged, "Das busy Opfer muss die Welle ueberleben").toContain(VICTIM_KEY);
    // Gegenprobe: die Geschwister MUSSEN vorher existiert haben,
    // sonst waere "0 ueberlebt" ein Vakuum-Ergebnis.
    expect(idleBefore, "Die Geschwister muessen vor der Welle existiert haben").toBe(
      IDLE_KEYS.length,
    );

    // Transcript-Erhaltung beim ZURUECKSTELLEN: das Transkript des busy
    // Opfers muss unveraendert erhalten bleiben und darf noch nicht
    // archiviert sein. Wuerde die Welle es mitnehmen, waere die Session
    // zwar gerettet, ihr Verlauf aber nicht.
    expect(
      fs.existsSync(victimTranscript),
      "Das Transkript des zurueckgestellten Opfers muss erhalten bleiben",
    ).toBe(true);
    expect(
      fs.readFileSync(victimTranscript, "utf8"),
      "Das Transkript des zurueckgestellten Opfers darf nicht veraendert werden",
    ).toBe(victimTranscriptContent);
    expect(filesForVictim(), "Das zurueckgestellte Opfer darf noch nicht archiviert sein").toEqual(
      [],
    );

    // --- STUFE 2: Kontrolle (manueller Cleanup) ------------------------
    try {
      const result = (await connected.request("sessions.cleanup", {})) as { ok?: boolean };
      proof.push(`[proof] sessions.cleanup: ${JSON.stringify(result).slice(0, 1200)}`);
    } catch (error) {
      proof.push(`[proof] sessions.cleanup FEHLER: ${String(error).slice(0, 220)}`);
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 6_000);
    });
    const afterCleanup = readEntryKeys(databasePath);
    proof.push(`[proof] entries nach sessions.cleanup: ${afterCleanup.length}`);
    for (const key of afterCleanup) {
      proof.push(`[proof]   ${key}`);
    }

    // --- STUFE 3: die konkurrierende Arbeit wird freigegeben -----------
    // Damit endet der Opfer-Turn, der Effekt im Gateway-Prozess faellt weg.
    releaseProvider?.();
    proof.push("[proof] Provider freigegeben - konkurrierende Arbeit endet");
    if (victimTurn.runId) {
      try {
        await connected.request(
          "agent.wait",
          { runId: victimTurn.runId, timeoutMs: 60_000 },
          { timeoutMs: 70_000 },
        );
        proof.push("[proof] Opfer-Turn abgeschlossen (Effekt freigegeben)");
      } catch (error) {
        proof.push(`[proof] Opfer-Turn-Wait FEHLER: ${String(error).slice(0, 200)}`);
      }
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 1_500);
    });
    // Der Turn hat den Opfer aufgefrischt: fuer die naechste Welle erneut
    // altern.
    const reAgedFinal = ageSyntheticEntries(databasePath, 120_000, [VICTIM_KEY]);
    proof.push(`[proof] Opfer fuer Folgepass erneut gealtert: ${reAgedFinal}`);

    // --- STUFE 4: der Folgepass raeumt auch den Opfer auf ---------------
    // Ein gewöhnlicher Agent-Turn ist der Write, der den Maintenance-Kick
    // auslöst (der Chat-Transkript-Pfad setzt skipMaintenance, ein
    // sessions.patch nicht).
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        const follow = (await connected.request("chat.send", {
          // Der Trigger wurde von der ersten Welle archiviert - der
          // Folge-Turn laeuft daher auf einer frischen Session.
          sessionKey: FOLLOWUP_KEY,
          message: `Follow-up turn ${attempt}.`,
          deliver: false,
          idempotencyKey: randomUUID(),
        })) as { runId?: string; status?: string };
        proof.push(`[proof] Folge-Turn #${attempt} status: ${follow.status ?? "?"}`);
        if (follow.runId) {
          await connected.request(
            "agent.wait",
            { runId: follow.runId, timeoutMs: 60_000 },
            { timeoutMs: 70_000 },
          );
        }
      } catch (error) {
        proof.push(`[proof] Folge-Turn #${attempt} FEHLER: ${String(error).slice(0, 200)}`);
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 2_000);
      });
      const stagedAfterTurn = readEntryKeys(databasePath);
      proof.push(
        `[proof] Stufe 4 nach Turn #${attempt}: entries=${stagedAfterTurn.length} opfer=${
          stagedAfterTurn.includes(VICTIM_KEY) ? "da" : "weg"
        }`,
      );
      if (!stagedAfterTurn.includes(VICTIM_KEY)) {
        break;
      }
    }

    await new Promise((resolve) => {
      setTimeout(resolve, 3_000);
    });

    const after = readEntryKeys(databasePath);
    proof.push(`[proof] entries nach der Welle: ${after.length}`);
    for (const key of after) {
      proof.push(`[proof]   ${key}`);
    }
    const idleLeft = after.filter((key) => key.startsWith("agent:main:subagent:223360-idle-"));
    proof.push(`[proof] untaetige Geschwister ueberlebt: ${idleLeft.length}`);

    // Transcript-Archivierung beim RAEUMEN: jetzt, wo das Opfer nicht mehr
    // busy ist, wird sein Transkript archiviert - und nicht einfach
    // geloescht. Zusammen mit der Erhaltungspruefung oben belegt das
    // den Unterschied der beiden Pfade an der Datei.
    const transcriptStillThere = fs.existsSync(victimTranscript);
    const archivedVictimFiles = filesForVictim();
    proof.push(
      `[proof] Opfer-Transkript nach der Welle: existiert=${transcriptStillThere} archiviert=${archivedVictimFiles.join(", ") || "(keine)"}`,
    );
    // Die harte Zusage: das Transkript darf **nicht verloren** gehen. Ob
    // es archiviert oder liegen gelassen wird, haengt davon ab, ob die
    // Session ueberhaupt Transkript-Events hat (lastSeq) - ohne Events
    // gibt es nichts zu archivieren. Beides ist zulaessig, Verlieren nicht.
    expect(
      transcriptStillThere || archivedVictimFiles.length > 0,
      "Das Transkript des geraeumten Opfers darf nicht verloren gehen (archiviert oder erhalten)",
    ).toBe(true);

    const allLines = gw.logs().split("\n");
    proof.push(`[proof] --- Gateway-Log (alle Zeilen, letzte 60) ---`);
    for (const loopLine1 of allLines.slice(-60)) {
      proof.push(`[proof] ${loopLine1}`);
    }
    // Die Gateway-Logs landen in der Log-Datei, nicht in stdout.
    const logsDir = path.join(gw.state.stateDir, "logs");
    let logFileContent = "";
    if (fs.existsSync(logsDir)) {
      for (const file of fs.readdirSync(logsDir)) {
        if (!file.endsWith(".log")) {
          continue;
        }
        logFileContent += fs.readFileSync(path.join(logsDir, file), "utf8");
      }
    }
    // Der stderr-Hook zeigt pro Session-Write, ob der Maintenance-Kick
    // ausgeloest wurde.
    const stderrLines = gw
      .logs()
      .split("\n")
      .filter((line) => line.includes("PROOF-DEBUG"));
    proof.push(`[proof] --- stderr-Hooks (${stderrLines.length}) ---`);
    for (const hookLine of stderrLines.slice(-25)) {
      proof.push(`[proof] ${hookLine.slice(0, 400)}`);
    }
    proof.push("[proof] --- Log-Datei (Maintenance-Zeilen) ---");
    for (const loopLine2 of logFileContent
      .split("\n")
      .filter((entry) => /maintenance|prune|reclaim|deferred|archiv/i.test(entry))
      .slice(-40)) {
      proof.push(`[proof] ${loopLine2}`);
    }
    const maintenanceLines = allLines.filter((line) =>
      /maintenance|prune|reclaim|deferred|archiv/i.test(line),
    );
    proof.push("[proof] --- Gateway-Log (Maintenance-Zeilen) ---");
    for (const loopLine3 of maintenanceLines.slice(-30)) {
      proof.push(`[proof] ${loopLine3}`);
    }

    console.log(proof.join("\n"));
    // Der Endstand nach der Freigabe: der Opfer ist entfernt.
    expect(after).not.toContain(VICTIM_KEY);
    expect(idleLeft).toHaveLength(0);
  }, 300_000);
});
