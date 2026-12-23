import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { brotliCompressSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { readJson, runProcess, writeJson } from "./upgrade-survivor-shard.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const node = resolveTestNodeExecPath();
const helper = resolve("scripts/e2e/lib/upgrade-survivor/backup-rollback.mjs");
const runner = resolve("scripts/e2e/lib/upgrade-survivor/run.sh");
const transcriptRelative = "agents/main/sessions/upgrade-restored-index-history.jsonl";
const agentRelative = "agents/main/agent/openclaw-agent.sqlite";
const legacyRelative = "agents/ops/sessions/sessions.json";
function expectSuccess(result: ReturnType<typeof runProcess>) {
  expect(result.status, result.stderr).toBe(0);
}

const browserWarning = {
  checkId: "core/doctor/browser",
  severity: "warning",
  message:
    "Legacy Browser Relay Authentication is enabled (browser.extensionRelay.allowLegacyAuth=true).",
};
const cronWarning = {
  checkId: "core/doctor/cron-inference-accounts",
  severity: "warning",
  message: "Review the automation owner.",
};

it.skipIf(process.platform === "win32").each([
  { label: "clean", findings: [], code: 0, accepted: true },
  { label: "legacy browser", findings: [browserWarning], code: 1, accepted: true },
  {
    label: "unrelated warning",
    findings: [browserWarning, { ...cronWarning, message: "different" }],
    code: 1,
    accepted: false,
  },
  {
    label: "unresolved model check",
    findings: [
      browserWarning,
      cronWarning,
      { checkId: "core/doctor/model-references", severity: "error" },
    ],
    code: 1,
    accepted: false,
  },
  {
    label: "error disguised as expected warning",
    findings: [browserWarning, { ...cronWarning, severity: "error" }],
    code: 1,
    accepted: false,
  },
  { label: "wrong exit", findings: [browserWarning, cronWarning], code: 2, accepted: false },
  {
    label: "duplicate warning",
    findings: [browserWarning, browserWarning],
    code: 1,
    accepted: false,
  },
])("checks the legacy Doctor gate for $label", ({ findings, code, accepted }) => {
  const root = tempDirs.make("legacy-doctor-lint-");
  writeJson(join(root, "fixture-report.json"), { ok: code === 0, checksRun: 15, findings });
  writeJson(join(root, "status.json"), { gateway: { version: "2026.12.2" } });
  const source = readFileSync(runner, "utf8");
  const doctorGate = source.slice(
    source.indexOf("assert_legacy_operator_doctor_clean() {"),
    source.indexOf("probe_legacy_operator_migration() {"),
  );
  const result = runProcess(
    "/bin/bash",
    [
      "-c",
      `set -euo pipefail
ARTIFACT_ROOT="$1"
STATUS_JSON="$ARTIFACT_ROOT/status.json"
COMMAND_TIMEOUT=1
baseline_version=2026.12.1
candidate_version=2026.12.2
doctor_exit="$2"
openclaw_e2e_maybe_timeout() { cat "$ARTIFACT_ROOT/fixture-report.json"; return "$doctor_exit"; }
${doctorGate}
assert_legacy_operator_doctor_clean
`,
      "fixture",
      root,
      String(code),
    ],
    { ...process.env, PATH: `${dirname(node)}:${process.env.PATH}` },
    5000,
  );
  expect(result.status, result.stderr).toBe(accepted ? 0 : 1);
  expect(accepted ? result.stdout : result.stderr).toContain(
    accepted
      ? "Gateway serves candidate"
      : "Doctor reported an unexpected exit/payload combination",
  );
});

const baselineProgram = String.raw`
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
const controls = JSON.parse(fs.readFileSync(new URL("../controls.json", import.meta.url), "utf8"));
const args = process.argv.slice(2);
fs.appendFileSync(controls.events, JSON.stringify({ args, state: process.env.OPENCLAW_STATE_DIR, config: process.env.OPENCLAW_CONFIG_PATH }) + "\n");
const archiveRoot = "synthetic-backup";
const stateAsset = archiveRoot + "/payload/operator-state";
const isCreate = args[0] === "backup" && args[1] === "create";
if (!isCreate) assert.notEqual(process.env.OPENCLAW_STATE_DIR, controls.source);
let result;
if (isCreate) {
  const archive = args[4];
  assert.deepEqual(args, ["backup", "create", "--verify", "--output", archive, "--json"]);
  assert.equal(process.env.OPENCLAW_STATE_DIR, controls.source);
  const snapshot = path.join(path.dirname(archive), "snapshot");
  fs.mkdirSync(path.join(snapshot, stateAsset), { recursive: true });
  fs.cpSync(controls.source, path.join(snapshot, stateAsset), { recursive: true });
  if (controls.mode === "embed-trajectory") {
    const file = path.join(snapshot, stateAsset, controls.agentRelative);
    fs.rmSync(file + ".trajectories", { recursive: true });
    using db = new DatabaseSync(file);
    const utf8 = db.prepare("PRAGMA encoding").get().encoding === "UTF-8";
    db.exec("DELETE FROM trajectory_runtime_events WHERE session_id = 'session-one'");
    for (let seq = 1; seq <= 7; seq++) {
      const compressed = utf8 && seq === 7;
      const line = JSON.stringify({ seq });
      db.prepare("INSERT INTO trajectory_runtime_events VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run("session-one", seq, "run", seq, compressed ? "" : line, compressed ? (await import("node:zlib")).brotliCompressSync(line) : null, compressed ? "br" : null, utf8 ? line.length : null);
    }
  }
  if (controls.transcriptRelative && controls.mode !== "retained-transcript") {
    fs.unlinkSync(path.join(snapshot, stateAsset, controls.transcriptRelative));
  }
  if (controls.mode === "omit-unrelated") fs.unlinkSync(path.join(snapshot, stateAsset, "agents/main/sessions/unrelated.jsonl"));
  execFileSync("tar", ["-czf", archive, "-C", snapshot, archiveRoot]);
  result = { verified: true, dryRun: false, archivePath: archive, archiveRoot, skippedVolatileCount: controls.transcriptRelative && controls.mode !== "zero-omission" ? 1 : 0,
    assets: [{ kind: "state", sourcePath: controls.source, archivePath: controls.mode === "path-escape" ? "../outside" : stateAsset }] };
} else if (args[0] === "backup" && args[1] === "restore") {
  const archive = args[2];
  const target = args[4];
  assert.deepEqual(args, ["backup", "restore", archive, "--target", target, "--json"]);
  assert(!fs.existsSync(process.env.OPENCLAW_STATE_DIR));
  const state = path.join(target, stateAsset);
  fs.mkdirSync(target, { recursive: true });
  execFileSync("tar", ["-xzf", archive, "-C", target]);
  if (controls.mode === "lost-transcript") fs.unlinkSync(path.join(state, controls.transcriptRelative));
  using db = new DatabaseSync(path.join(state, controls.agentRelative));
  if (controls.mode === "changed-trajectory") db.exec("UPDATE trajectory_runtime_events SET event_json = '{}' WHERE seq = 1");
  if (controls.mode === "changed-session") db.exec("UPDATE session_nodes SET current_session_id = 'different-session'");
  if (controls.mode === "missing-legacy") fs.unlinkSync(path.join(state, controls.legacyRelative));
  result = { ok: true, archivePath: archive, targetPath: target, archiveRoot };
} else {
  const database = args[2];
  using db = new DatabaseSync(database);
  if (args[0] === "database") {
    assert.deepEqual(args, ["database", "preflight-agent", database, "--agent-id", "main", "--json"]);
    assert(!database.startsWith(controls.source + path.sep));
    const foundVersion = db.prepare("PRAGMA user_version").get().user_version;
    if (controls.mode === "mutating-preflight") db.exec("DELETE FROM session_nodes");
    result = { schema: "openclaw.agent-schema-preflight.v1", databasePath: database, agentId: "main", status: "exact",
      foundVersion, targetVersion: controls.mode === "wrong-preflight" ? 21 : 19, requiresWrite: false, issues: [] };
  } else {
    assert.deepEqual(args, ["sessions", "--store", database, "--agent", "main", "--limit", "all", "--json"]);
    assert.deepEqual(JSON.parse(fs.readFileSync(process.env.OPENCLAW_CONFIG_PATH, "utf8")), {
      agents: { ownership: "explicit", entries: { main: {}, ops: {} } },
    });
    if (controls.mode === "consumer-failure") process.exit(1);
    const sessions = db.prepare("SELECT session_key AS key, current_session_id AS sessionId FROM session_nodes ORDER BY session_key").all();
    if (controls.mode === "missing-consumer-session") sessions.pop();
    if (controls.mode === "wrong-consumer-key") sessions[0].key = "agent:main:wrong";
    if (controls.mode === "mutating-consumer") db.exec("DELETE FROM transcript_events");
    result = { path: controls.mode === "wrong-consumer-path" ? controls.source : database,
      count: sessions.length, totalCount: sessions.length, limitApplied: null, hasMore: false, sessions };
  }
}
process.stdout.write(JSON.stringify(result));
`;

function fixture(withTranscript = false, utf16 = false) {
  const root = tempDirs.make("survivor-backup-rollback-");
  const state = join(root, "source");
  const runtimeRoot = join(root, "runtime");
  const packageRoot = join(runtimeRoot, "baseline-prefix", "lib", "node_modules", "openclaw");
  const entry = join(packageRoot, "dist", "index.mjs");
  const artifactRoot = join(root, "artifacts");
  mkdirSync(dirname(entry), { recursive: true });
  mkdirSync(artifactRoot);
  for (const relative of [dirname(agentRelative), dirname(legacyRelative), "state"]) {
    mkdirSync(join(state, relative), { recursive: true });
  }
  writeJson(join(state, legacyRelative), { "agent:ops:main": { sessionId: "legacy-session" } });
  const agent = new DatabaseSync(join(state, agentRelative));
  if (utf16) {
    agent.exec("PRAGMA encoding = 'UTF-16le'");
  }
  agent.exec(`
    PRAGMA user_version = 19;
    CREATE TABLE schema_meta (meta_key TEXT PRIMARY KEY, role TEXT, schema_version INTEGER, agent_id TEXT);
    INSERT INTO schema_meta VALUES ('primary', 'agent', 19, 'main');
    CREATE TABLE session_nodes (session_key TEXT PRIMARY KEY, current_session_id TEXT, entry_json TEXT);
    INSERT INTO session_nodes VALUES ('agent:main:main', 'session-one', '{"sessionId":"session-one","label":"original"}');
    CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT, PRIMARY KEY(session_id, seq));
    INSERT INTO transcript_events VALUES ('session-one', 1, '{"id":"user-one","text":"hello"}');
    INSERT INTO transcript_events VALUES ('session-one', 2, '{"id":"assistant-one","text":"hello back"}');
  `);
  if (withTranscript) {
    const history = [
      { type: "session", id: "upgrade-restored-index-history", version: 3 },
      { type: "message", id: "retained", message: { role: "user", content: "history" } },
    ];
    mkdirSync(dirname(join(state, transcriptRelative)), { recursive: true });
    writeFileSync(
      join(state, transcriptRelative),
      history.map((event) => JSON.stringify(event)).join("\n") + "\n",
    );
    history.forEach((event, seq) =>
      agent
        .prepare("INSERT INTO transcript_events VALUES (?, ?, ?)")
        .run("upgrade-restored-index-history", seq, JSON.stringify(event)),
    );
  }
  agent.close();
  using shared = new DatabaseSync(join(state, "state", "openclaw.sqlite"));
  shared.exec("PRAGMA user_version = 16");
  writeJson(join(packageRoot, "package.json"), {
    name: "openclaw",
    version: "2026.9.4",
    openclaw: { schemaVersions: { agent: 19, state: 16 } },
  });
  writeFileSync(entry, baselineProgram);
  const events = join(root, "events.jsonl");
  const controlsFile = join(packageRoot, "controls.json");
  const controls = {
    source: state,
    agentRelative,
    legacyRelative,
    events,
    ...(withTranscript ? { transcriptRelative } : {}),
  };
  writeJson(controlsFile, controls);
  const beforeFile = join(artifactRoot, "schema-before.json");
  const afterFile = join(artifactRoot, "schema-after.json");
  const resultFile = join(artifactRoot, "backup-rollback.json");
  const fileEvidence = (kind: string, relative: string) => ({
    kind,
    relative,
    sha256: createHash("sha256")
      .update(readFileSync(join(state, relative)))
      .digest("hex"),
  });
  const schema = {
    baselineVersion: "2026.9.4",
    candidateVersion: "2026.9.5",
    stateDir: state,
    candidateSchemaVersions: { agent: 21, state: 17 },
    databases: [
      { kind: "state", relative: "state/openclaw.sqlite", userVersion: 16, contentVersion: 16 },
      { kind: "agent", relative: agentRelative, userVersion: 19, contentVersion: 19 },
    ],
    agents: [
      {
        agentId: "main",
        databaseRelative: agentRelative,
        files: withTranscript ? [fileEvidence("transcript", transcriptRelative)] : [],
      },
      {
        agentId: "ops",
        databaseRelative: "agents/ops/agent/openclaw-agent.sqlite",
        files: [fileEvidence("legacy-store", legacyRelative)],
      },
    ],
  };
  writeJson(beforeFile, schema);
  writeJson(afterFile, {
    ...schema,
    databases: schema.databases.map((database) =>
      Object.assign({}, database, {
        userVersion: database.kind === "agent" ? 21 : 17,
        contentVersion: database.kind === "agent" ? 21 : 17,
      }),
    ),
  });
  const run = (...args: string[]) =>
    runProcess(node, [helper, ...args], { ...process.env, OPENCLAW_STATE_DIR: state }, 15_000);
  const capture = () => run("capture", beforeFile, packageRoot, entry, runtimeRoot, resultFile);
  return {
    state,
    packageRoot,
    entry,
    resultFile,
    afterFile,
    beforeFile,
    events,
    mode: (mode: string) => writeJson(controlsFile, { ...controls, mode }),
    capture,
    captured: () => expectSuccess(capture()),
    verify: () => run("verify", resultFile, afterFile),
    run,
  };
}

it.each(["intact", "damaged", "utf16", "overlap", "partial", "deleted"])(
  "checks embedded trajectory events (%s)",
  (scenario) => {
    const f = fixture(false, scenario === "utf16");
    const file = join(f.state, agentRelative);
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE session_windows (session_id TEXT PRIMARY KEY);
    INSERT INTO session_windows VALUES ('session-one');
    CREATE TABLE trajectory_runtime_events (session_id TEXT, seq INTEGER, run_id TEXT, created_at INTEGER, event_json TEXT, event_payload BLOB, event_codec TEXT, event_utf8_bytes INTEGER);`);
    if (scenario === "overlap") {
      db.exec(`INSERT INTO trajectory_runtime_events VALUES ('session-one', 1, 'run', 1, '{"seq":1}', NULL, NULL, 9);
      INSERT INTO trajectory_runtime_events VALUES ('other', 1, 'run', 1, '{}', NULL, NULL, 2);`);
    }
    db.close();
    mkdirSync(file + ".trajectories");
    mkdirSync(join(file + ".trajectories", "a".repeat(64) + ".log"));
    const name = createHash("sha256").update("session-one").digest("hex") + ".log";
    const lines = [JSON.stringify({ sessionId: "session-one" })];
    for (let seq = 1; seq <= 7; seq++) {
      const line = JSON.stringify({ seq });
      const meta = {
        seq,
        runId: "run",
        at: seq,
        observed: seq,
        bytes: line.length + 1,
        compressed: seq === 7 ? "br" : undefined,
      };
      const payload =
        seq === 7
          ? brotliCompressSync(line)
              .toString("latin1")
              .replaceAll("~", "~~")
              .replaceAll("\n", "~n")
              .replaceAll("\x1e", "~r")
          : line;
      lines.push(JSON.stringify(meta) + "\t" + payload);
    }
    const tail = scenario === "partial" ? "unfinished append" : "";
    writeFileSync(join(file + ".trajectories", name), lines.join("\x1e") + "\n" + tail, "latin1");
    if (scenario === "deleted") {
      const stale = createHash("sha256").update("deleted").digest("hex") + ".log";
      writeFileSync(
        join(file + ".trajectories", stale),
        JSON.stringify({ sessionId: "deleted" }) + "\x1e" + lines[1] + "\n",
      );
    }
    const damaged = scenario === "damaged";
    f.mode("embed-trajectory");
    f.captured();
    if (damaged) {
      f.mode("changed-trajectory");
    }
    const result = f.verify();
    if (damaged) {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("restored baseline inventory differs");
    } else {
      expectSuccess(result);
    }
  },
);

it.each([false, true])("restores history/schema (raw omitted=%s)", (withTranscript) => {
  const f = fixture(withTranscript);
  f.captured();
  const before = readJson(f.resultFile);
  expect(before.status).toBe("captured");
  expectSuccess(f.verify());
  const proof = readJson(f.resultFile);
  expect(proof).toMatchObject({
    status: "passed",
    baselineVersion: "2026.9.4",
    candidateVersion: "2026.9.5",
    preflights: [{ agentId: "main", status: "exact", foundVersion: 19, targetVersion: 19 }],
    sessionReads: [{ agentId: "main", count: 1 }],
  });
  expect(proof.restoredStateDir).toContain(join("synthetic-backup", "payload", "operator-state"));
  expect(proof.before).toEqual(before.before);
  if (withTranscript) {
    expect(before.backupCreate.skippedVolatileCount).toBe(1);
    expect(before.omittedRawTranscripts).toMatchObject([
      {
        relative: transcriptRelative,
        canonicalEventCount: 2,
        reason: "published-2026.9.4-volatile-transcript",
      },
    ]);
    expect(proof.rawTranscriptRestoration).toBe("unsupported-by-published-backup");
  }
  expect(proof.before.databases).toContainEqual({
    kind: "agent",
    relative: "agents/ops/agent/openclaw-agent.sqlite",
    agentId: "ops",
    present: false,
  });
  const commands = readFileSync(f.events, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(commands.map((command) => command.args.slice(0, 2))).toEqual([
    ["backup", "create"],
    ["backup", "restore"],
    ["database", "preflight-agent"],
    ["sessions", "--store"],
  ]);
  expect(commands[0].state).toBe(f.state);
  expect(commands[1].state).toBe(commands[2].state);
  expect(commands[2].state).toBe(commands[3].state);
  expect(commands[1].state).not.toBe(f.state);
  using source = new DatabaseSync(join(f.state, agentRelative), { readOnly: true });
  expect(source.prepare("PRAGMA user_version").get()?.user_version).toBe(19);
  expect(source.prepare("SELECT COUNT(*) AS count FROM transcript_events").get()?.count).toBe(
    withTranscript ? 4 : 2,
  );
});

it.each([
  "zero-omission",
  "changed-history",
  "unqualified-path",
  "unqualified-kind",
  "unqualified-baseline",
])("refuses volatile omission without %s qualification", (mode) => {
  const f = fixture(true);
  if (mode === "zero-omission") {
    f.mode(mode);
  }
  if (mode === "changed-history") {
    using db = new DatabaseSync(join(f.state, agentRelative));
    db.exec(
      "UPDATE transcript_events SET event_json = '{}' WHERE session_id = 'upgrade-restored-index-history' AND seq = 1",
    );
  }
  if (mode.startsWith("unqualified")) {
    const schema = readJson(f.beforeFile);
    if (mode === "unqualified-kind") {
      schema.agents[0].files[0].kind = "legacy-store";
    }
    if (mode === "unqualified-path") {
      const file = schema.agents[0].files[0];
      file.relative = "agents/main/sessions/unrelated.jsonl";
      writeFileSync(join(f.state, file.relative), readFileSync(join(f.state, transcriptRelative)));
      f.mode("omit-unrelated");
    }
    if (mode === "unqualified-baseline") {
      schema.baselineVersion = "2026.9.5";
      const manifest = readJson(join(f.packageRoot, "package.json"));
      writeJson(join(f.packageRoot, "package.json"), { ...manifest, version: "2026.9.5" });
    }
    writeJson(f.beforeFile, schema);
  }
  const result = f.capture();
  expect(result.status, result.stderr).toBe(1);
});

it.each([
  ["lost-transcript", "ENOENT"],
  ["changed-session", "restored baseline inventory differs"],
  ["missing-legacy", "ENOENT"],
  ["wrong-preflight", "preflight ran with the wrong baseline target"],
  ["mutating-preflight", "baseline preflight mutated restored history"],
  ["missing-consumer-session", "baseline session consumer lost sessions"],
  ["wrong-consumer-key", "baseline session consumer returned different identities"],
  ["wrong-consumer-path", "baseline session consumer read the wrong store"],
  ["mutating-consumer", "baseline session consumer mutated restored history"],
  ["consumer-failure", "baseline sessions --store failed"],
])("rejects %s instead of reporting a successful rollback", (mode, message) => {
  const f = fixture(mode === "lost-transcript");
  if (mode === "lost-transcript") {
    f.mode("retained-transcript");
  }
  f.captured();
  if (mode === "lost-transcript") {
    expect(readJson(f.resultFile).omittedRawTranscripts).toEqual([]);
  }
  f.mode(mode);
  const result = f.verify();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(message);
  expect(readJson(f.resultFile).status).not.toBe("passed");
});

it.each(["archive", "runtime", "candidate-evidence"])(
  "rejects changed %s before restore",
  (changed) => {
    const f = fixture();
    f.captured();
    if (changed === "archive") {
      writeFileSync(readJson(f.resultFile).archive.path, "replacement");
    }
    if (changed === "runtime") {
      writeFileSync(f.entry, "throw new Error('wrong runtime');");
    }
    if (changed === "candidate-evidence") {
      writeJson(f.afterFile, { ...readJson(f.afterFile), databases: [] });
    }
    const result = f.verify();
    expect(result.status).toBe(1);
    expect(readFileSync(f.events, "utf8").trim().split("\n")).toHaveLength(1);
  },
);

it("rejects an escaping state asset during capture", () => {
  const f = fixture();
  f.mode("path-escape");
  const result = f.capture();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("inventory path escaped its root");
});

it("records pre-9.4 baselines as not applicable without launching a baseline runtime", () => {
  const version = "2026.9.4-beta.1";
  const f = fixture();
  const result = f.run("eligibility", version, f.resultFile);
  expectSuccess(result);
  expect(readJson(f.resultFile)).toMatchObject({
    status: "not-applicable",
    baselineVersion: version,
  });
  expect(f.verify().status).toBe(0);
  expect(existsSync(f.events)).toBe(false);
});

it.skipIf(process.platform === "win32").each([
  { baselineVersion: "2026.9.4", fail: false },
  { baselineVersion: "2026.9.4", fail: true },
  { baselineVersion: "2026.9.2", fail: false },
  { baselineVersion: "2026.10.5", fail: false },
  { baselineVersion: "2026.10.5", fail: true },
  { baselineVersion: "2026.10.7", fail: false },
  { baselineVersion: "2026.10.7", fail: true },
  { baselineVersion: "2026.10.8", fail: false },
  { baselineVersion: "2026.10.8", fail: true },
])("orders $baselineVersion rollback, propagates failure=$fail", ({ baselineVersion, fail }) => {
  const root = tempDirs.make("survivor-rollback-order-");
  const prelude = join(root, "bash-env");
  writeFileSync(
    prelude,
    `install_fixture_phases() {
  trap - DEBUG
  start_formerly_bundled_doctor() { phase formerly-bundled-doctor :; }
  join_formerly_bundled_doctor() { printf 'formerly-bundled-doctor-joined\\n' >>"$HOME/events"; }
  phase() {
    CURRENT_PHASE="$1"
    printf '%s\\n' "$CURRENT_PHASE" >>"$HOME/events"
    case "$CURRENT_PHASE" in
      install-baseline) baseline_version="$FIXTURE_BASELINE_VERSION" ;;
      update-candidate) candidate_version="2026.9.5"; installed_version="2026.9.5"; last_update_restart_route="" ;;
      verify-backup-rollback)
        if [ "$FIXTURE_FAIL" = "1" ]; then return 43; fi
        printf '{"status":"passed","baselineVersion":"%s"}\\n' "$baseline_version" >"$ARTIFACT_ROOT/backup-rollback.json"
        ;;
    esac
  }
}
trap 'case "$BASH_COMMAND" in "phase "*) install_fixture_phases ;; esac' DEBUG
`,
  );
  const summaryFile = join(root, "artifacts", "summary.json");
  const result = runProcess(
    "bash",
    [runner],
    {
      PATH: `${dirname(node)}:/usr/bin:/bin`,
      HOME: root,
      USERPROFILE: root,
      OPENCLAW_HOME: root,
      OPENCLAW_STATE_DIR: join(root, "state"),
      OPENCLAW_CONFIG_PATH: join(root, "state", "openclaw.json"),
      OPENCLAW_UPGRADE_SURVIVOR_RUNTIME_ROOT: join(root, "runtime"),
      OPENCLAW_UPGRADE_SURVIVOR_SUMMARY_JSON: summaryFile,
      OPENCLAW_UPGRADE_SURVIVOR_BASELINE: `openclaw@${baselineVersion}`,
      OPENCLAW_UPGRADE_SURVIVOR_SCENARIO: "legacy-operator-state",
      BASH_ENV: prelude,
      FIXTURE_FAIL: fail ? "1" : "0",
      FIXTURE_BASELINE_VERSION: baselineVersion,
    },
    15_000,
  );
  const phases = readFileSync(join(root, "events"), "utf8").trim().split("\n");
  const before = (first: string, second: string) =>
    expect(phases.indexOf(first), `${first} before ${second}`).toBeLessThan(phases.indexOf(second));
  before("seed-legacy-operator-gateway", "capture-backup-rollback");
  before("capture-backup-rollback", "seed-formerly-bundled-plugin");
  before("capture-backup-rollback", "update-candidate");
  before("assert-candidate-schemas", "verify-backup-rollback");
  before("legacy-operator-doctor-clean", "verify-backup-rollback");
  before("legacy-operator-doctor-clean", "formerly-bundled-doctor-joined");
  before("formerly-bundled-doctor-joined", "verify-backup-rollback");
  if (fail) {
    expect(phases.at(-1)).toBe("verify-backup-rollback");
    expect(phases).not.toContain("assert-restored-index-rollback");
  } else if (["2026.10.5", "2026.10.7", "2026.10.8"].includes(baselineVersion)) {
    expect(phases.slice(-2)).toEqual(["verify-backup-rollback", "verify-native-plugin-ui-opt-out"]);
  } else if (baselineVersion === "2026.9.4") {
    expect(phases.slice(-2)).toEqual(["verify-backup-rollback", "assert-restored-index-rollback"]);
  } else {
    expect(phases.slice(-2)).toEqual(["verify-backup-rollback", "verify-sole-plugin-policy"]);
  }
  expect(phases.includes("verify-native-plugin-ui-opt-out")).toBe(
    ["2026.10.5", "2026.10.7", "2026.10.8"].includes(baselineVersion) && !fail,
  );
  expect(phases.includes("capture-sole-plugin-policy")).toBe(baselineVersion === "2026.9.2");
  expect(result.status, result.stderr).toBe(fail ? 43 : 0);
  expect(readJson(summaryFile)).toMatchObject({
    status: fail ? "failed" : "passed",
    installedVersion: "2026.9.5",
    ...(fail
      ? { failure: { phase: "verify-backup-rollback" } }
      : { backupRollback: { status: "passed" } }),
  });
});
