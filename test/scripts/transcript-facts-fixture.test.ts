import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdDecompressSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { prepareForegroundSession } from "../../scripts/perf/transcript-facts-fixture.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const create = path.resolve("scripts/perf/transcript-active-facts.mjs");
const prepare = path.resolve("scripts/perf/prepare-transcript-facts-foreground.mjs");
const schema = path.resolve("src/state/openclaw-agent-schema.sql");

function fixture() {
  const cwd = tempDirs.make("transcript-facts-");
  const output = path.join(cwd, ".local", "fixture dir");
  const filename = path.join(output, "sample.sqlite");
  const receipt = path.join(output, "sample-fixture.json");
  const results = path.join(cwd, ".local", "results");
  const run = (script: string, args: string[], expected = 0) => {
    const result = spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(expected);
    if (expected) {
      expect(result.stderr.trimEnd().endsWith(`] FAILED (exit ${expected})`)).toBe(true);
    }
    return result;
  };
  const generate = (extra: string[] = [], expected = 0) =>
    run(
      create,
      [
        "--output",
        output,
        "--schema",
        schema,
        "--name",
        "sample",
        "--mode",
        "compact",
        "--rows",
        "761",
        "--schema-version",
        "42",
        ...extra,
      ],
      expected,
    );
  const refuse = (extra: string[] = []) =>
    run(prepare, ["--fixture", filename, "--output", results, ...extra], 1).stderr;
  return { cwd, filename, receipt, results, generate, refuse };
}

it("reproduces the historical event bytes, positions and covered messages", () => {
  const { filename, receipt, generate } = fixture();
  const { stdout } = generate([
    "--finalize-long-sessions",
    "--activity-epoch-ms",
    "1234567891000",
    "--cover-message-facts",
  ]);
  const report = JSON.parse(readFileSync(receipt, "utf8"));
  expect(JSON.parse(stdout)).toEqual(report);
  expect(report).toMatchObject({
    rows: 761,
    sessions: 1,
    long_sessions: [761],
    historical_custom_markers: 1,
    schema_version: 42,
    finalization: { sessions: [{ session_id: "synthetic-0", rows_rewritten: 761, messages: 760 }] },
  });
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const uncompressed = createHash("sha256");
    for (const row of db
      .prepare("SELECT event_json,event_zstd FROM transcript_events ORDER BY seq")
      .iterate()) {
      if (typeof row.event_json === "string") {
        uncompressed.update(row.event_json);
      } else if (row.event_zstd instanceof Uint8Array) {
        uncompressed.update(zstdDecompressSync(row.event_zstd));
      } else {
        throw new Error("Missing event payload");
      }
    }
    expect(uncompressed.digest("hex")).toBe(
      "81202d0cc791adee3227d5c6ce06e8d57d16292442ddc0a25181afba7080395d",
    );
    expect(db.prepare("SELECT * FROM session_transcript_index_state").get()).toMatchObject({
      active_event_count: 761,
      active_message_count: 760,
      indexed_seq: 761,
      leaf_event_id: "event-760",
      updated_at: 1233876691000,
    });
    expect(
      db
        .prepare(
          "SELECT message_position FROM session_transcript_active_events WHERE event_seq=201",
        )
        .get(),
    ).toEqual({ message_position: null });
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM session_transcript_active_event_facts").get(),
    ).toEqual({ count: 760 });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    db.close();
  }
});

it("replaces a foreground session and its derived rows together", () => {
  const { filename, generate } = fixture();
  generate(["--schema-version", "41", "--cover-message-facts"]);
  const db = new DatabaseSync(filename);
  try {
    const rewrite = prepareForegroundSession(db);
    rewrite("synthetic-0");
    expect(db.prepare("SELECT * FROM session_transcript_index_state").get()).toMatchObject({
      active_event_count: 600,
      active_message_count: 600,
      indexed_seq: 600,
      leaf_event_id: "event-599",
    });
    expect(db.prepare("SELECT generation FROM transcript_rewrite_watermarks").get()).toEqual({
      generation: "foreground-generation",
    });
    expect(db.prepare("SELECT 1 FROM session_transcript_active_event_facts").get()).toBeUndefined();
    expect(
      db
        .prepare(
          "SELECT message_role AS role, count(*) AS n FROM transcript_events GROUP BY role ORDER BY role",
        )
        .all(),
    ).toEqual([
      { role: null, n: 1 },
      { role: "assistant", n: 300 },
      { role: "user", n: 300 },
    ]);
    expect(
      db.prepare("SELECT parent_id FROM transcript_event_identities WHERE seq=600").get(),
    ).toEqual({ parent_id: "event-598" });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    db.close();
  }
});

it("requires consistent synthetic metadata, a fresh output and supported cohort bounds", () => {
  const { filename, receipt, results, generate, refuse } = fixture();
  expect(generate(["--longest-session-rows", "50001"], 2).stderr).toContain(
    "--longest-session-rows",
  );
  expect(generate(["--activity-epoch-ms", "9007199254740992"], 2).stderr).toContain(
    "--activity-epoch-ms",
  );
  expect(generate(["--unknown"], 2).stderr).toContain("--unknown");
  expect(generate(["--rows", "1__000"], 2).stderr).toContain("--rows");
  expect(existsSync(filename)).toBe(false);
  generate();
  const original = readFileSync(filename);
  expect(generate([], 1).stderr).toContain("report already exists");
  expect(refuse(["--cohorts", "16"])).toContain("--cohorts");
  expect(refuse()).toContain("synthetic 10M");
  writeFileSync(receipt, JSON.stringify({ name: "sample", rows: 10_000_000 }));
  expect(refuse()).toContain("ten million indexed");
  expect(existsSync(results)).toBe(false);
  expect(readFileSync(filename).equals(original)).toBe(true);
});

it.skipIf(process.platform === "win32")(
  "rejects file/.. before macOS realpath collapses it",
  () => {
    const { cwd, results, generate } = fixture();
    const marker = path.join(cwd, "marker");
    writeFileSync(marker, "preserve");
    expect(generate(["--output", `${marker}/../.local/results`], 1).stderr).toContain("ENOTDIR");
    expect(existsSync(results)).toBe(false);
    expect(readFileSync(marker, "utf8")).toBe("preserve");
  },
);

it("keeps the foreground preparation under the physical .local directory", () => {
  const { cwd, filename, results, generate, refuse } = fixture();
  const outside = path.join(cwd, "outside");
  mkdirSync(outside);
  symlinkSync(outside, path.join(cwd, ".local"), process.platform === "win32" ? "junction" : "dir");
  generate();
  const original = readFileSync(filename);
  expect(refuse()).toContain("under .local");
  expect(existsSync(results)).toBe(false);
  expect(readFileSync(filename).equals(original)).toBe(true);
});

it.skipIf(process.platform === "win32")(
  "resolves existing links before creating output parents",
  () => {
    const { cwd, filename, receipt, generate, refuse } = fixture();
    const local = path.join(cwd, ".local");
    const nested = path.join(local, "nested");
    mkdirSync(nested, { recursive: true });
    const link = path.join(cwd, "alias");
    symlinkSync(nested, link);
    generate(["--output", `${link}/../fixture dir`, "--rows", "7_6_1"]);
    expect(existsSync(filename)).toBe(true);
    expect(existsSync(path.join(cwd, "fixture dir"))).toBe(false);
    writeFileSync(receipt, JSON.stringify({ name: "sample", rows: 10_000_000 }));
    expect(refuse(["--output", `${link}/results`])).toContain("ten million indexed");
  },
);
