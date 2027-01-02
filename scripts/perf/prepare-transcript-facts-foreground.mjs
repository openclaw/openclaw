import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { resolveFixturePath } from "./fixture-path.mts";
import {
  elapsed,
  eventsEach,
  integer,
  openFixture,
  prepareForegroundSession,
  report,
  requireOption,
  runFixture,
} from "./transcript-facts-fixture.mts";

const sessions = 160;
const firstSession = 20_000;

function checkLocal(filename) {
  const root = path.resolve(".local");
  assert(
    filename === root || filename.startsWith(root + path.sep),
    "Use a synthetic fixture and output under .local",
  );
}

runFixture("prepare-transcript-facts-foreground", () => {
  const { values } = parseArgs({
    options: {
      fixture: { type: "string" },
      output: { type: "string" },
      cohorts: { type: "string", default: "1" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(
      "Prepare disjoint cohorts in a synthetic 10M fixture under .local.\n--fixture <file> --output <new directory> [--cohorts 1..15]",
    );
    return;
  }
  requireOption(values.fixture && values.output, "Specify --fixture and --output");
  const count = integer("cohorts", values.cohorts, Number.MIN_SAFE_INTEGER);
  assert(count >= 1 && count <= 15, "--cohorts must be between 1 and 15");
  assert(lstatSync(values.fixture).isFile(), "Expected a regular fixture file");
  const filename = realpathSync.native(values.fixture);
  checkLocal(filename);
  const { dir, name } = path.parse(filename);
  const meta = JSON.parse(readFileSync(path.join(dir, name + "-fixture.json"), "utf8"));
  assert(
    meta.name === name && Number.isSafeInteger(meta.rows) && meta.rows >= 10_000_000,
    "Expected a synthetic 10M fixture report",
  );
  const output = resolveFixturePath(values.output);
  checkLocal(output);
  const prefix = path.join(output, "foreground-prepare");
  assert(!lstatSync(prefix + ".json", { throwIfNoEntry: false }), "Use a fresh output directory");
  openFixture(filename, (db) => {
    assert(
      db
        .prepare(
          "SELECT 1 FROM schema_meta WHERE meta_key='primary' AND role='agent' AND app_version='synthetic'",
        )
        .get(),
      "Expected a synthetic agent database",
    );
    const { rows } = db
      .prepare("SELECT SUM(active_event_count) AS rows FROM session_transcript_index_state")
      .get();
    assert(rows >= 10_000_000, "Expected at least ten million indexed synthetic events");
    const prepare = prepareForegroundSession(db);
    mkdirSync(output, { recursive: true });
    writeFileSync(prefix + ".pid", String(process.pid), { flag: "wx" });
    db.exec("PRAGMA journal_mode=WAL");
    const started = performance.now();
    const cohorts = [];
    for (let arm = 0; arm < count; arm++) {
      const first = firstSession + arm * sessions;
      for (let n = first; n < first + sessions; n++) {
        prepare(`synthetic-${n}`);
      }
      const cohort = {
        arm,
        first,
        sessions,
        eventsEach,
        elapsedSeconds: elapsed(started),
        load: loadavg(),
      };
      cohorts.push(cohort);
      console.log(JSON.stringify(cohort));
    }
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const { activeRows } = db
      .prepare("SELECT SUM(active_event_count) AS activeRows FROM session_transcript_index_state")
      .get();
    report(prefix + ".json", {
      cohorts,
      activeRows,
      fileBytes: statSync(filename).size,
      elapsedSeconds: elapsed(started),
    });
  });
});
