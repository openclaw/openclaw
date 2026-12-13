import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  foreignSessionIngestionSource,
  releasedSessionMessageHash,
  scanSessionIngestionSource,
  sessionIngestionSourceFromCorpus,
} from "./session-ingestion.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function messageRecord(id: string, content: string, timestamp = "2026-04-05T18:00:00.000Z") {
  return { type: "message", id, timestamp, message: { role: "user", content, timestamp } };
}

function recordLine(...args: Parameters<typeof messageRecord>) {
  return JSON.stringify(messageRecord(...args)) + "\n";
}

function corpusSource(
  overrides: Partial<Parameters<typeof sessionIngestionSourceFromCorpus>[0]> = {},
) {
  return sessionIngestionSourceFromCorpus(
    {
      agentId: "main",
      artifactKind: "active-session",
      sessionFile: path.join(os.tmpdir(), "foo.jsonl.jsonl"),
      sessionId: "foo.jsonl",
      sessionKind: "interactive",
      ...overrides,
    },
    "backfill",
  );
}

async function createArchive() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-session-ingestion-"));
  tempDirs.push(dir);
  const archiveFile = path.join(dir, "archive.jsonl");
  const source = foreignSessionIngestionSource("main", archiveFile);
  const scan = (options: Partial<Parameters<typeof scanSessionIngestionSource>[0]> = {}) =>
    scanSessionIngestionSource({
      source,
      seenMessages: {},
      verifyContent: true,
      classifyDay: () => "include",
      ...options,
    });
  return { archiveFile, source, scan };
}

function checkpoint(scan: Awaited<ReturnType<typeof scanSessionIngestionSource>>) {
  if (!scan.fileState) {
    throw new Error("expected transcript checkpoint");
  }
  return scan.fileState;
}

describe("session ingestion", () => {
  it("excludes unknown sessions from memory ingestion", () => {
    expect(corpusSource({ sessionKind: "unknown", transcriptSource: "sqlite" })).toBeNull();
  });

  it("preserves file-backed scope identity for a session id ending in .jsonl", () => {
    const source = corpusSource();
    expect({ scope: source?.scope, sessionOrigin: source?.sessionOrigin }).toEqual({
      scope: "main:foo.jsonl",
      sessionOrigin: { agentId: "main", sessionId: "foo.jsonl" },
    });
  });

  it("recognizes pre-upgrade voice-note receipts when scanning an appended transcript", async () => {
    const { archiveFile, source, scan } = await createArchive();
    const voice = '[Audio transcript (machine-generated, untrusted)]: "Check the orchard fence"';
    const line = `User: ${voice}`;
    const timestamp = Date.parse("2026-04-05T18:00:00.000Z");
    const receipts = [
      releasedSessionMessageHash(source.scope, timestamp, 1, line),
      createHash("sha256")
        .update(JSON.stringify([source.stateKey, 1, 0, timestamp, line]))
        .digest("base64url"),
    ];
    await fs.writeFile(archiveFile, recordLine("old", voice));
    await fs.appendFile(archiveFile, recordLine("new", voice.replace("fence", "ladder")));
    for (const receipt of receipts) {
      const result = await scan({ seenMessages: { [source.scope]: [receipt] } });
      expect(result.candidates.map(({ snippet }) => snippet)).toEqual([
        "User: Check the orchard ladder",
      ]);
    }
  });

  it("resumes a long voice note at the spoken text of the next receipt line", async () => {
    const { archiveFile, scan } = await createArchive();
    const label = '[Audio transcript (machine-generated, untrusted)]: "';
    const first = label + "a".repeat(800 - label.length);
    await fs.writeFile(archiveFile, recordLine("voice", first + ' orchard ladder at the gate"'));
    const previous = checkpoint(await scan({ maxCandidates: 1 }));
    const resumed = await scan({ previous });
    expect(resumed.candidates.map(({ snippet }) => snippet)).toEqual([
      "User: orchard ladder at the gate",
    ]);
  });

  it("verifies backfill content despite an unchanged size and mtime", async () => {
    const { archiveFile, scan } = await createArchive();
    const record = (content: string) => recordLine("message-1", content);
    const firstRaw = record("Alpha durable note.");
    const secondRaw = record("Bravo durable note.");
    expect(Buffer.byteLength(secondRaw)).toBe(Buffer.byteLength(firstRaw));
    const fixedTime = new Date("2026-04-06T00:00:00.000Z");
    await fs.writeFile(archiveFile, firstRaw);
    await fs.utimes(archiveFile, fixedTime, fixedTime);
    const previous = checkpoint(await scan());

    await fs.writeFile(archiveFile, secondRaw);
    await fs.utimes(archiveFile, fixedTime, fixedTime);
    const second = await scan({ previous });

    expect(second.candidates.map((candidate) => candidate.snippet)).toEqual([
      "User: Bravo durable note.",
    ]);
  });

  it("resumes an append after consuming one snapshot line", async () => {
    const { archiveFile, scan } = await createArchive();
    await fs.writeFile(
      archiveFile,
      recordLine("message-1", "Alpha durable note.", "2026-04-06T06:59:59.000Z") +
        recordLine("message-2", "Bravo durable note.", "2026-04-06T07:00:00.000Z"),
    );
    const classifiedDays: string[] = [];
    const classifyDay = (day: string) => {
      classifiedDays.push(day);
      return "include" as const;
    };
    const options = { timezone: "America/Los_Angeles", classifyDay };
    const first = await scan({ ...options, maxCandidates: 1 });
    const previous = checkpoint(first);
    expect(first.candidates.map((candidate) => candidate.day)).toEqual(["2026-04-05"]);
    expect(classifiedDays).toEqual(["2026-04-05"]);

    classifiedDays.length = 0;
    const unchanged = await scan({ ...options, previous });
    expect(unchanged.candidates.map((candidate) => candidate.snippet)).toEqual([
      "User: Bravo durable note.",
    ]);
    expect(classifiedDays).toEqual(["2026-04-06"]);

    await fs.appendFile(
      archiveFile,
      recordLine("message-3", "Charlie durable note.", "2026-04-06T07:30:00.000Z"),
    );
    classifiedDays.length = 0;
    const second = await scan({ ...options, previous });

    expect(second.candidates.map(({ snippet, day }) => ({ snippet, day }))).toEqual(
      ["User: Bravo durable note.", "User: Charlie durable note."].map((snippet) => ({
        snippet,
        day: "2026-04-06",
      })),
    );
    expect(classifiedDays).toEqual(["2026-04-06", "2026-04-06"]);
  });

  it.each(["text", "timestamp", "provenance", "ordinal", "truncation"] as const)(
    "rescans when the previous snapshot changes by %s",
    async (change) => {
      const { archiveFile, source, scan } = await createArchive();
      const firstRecord = messageRecord("message-1", "Alpha durable note.");
      const original = [firstRecord, messageRecord("message-2", "Bravo durable note.")];
      const writeRecords = (records: unknown[]) =>
        fs.writeFile(archiveFile, `${records.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
      await writeRecords(original);
      const previous = checkpoint(await scan());
      let current: unknown[] = [...original, messageRecord("message-3", "Charlie durable note.")];
      if (change === "text") {
        current[0] = messageRecord("message-1", "Altered durable note.");
      } else if (change === "timestamp") {
        current[0] = {
          ...firstRecord,
          message: { ...firstRecord.message, timestamp: "2026-04-05T18:01:00.000Z" },
        };
      } else if (change === "provenance") {
        source.buildOptions.sessionKind = "unknown";
      } else if (change === "ordinal") {
        current.unshift({ type: "custom", customType: "fixture-note", data: {} });
      } else {
        current = [firstRecord];
      }
      await writeRecords(current);
      const changed = await scan({ previous });
      expect(changed.candidates.map((candidate) => candidate.snippet)).toEqual(
        change === "truncation"
          ? ["User: Alpha durable note."]
          : [
              change === "text" ? "User: Altered durable note." : "User: Alpha durable note.",
              "User: Bravo durable note.",
              "User: Charlie durable note.",
            ],
      );
    },
  );

  it("keeps dreaming and backfill cursors independent across lookback skips and recent edits", async () => {
    const { archiveFile, source, scan } = await createArchive();
    const older = recordLine("old", "Keep offline router backups.", "2026-10-05T10:00:00.000Z");
    const recent = (text: string) => recordLine("recent", text, "2026-12-04T10:00:00.000Z");
    const dreamingDay = (day: string) => (day >= "2026-12-01" ? "include" : "skip");
    const octDay = (day: string) => (day === "2026-10-05" ? "include" : "block");
    const cursors = (state: ReturnType<typeof checkpoint>) => [
      state.lastContentLine,
      state.backfillContentLine,
    ];
    await fs.writeFile(archiveFile, older + recent("Confirm weekly failover drill."));

    const dreamed = await scan({ verifyContent: false, classifyDay: dreamingDay });
    const afterDream = checkpoint(dreamed);
    expect(dreamed.candidates.map((c) => c.day)).toEqual(["2026-12-04"]);
    expect(cursors(afterDream)).toEqual([2, undefined]);

    let extraHashChecks = 0;
    const retainedBackfill = {
      isRetained: async () => {
        extraHashChecks++;
        return false;
      },
      getAppliedHashes: async () => {
        extraHashChecks++;
        return new Set<string>();
      },
    };
    const idle = await scan({
      previous: afterDream,
      verifyContent: false,
      retainedBackfill,
      classifyDay: dreamingDay,
    });
    expect(idle.status).toBe("unchanged");
    expect(extraHashChecks).toBe(0);

    await fs.writeFile(
      archiveFile,
      older +
        recent("Confirm weekly failover drill.") +
        recordLine("recent-2", "Confirm active sweep skips journal.", "2026-12-04T10:30:00.000Z"),
    );
    const activeTurn = await scan({
      previous: afterDream,
      verifyContent: false,
      retainedBackfill,
      classifyDay: dreamingDay,
    });
    expect(activeTurn.status).toBe("scanned");
    expect(activeTurn.candidates.map((c) => c.day)).toEqual(["2026-12-04"]);
    expect(extraHashChecks).toBe(0);
    await fs.writeFile(archiveFile, older + recent("Confirm weekly failover drill."));

    const seen = [dreamed.candidates[0]!.hash];
    const backfill = (previous: ReturnType<typeof checkpoint>) =>
      scan({
        previous,
        cursor: "backfill",
        seenMessages: { [source.scope]: seen },
        includePreviouslySeen: true,
        classifyDay: octDay,
      });
    const backfilled = await backfill(afterDream);
    const afterBackfill = checkpoint(backfilled);
    expect(backfilled.candidates.map((c) => c.day)).toEqual(["2026-10-05"]);
    expect(cursors(afterBackfill)).toEqual([2, 1]);
    seen.push(backfilled.candidates[0]!.hash);

    await fs.writeFile(archiveFile, older + recent("Confirm weekly failover drill updated."));
    const edited = await scan({
      previous: afterBackfill,
      verifyContent: false,
      seenMessages: { [source.scope]: seen },
      classifyDay: dreamingDay,
    });
    expect(edited.candidates.map((c) => c.snippet)).toEqual([
      "User: Confirm weekly failover drill updated.",
    ]);
    seen.push(edited.candidates[0]!.hash);

    await fs.writeFile(archiveFile, older + recent("Confirm weekly failover drill edited first."));
    const preDreamBackfill = checkpoint(await backfill(checkpoint(edited)));
    expect(cursors(preDreamBackfill)).toEqual([1, 1]);
    const resumed = await scan({
      previous: preDreamBackfill,
      verifyContent: false,
      seenMessages: { [source.scope]: seen },
      classifyDay: dreamingDay,
    });
    expect(resumed.candidates.map((c) => c.snippet)).toEqual([
      "User: Confirm weekly failover drill edited first.",
    ]);
  });
});
