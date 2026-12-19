import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { assertLegacyOperatorCronOwners } from "../../scripts/e2e/lib/upgrade-survivor/legacy-operator-state.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.each([
  ["base", "auto-auth", "2026.8.1"],
  ["cron-scheduled-authority", "auto-auth", "2026.8.1"],
  ["cron-scheduled-authority", "manual", "2026.8.1"],
  ["cron-scheduled-authority", "manual", "2026.6.34"],
])(
  "bootstraps %s in %s mode at %s before publishing migration specimens",
  (scenario, mode, baselineVersion) => {
    const root = tempDirs.make("openclaw-survivor-bootstrap-");
    const binDir = path.join(root, "bin");
    const accountHome = path.join(root, "account");
    const authoredPath = path.join(root, "authored.json");
    const probePath = path.join(binDir, "openclaw");
    const runnerPath = path.join(root, "run.sh");
    const authoredConfig =
      '{"plugins":{"enabled":true,"allow":["discord","whatsapp"]},"gateway":{"mode":"local"}}\n';
    mkdirSync(binDir);
    const packageRoot = path.join(root, "fixture-package");
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(
      path.join(packageRoot, "package.json"),
      JSON.stringify({
        name: "openclaw",
        version: baselineVersion,
        type: "module",
        exports: { "./plugin-sdk/cron-store-runtime": "./cron-store-runtime.mjs" },
      }),
    );
    // The package operation is substituted, but the real phase sequence must resolve
    // its installed SDK and seed SQLite before the historical no-restart update.
    writeFileSync(
      path.join(packageRoot, "cron-store-runtime.mjs"),
      `
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
const databasePath = (storePath) => path.join(path.dirname(path.dirname(storePath)), "state", "openclaw.sqlite");
export async function saveCronStore(storePath, store) {
  const file = databasePath(storePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE cron_jobs (job_id TEXT PRIMARY KEY, job_json TEXT NOT NULL)");
    const insert = db.prepare("INSERT INTO cron_jobs VALUES (?, ?)");
    for (const source of store.jobs) {
      const job = structuredClone(source);
      if (${JSON.stringify(baselineVersion)} === "2026.6.34") delete job.owner;
      insert.run(job.id, JSON.stringify(job));
    }
  } finally { db.close(); }
}
export async function loadCronStore(storePath) {
  const db = new DatabaseSync(databasePath(storePath), { readOnly: true });
  try { return { version: 1, jobs: db.prepare("SELECT job_json FROM cron_jobs ORDER BY rowid").all().map(row => JSON.parse(row.job_json)) }; }
  finally { db.close(); }
}
`,
    );
    writeFileSync(authoredPath, authoredConfig);
    writeFileSync(
      path.join(binDir, "getent"),
      `#!/bin/sh\nprintf 'fixture:x:1000:1000:Fixture:%s:/bin/sh\\n' "$FIXTURE_ACCOUNT_HOME"\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      probePath,
      `#!${process.execPath}
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const state = process.env.OPENCLAW_STATE_DIR;
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const original = fs.readFileSync(process.env.FIXTURE_AUTHORED_PATH, "utf8");
const config = fs.readFileSync(process.env.OPENCLAW_CONFIG_PATH, "utf8");
const args = process.argv.slice(2);
const boot = path.join(process.env.FIXTURE_ROOT, "booted");
const live = path.join(process.env.FIXTURE_ROOT, "live");
const updated = path.join(process.env.FIXTURE_ROOT, "updated");
const ready = path.join(process.env.FIXTURE_ROOT, "repaired-ready");
const authenticated = path.join(process.env.FIXTURE_ROOT, "repaired-authenticated");
if (args[0] === "fixture-systemctl") {
  assert.equal(args[1], "--user");
  assert.equal(args.at(-1), "openclaw-gateway.service");
  if (args[2] === "is-active") process.exit(fs.existsSync(live) ? 0 : 3);
  if (args[2] === "stop") {
    assert.equal(fs.existsSync(boot), true);
    // Like systemd, stopping an inactive unit succeeds.
    fs.rmSync(live, { force: true });
    fs.rmSync(process.env.OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_PID_FILE, { force: true });
  } else {
    assert.equal(args[2], "start");
    assert.equal(fs.existsSync(live), false);
    assert.equal(fs.existsSync(updated), true, "start must follow the historical no-restart update");
    assert.equal(fs.existsSync(path.join(process.env.FIXTURE_ROOT, "survival")), true,
      "start must follow migration survival assertions");
    fs.writeFileSync(live, "candidate");
    fs.writeFileSync(process.env.OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_PID_FILE, "1");
  }
  process.exit(0);
}
if (args[0] === "fixture-ready") {
  assert.equal(fs.existsSync(live), true);
  if (fs.existsSync(updated)) {
    assert.equal(args[1], "strict");
    fs.writeFileSync(ready, "strict");
  }
  process.exit(0);
}
if (args[0] === "config") {
  assert.deepEqual(args, ["config", "validate"]);
  assert.equal(config, original);
  assert.equal(fs.existsSync(path.join(state, "cron", "jobs.json")), false);
} else if (args[0] === "gateway" && args[1] === "call") {
  assert.equal(fs.existsSync(path.join(process.env.FIXTURE_ROOT, "restarted")), true,
    "serving turn must follow the managed replacement");
  assert.equal(args[args.indexOf("--token") + 1], "upgrade-survivor-token");
  const params = JSON.parse(args[args.indexOf("--params") + 1]);
  const markerFile = path.join(process.env.FIXTURE_ROOT, "serving-marker");
  let result;
  if (args[2] === "chat.send") {
    assert.equal(params.sessionKey, "agent:main:main");
    const marker = params.message.match(/OPENCLAW_E2E_SURVIVOR_[A-F0-9]+/)[0];
    fs.writeFileSync(markerFile, marker);
    result = { status: "started", runId: "fixture-serving-run" };
  } else if (args[2] === "agent.wait") {
    assert.equal(params.runId, "fixture-serving-run");
    assert.equal(fs.existsSync(markerFile), true);
    result = { runId: params.runId, status: "ok", endedAt: 1788820180863 };
  } else {
    assert.equal(args[2], "chat.history");
    assert.equal(params.sessionKey, "agent:main:main");
    result = { sessionId: "upgrade-main-session", messages: [{ role: "assistant",
      content: [{ type: "text", text: fs.readFileSync(markerFile, "utf8") }] }] };
    fs.writeFileSync(path.join(process.env.FIXTURE_ROOT, "served"), "complete");
  }
  process.stdout.write(JSON.stringify(result));
} else if (args[0] === "gateway" && args[1] === "status") {
  assert.deepEqual(args, ["gateway", "status", "--url", "ws://127.0.0.1:18789", "--token",
    "upgrade-survivor-token", "--require-rpc", "--timeout", "30000", "--json"]);
  assert.equal(fs.existsSync(live), true);
  if (fs.existsSync(updated)) {
    assert.equal(fs.existsSync(ready), true);
    fs.writeFileSync(authenticated, "rpc");
  }
  process.stdout.write(JSON.stringify({ rpc: { ok: true }, status: "running" }));
} else if (args[0] === "gateway") {
  assert.deepEqual(args, ["gateway", "install", "--force", "--json"]);
  assert.equal(process.env.OPENCLAW_GATEWAY_TOKEN, undefined);
  assert.equal(process.env.OPENCLAW_GATEWAY_PASSWORD, undefined);
  assert.deepEqual(JSON.parse(config), {
    plugins: { enabled: false },
    gateway: { port: 18789, mode: "local", bind: "loopback", controlUi: { enabled: false },
      auth: { mode: "token", token: { source: "env", provider: "default", id: "GATEWAY_AUTH_TOKEN_REF" } },
      reload: { mode: "off" } },
  });
  for (const relative of ["identity/device.json", "identity/device-auth.json", "devices/paired.json", "devices/pending.json"]) {
    assert.equal(fs.existsSync(path.join(state, relative)), false,
      "synthetic legacy auth state must not exist during baseline bootstrap: " + relative);
  }
  assert.equal(fs.existsSync(path.join(state, "agents", "main", "sessions", "sessions.json")), false,
    "legacy session specimens must not exist during baseline bootstrap");
  assert.equal(fs.existsSync(path.join(state, "cron", "jobs.json")), false,
    "legacy cron specimens must not exist during baseline bootstrap");
  const unitDir = path.join(process.env.HOME, ".config", "systemd", "user");
  fs.mkdirSync(unitDir, { recursive: true });
  fs.writeFileSync(path.join(unitDir, "openclaw-gateway.service"), "fixture unit");
  fs.writeFileSync(boot, "ready");
  fs.writeFileSync(live, "baseline");
  fs.writeFileSync(process.env.OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_PID_FILE, "1");
} else {
  assert.equal(args[0], "fixture-update");
  if (args[1] === "1") {
    assert.deepEqual(args.slice(1), ["1", "file:" + path.join(process.env.FIXTURE_ROOT, "future.tgz"), "2100.1.0"]);
    assert.equal(fs.existsSync(live), true, "candidate restart proof needs a live managed service");
    assert.equal(fs.existsSync(authenticated), true, "candidate restart must follow authenticated readiness");
    fs.writeFileSync(path.join(process.env.FIXTURE_ROOT, "restarted"), "complete");
    process.exit(0);
  }
  assert.equal(fs.existsSync(live), false, "legacy migration specimens require an offline baseline");
  assert.equal(config, original, "the updater must receive the authored config bytes");
  assert.equal(fs.existsSync(boot), process.env.OPENCLAW_UPGRADE_SURVIVOR_UPDATE_RESTART_MODE === "auto-auth");
  const sessions = read(path.join(state, "agents", "main", "sessions", "sessions.json"));
  assert.deepEqual(Object.values(sessions).map((entry) => entry.sessionId),
    ["upgrade-main-session", "upgrade-direct-session", "upgrade-group-session", "upgrade-policy-child"]);
  for (const entry of Object.values(sessions)) assert.equal(read(entry.sessionFile).id, entry.sessionId);
  assert.equal(read(path.join(state, "agents", "main", "sessions", "legacy-session.json")).id, "legacy-session");
  assert.equal(fs.existsSync(path.join(process.env.OPENCLAW_TEST_WORKSPACE_DIR, "IDENTITY.md")), true);
  for (const plugin of ["discord", "telegram", "whatsapp"]) {
    assert.equal(read(path.join(state, "plugin-runtime-deps", plugin, ".openclaw-runtime-deps-stamp.json")).stale, true);
  }
  if (process.env.OPENCLAW_UPGRADE_SURVIVOR_SCENARIO === "cron-scheduled-authority") {
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(path.join(state, "state", "openclaw.sqlite"), { readOnly: true });
    let jobs;
    try { jobs = db.prepare("SELECT job_json FROM cron_jobs ORDER BY rowid").all().map(row => JSON.parse(row.job_json)); }
    finally { db.close(); }
    assert.deepEqual(jobs.map((job) => job.id), ["cron-pre-cap", "cron-ownerless-cap", "cron-owner-session", "cron-encoded-account", "cron-agent-mismatch", "cron-paused-one-shot"]);
    assert.equal(process.env.OPENCLAW_SKIP_CRON, "1");
    for (const job of jobs.slice(0, 5)) {
      assert.equal(job.enabled, true);
      assert.equal(job.state.nextRunAtMs, job.schedule.anchorMs + 86_400_000);
      assert.ok(job.state.nextRunAtMs > Date.now());
    }
    assert.equal(jobs[5].enabled, false);
    assert.deepEqual(jobs[5].schedule, { kind: "at", at: "2026-07-02T10:00:00.000Z" });
    assert.equal(jobs.every((job) => job.scheduledToolPolicy === undefined), true);
    assert.equal(fs.existsSync(path.join(state, "cron", "jobs.json")), false);
    if (process.env.OPENCLAW_UPGRADE_SURVIVOR_BASELINE_VERSION === "2026.6.34") {
      assert.equal(jobs.every(job => job.owner === undefined), true);
    } else {
      assert.equal(jobs[3].owner.sessionKey, "agent:main:discord:personal:direct:user-1");
      assert.equal(jobs[4].owner.agentId, "other");
    }
  }
  fs.writeFileSync(path.join(process.env.FIXTURE_ROOT, "updated"), "complete");
}
`,
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(binDir, "systemctl"),
      `#!/bin/sh\nexec "${process.execPath}" "$FIXTURE_PROBE" fixture-systemctl "$@"\n`,
      { mode: 0o755 },
    );
    const source = readFileSync("scripts/e2e/lib/upgrade-survivor/run.sh", "utf8");
    const phaseStart = source.indexOf("phase storage-preflight");
    const updatePhase = "phase update-candidate update_candidate";
    const phaseEnd = source.indexOf(updatePhase, phaseStart) + updatePhase.length;
    // Run the actual phase sequence; substitute external model, package, and service operations.
    writeFileSync(
      runnerPath,
      `${source.slice(0, phaseStart)}
trap - EXIT ERR HUP INT TERM
storage_preflight() { :; }
install_baseline() {
  baseline_version=${baselineVersion}
  mkdir -p "$BASELINE_PACKAGE_ROOT"
  cp -R "$FIXTURE_ROOT/fixture-package/." "$BASELINE_PACKAGE_ROOT/"
}
apply_baseline_config_recipe() {
  mkdir -p "$OPENCLAW_STATE_DIR"
  cp "$FIXTURE_AUTHORED_PATH" "$OPENCLAW_CONFIG_PATH"
  printf '{"acceptedIntents":[]}\\n' > "$CONFIG_COVERAGE_JSON"
}
resolve_candidate_version() { candidate_version=2026.8.2; }
configure_clawhub_fixture() { :; }
configure_plugin_registry() { :; }
prepare_restart_inference() { :; }
prepare_restart_plugin_release_selectors() { :; }
prepare_restart_fixture() {
  restart_fixture_package="$FIXTURE_ROOT/future.tgz"
  restart_fixture_version=2100.1.0
}
install_update_restart_systemctl_shim() { :; }
openclaw_e2e_wait_gateway_ready() { node "$FIXTURE_PROBE" fixture-ready "\${5:-strict}"; }
openclaw_e2e_probe_tcp() { [ -f "$FIXTURE_ROOT/live" ]; }
update_candidate() { node "$FIXTURE_PROBE" fixture-update "\${1:-0}" "\${2:-}" "\${3:-}"; }
assert_managed_membership_warning() { [ -f "$FIXTURE_ROOT/restarted" ]; }
assert_survival() { printf 'passed' > "$FIXTURE_ROOT/survival"; }
${source.slice(phaseStart, phaseEnd)}
assert_survival
repair_fixture_plugin_consent
`,
    );
    const stateFunction = execFileSync(process.execPath, [
      "--import",
      "tsx",
      "scripts/lib/openclaw-test-state.mts",
      "shell-function",
    ]);
    const result = spawnSync("bash", [runnerPath], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        OPENCLAW_TEST_STATE_FUNCTION_B64: stateFunction.toString("base64"),
        OPENCLAW_UPGRADE_SURVIVOR_BASELINE: `openclaw@${baselineVersion}`,
        OPENCLAW_UPGRADE_SURVIVOR_SCENARIO: scenario,
        OPENCLAW_SKIP_CRON: "0",
        OPENCLAW_UPGRADE_SURVIVOR_UPDATE_RESTART_MODE: mode,
        OPENCLAW_UPGRADE_SURVIVOR_RUNTIME_ROOT: path.join(root, "runtime"),
        OPENCLAW_UPGRADE_SURVIVOR_STATE_HOME_ROOT: accountHome,
        OPENCLAW_UPGRADE_SURVIVOR_SUMMARY_JSON: path.join(root, "artifacts", "summary.json"),
        OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR: "",
        OPENCLAW_GATEWAY_TOKEN: "fixture-override-must-be-cleared",
        OPENCLAW_GATEWAY_PASSWORD: "fixture-override-must-be-cleared",
        FIXTURE_ROOT: root,
        FIXTURE_ACCOUNT_HOME: accountHome,
        FIXTURE_AUTHORED_PATH: authoredPath,
        FIXTURE_PROBE: probePath,
      },
    });
    const installError = path.join(root, "artifacts", "baseline-service-install.err");
    expect(
      result.status,
      result.stdout +
        result.stderr +
        (existsSync(installError) ? readFileSync(installError, "utf8") : ""),
    ).toBe(0);
    expect(readFileSync(path.join(accountHome, ".openclaw", "openclaw.json"), "utf8")).toBe(
      authoredConfig,
    );
    expect(readFileSync(path.join(root, "updated"), "utf8")).toBe("complete");
    expect(existsSync(path.join(root, "restarted"))).toBe(mode === "auto-auth");
    expect(existsSync(path.join(root, "served"))).toBe(mode === "auto-auth");
  },
);

const baselineJobs = [
  { id: "job-default", name: "survivor-default-owner" },
  { id: "job-ops", name: "survivor-ops-owner", agentId: "ops" },
];

type Owner = { agentId?: string; effectiveAgentId?: string | null };
function migratedJobs(main: Owner = {}, ops: Owner = {}) {
  return baselineJobs.map((job, index) => ({
    ...job,
    effectiveAgentId: job.agentId ?? "main",
    ...(index === 0 ? main : ops),
  }));
}
const withMaintenance = [
  ...migratedJobs(),
  { id: "heartbeat", name: "heartbeat-main", agentId: "main", effectiveAgentId: "main" },
];
it.each<[string, ReturnType<typeof migratedJobs>]>([
  ["maintenance", withMaintenance],
  ["pinned historical owner", migratedJobs({ agentId: "main" })],
])("accepts %s alongside retained cron jobs", (_, jobs) => {
  expect(() => assertLegacyOperatorCronOwners({ jobs }, { jobs: baselineJobs })).not.toThrow();
});
const ownerError = "cron owner unresolved or changed: survivor-default-owner";

type StoredCronJob = {
  agent_id: string | null;
  job_json: string;
  grant_definition_revision: string;
};
const defaultCronJob: StoredCronJob = {
  agent_id: null,
  job_json: JSON.stringify(baselineJobs[0]),
  grant_definition_revision: "baseline-definition",
};
const unresolvedBaseline = { jobs: baselineJobs, defaultCronOwner: null, defaultCronJob };
it.each([null, "ops"])("preserves the stored owner with system agent %s", (systemAgentId) => {
  const config = {
    agents: {
      defaults: systemAgentId === null ? {} : { systemAgent: { agentId: systemAgentId } },
    },
  };
  expect(() =>
    assertLegacyOperatorCronOwners(
      { jobs: migratedJobs({ effectiveAgentId: systemAgentId }) },
      unresolvedBaseline,
      { config, defaultCronJob },
    ),
  ).not.toThrow();
  expect(() =>
    assertLegacyOperatorCronOwners({ jobs: migratedJobs() }, unresolvedBaseline, {
      config,
      defaultCronJob,
    }),
  ).toThrow(ownerError);
});
it.each<[string, StoredCronJob, string]>([
  ["owner", { ...defaultCronJob, agent_id: "main" }, "stored cron owner changed"],
  [
    "definition",
    { ...defaultCronJob, job_json: JSON.stringify({ ...baselineJobs[0], agentId: "main" }) },
    "stored cron definition or revision changed",
  ],
  [
    "revision",
    { ...defaultCronJob, grant_definition_revision: "changed" },
    "stored cron definition or revision changed",
  ],
])("rejects a changed stored cron %s", (_, observed, error) => {
  expect(() =>
    assertLegacyOperatorCronOwners(
      { jobs: migratedJobs({ effectiveAgentId: null }) },
      unresolvedBaseline,
      { defaultCronJob: observed },
    ),
  ).toThrow(error);
});
it.each<[string, ReturnType<typeof migratedJobs>, string]>([
  [
    "duplicate",
    [...withMaintenance, { ...withMaintenance[0]!, id: "duplicate-default" }],
    "cron job count changed",
  ],
  ["missing", migratedJobs().slice(1), "cron job count changed"],
  ["unresolved", migratedJobs({ effectiveAgentId: undefined }), ownerError],
  ["changed default", migratedJobs({ effectiveAgentId: "ops" }), ownerError],
  ["rewritten explicit", migratedJobs({}, { agentId: "main" }), "cron explicit owner changed"],
])("rejects %s cron ownership", (_, jobs, error) => {
  expect(() => assertLegacyOperatorCronOwners({ jobs }, { jobs: baselineJobs })).toThrow(error);
});
