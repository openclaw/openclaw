import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { writeFixtureJson } from "../cli/cli-fixtures.test-support.js";
import { appendTranscriptEventsInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-store.js";
import * as packageRoot from "../infra/openclaw-root.js";
import * as integrityWorker from "../infra/sqlite-integrity-worker.js";
import { resolveUpdateCaptureRoot } from "../infra/update-capture-paths.js";
import { resolveManagedUpdateLeaseDatabasePath } from "../infra/update-managed-service-handoff-lease.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { ReadOnlySqliteTranscriptReader } from "./doctor-session-sqlite-transcript-readers.js";
import { doctorCommand } from "./doctor.js";

const dirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    cleanup();
  }),
);

/** A disposable unmocked install whose `repair` runs `openclaw doctor --fix` and expects exit 0. */
async function healthyDoctorInstall() {
  const root = await fs.realpath(dirs.make("doctor-capture-repeat-"));
  const state = path.join(root, "state");
  const temporary = path.join(root, "tmp");
  await fs.mkdir(state);
  await fs.mkdir(temporary);
  const config = path.join(state, "openclaw.json");
  for (const [key, value] of Object.entries({
    HOME: root,
    USERPROFILE: root,
    OPENCLAW_HOME: root,
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_CONFIG_PATH: config,
    TMPDIR: temporary,
    TMP: temporary,
    TEMP: temporary,
    XDG_CACHE_HOME: path.join(root, "cache"),
    OPENCLAW_PROFILE: undefined,
    OPENCLAW_AGENT_DIR: undefined,
    PI_CODING_AGENT_DIR: undefined,
    OPENCLAW_UPDATE_IN_PROGRESS: undefined,
    OPENCLAW_UPDATE_RUN_ID: undefined,
    OPENCLAW_GATEWAY_STARTUP_TRACE: undefined,
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
    OPENCLAW_SERVICE_REPAIR_POLICY: "external",
  })) {
    vi.stubEnv(key, value);
  }
  expect(resolveManagedUpdateLeaseDatabasePath().startsWith(`${temporary}${path.sep}`)).toBe(true);
  // The install root is disposable too: Doctor may repair source-install artifacts.
  vi.spyOn(packageRoot, "resolveOpenClawPackageRoot").mockResolvedValue(root);
  await writeFixtureJson(path.join(root, "package.json"), {
    name: "openclaw",
    version: "2026.10.22",
  });
  await fs.mkdir(path.join(root, "workspace"));
  await writeFixtureJson(config, {
    gateway: { mode: "local", port: 1, auth: { mode: "token", token: "synthetic-doctor-token" } },
    agents: { defaults: { workspace: path.join(root, "workspace") } },
    memory: { search: { enabled: false, rememberAcrossConversations: false } },
    plugins: { enabled: false },
  });
  const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
  const repair = async () => {
    await doctorCommand(runtime, { repair: true, nonInteractive: true, json: true });
    await closeOpenClawStateDatabaseAsync();
    expect(
      runtime.exit.mock.calls.every(([code]) => code === 0),
      runtime.log.mock.calls.flat().join("\n"),
    ).toBe(true);
  };
  return { state, config, repair };
}

// Five unmocked Doctor repairs is the floor: a fresh install converges on the
// second repair (the ACP replay repair marker), then reuse needs two healthy
// runs and one real change. Each repair spawns ~20 SQLite/update child processes
// and ~10 worker threads: ~12 s locally, ~30 s on a loaded CI Node shard, so
// the default 120 s test timeout cannot hold them.

it("reuses one original across repeated healthy Doctor repairs and keeps only the capture of a real change", async () => {
  const { state, config, repair } = await healthyDoctorInstall();
  // Finish first-install migrations (including the one-time ACP repair marker)
  // before measuring unchanged healthy runs. No repair/capture owner is mocked.
  await repair();
  await repair();
  const captureRoot = resolveUpdateCaptureRoot(state);
  await fs.rm(captureRoot, { recursive: true, force: true });
  const captures = async () =>
    (await fs.readdir(captureRoot)).filter((name) => name.startsWith("doctor-"));
  const databasePath = path.join(state, "state", "openclaw.sqlite");
  const healthyDatabase = await fs.readFile(databasePath);
  for (let run = 1; run <= 2; run++) {
    await repair();
    expect.soft(await captures(), `healthy repair ${run}`).toHaveLength(1);
    expect
      .soft(
        (await fs.readFile(databasePath)).equals(healthyDatabase),
        `healthy repair ${run} leaves SQLite unchanged`,
      )
      .toBe(true);
  }
  const before = await captures();
  const cfg = JSON.parse(await fs.readFile(config, "utf8"));
  cfg.gateway.port = 2;
  await writeFixtureJson(config, cfg);
  await repair();
  // The changed state gets a fresh original, which replaces the reused one.
  const after = await captures();
  expect(after).toHaveLength(1);
  expect(after).not.toEqual(before);
}, 300_000);

it("reads a healthy agent database once per repair unless the startup trace asks for pending decisions", async () => {
  const { repair } = await healthyDoctorInstall();
  await repair();
  // The Gateway creates the agent database on first use and leaves it closed when stopped.
  const options = { agentId: "main" };
  const agentDatabase = openOpenClawAgentDatabase(options).path;
  runOpenClawAgentWriteTransaction((writer) => {
    appendTranscriptEventsInTransaction(
      writer,
      { ...options, sessionId: "kept-session", sessionKey: "agent:main:kept-session" },
      [{ type: "session", version: 3, id: "kept-session", timestamp: "2026-04-25T00:00:00Z" }],
    );
  }, options);
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  await repair();
  await repair();
  const checks = vi.spyOn(integrityWorker, "assertSqliteIntegrityInWorker");
  const scans = vi.spyOn(ReadOnlySqliteTranscriptReader.prototype, "labelRepairSnapshot");
  const reads = () => [
    checks.mock.calls.filter(([pathname]) => pathname === agentDatabase).length,
    scans.mock.calls.length,
  ];
  await repair();
  expect(reads()).toEqual([1, 1]);
  // Tracing a run evaluates the decisions again, so the trace still shows them.
  checks.mockClear();
  scans.mockClear();
  vi.stubEnv("OPENCLAW_GATEWAY_STARTUP_TRACE", "1");
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  await repair();
  const traced = stderr.mock.calls.map(([chunk]) => String(chunk));
  expect(
    traced.some((line) =>
      /doctor\.pending\.config-flow\.agent-databases .* pending=none /u.test(line),
    ),
  ).toBe(true);
  expect(reads()).toEqual([2, 2]);
  // An update driver enables the trace for section timing and drops the pending lines.
  checks.mockClear();
  scans.mockClear();
  stderr.mockClear();
  vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", "1");
  await repair();
  expect(stderr.mock.calls.some(([chunk]) => String(chunk).includes("doctor.pending."))).toBe(
    false,
  );
  // Update runs leave the agent database plan to the update owner; the label scan runs once.
  expect(reads()[1]).toBe(1);
}, 300_000);
