import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it } from "vitest";
import { packToArchive } from "../../src/plugins/test-helpers/archive-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const command = resolve("scripts/e2e/lib/upgrade-survivor/assertions.mjs");
const execOptions = { encoding: "utf8", timeout: 10_000 } as const;
type SchemaOverrides = Partial<{
  scenario: string;
  kind: string;
  baseline: string;
  version: string;
  schema: number | string | undefined;
  actual: number;
  succeeds: boolean;
}>;

function survivorFunctions(start: string, end: string) {
  const source = readFileSync("scripts/e2e/lib/upgrade-survivor/run.sh", "utf8");
  return source.slice(source.indexOf(`${start}()`), source.indexOf(`\n${end}()`));
}

it.each([
  ["accepted", {}],
  ["different run", { runId: "another-run" }],
  ["failed core", { status: "failed" }],
  ["early plugins", { startedAtMs: 99 }],
  ["unhealthy core", { coreReady: false }],
  ["missing 404", { blocked: false }],
  ["different report", { reportCreatedAt: 2 }],
  ["inexact retry", { retry: "Run `openclaw plugins update discord`." }],
] as const)("late plugin boundary: %s", (name, patch) => {
  const root = tempDirs.make("survivor-late-plugin-");
  const initial = join(root, "initial.json");
  const settled = join(root, "settled.json");
  const status = join(root, "status.txt");
  const requests = join(root, "requests.jsonl");
  const output = join(root, "summary.json");
  const options: Record<string, unknown> = patch;
  writeFileSync(initial, JSON.stringify({ runId: "update-run" }));
  writeFileSync(
    settled,
    JSON.stringify({
      runId: options.runId ?? "update-run",
      phase: "finished",
      status: options.status ?? "succeeded",
      createdAtMs: 1,
      finishedAtMs: 100,
      verification: {
        booted: true,
        serviceRunning: true,
        coreReady: options.coreReady ?? true,
        versionMatch: true,
      },
      steps: [
        {
          step: "plugins",
          status: "failed",
          startedAtMs: options.startedAtMs ?? 101,
          endedAtMs: 102,
          detail: "Package download failed.\nRun `openclaw plugins update discord` to retry.",
        },
      ],
    }),
  );
  const report = `Last recorded update (${new Date(Number(options.reportCreatedAt ?? 1)).toISOString()}, historical):\n\u2705 OpenClaw updated to 2026.12.1; 1 warning needs attention.\nFailed: plugins — Package download failed.\n${options.retry ?? "Run `openclaw plugins update discord` to retry."}\n\n`;
  writeFileSync(status, report);
  writeFileSync(
    requests,
    JSON.stringify({
      registry: "npm",
      package: "@openclaw/discord",
      blocked: options.blocked ?? true,
    }) + "\n",
  );
  const result = spawnSync(
    process.execPath,
    [command, "assert-late-plugin-failure", initial, settled, status, requests, output],
    execOptions,
  );
  expect(result.status === 0, result.stderr).toBe(name === "accepted");
  if (name === "accepted") {
    expect(JSON.parse(readFileSync(output, "utf8"))).toEqual({
      runId: "update-run",
      report,
    });
  } else {
    expect(existsSync(output)).toBe(false);
  }
});

it.each([
  ["late plugin failure", {}, ""],
  ["ordinary success", { scenario: "base", pluginStatus: "completed" }, ""],
  ["normal failed plugin", { scenario: "base" }, "successful update contained an unfinished step"],
  [
    "other scenario",
    { scenario: "configured-plugin-installs" },
    "successful update contained an unfinished step",
  ],
  ["first hop", { verifyRestart: "0" }, "successful update contained an unfinished step"],
  ["early plugin failure", { startedAtMs: 99 }, "successful update contained an unfinished step"],
  [
    "missing core timestamp",
    { finishedAtMs: null },
    "successful update contained an unfinished step",
  ],
  [
    "missing plugin timestamp",
    { startedAtMs: null },
    "successful update contained an unfinished step",
  ],
  [
    "unfinished plugin failure",
    { endedAtMs: 100 },
    "successful update contained an unfinished step",
  ],
  ["other failed step", { step: "database" }, "successful update contained an unfinished step"],
  [
    "additional failed step",
    { extraFailure: true },
    "successful update contained an unfinished step",
  ],
  [
    "duplicate failed plugins",
    { duplicatePlugins: true },
    "successful update contained an unfinished step",
  ],
  [
    "running plugins",
    { pluginStatus: "in_progress" },
    "successful update contained an unfinished step",
  ],
  ["failed core", { status: "failed" }, "expected finished/succeeded"],
  [
    "unhealthy core",
    { coreReady: false },
    "update did not verify activation of the serving Gateway",
  ],
  ["wrong installed version", { afterVersion: "2026.12.1" }, "successful update version changed"],
] as const)("initial receipt with joined maintenance: %s", (_name, patch, error) => {
  const options: Record<string, unknown> = patch;
  const root = tempDirs.make("survivor-joined-plugin-receipt-");
  const file = join(root, "update.json");
  const version = "2026.12.2-first-hop.0";
  const plugin = {
    step: options.step ?? "plugins",
    status: options.pluginStatus ?? "failed",
    startedAtMs: Object.hasOwn(options, "startedAtMs") ? options.startedAtMs : 101,
    endedAtMs: options.endedAtMs ?? 102,
  };
  writeFileSync(
    file,
    JSON.stringify({
      runId: "future-update",
      phase: "finished",
      status: options.status ?? "succeeded",
      finishedAtMs: Object.hasOwn(options, "finishedAtMs") ? options.finishedAtMs : 100,
      target: { version },
      before: { version: "2026.12.1" },
      after: { version: options.afterVersion ?? version, buildId: "future-build" },
      verification: {
        booted: true,
        serviceRunning: true,
        coreReady: options.coreReady ?? true,
        versionMatch: true,
        runningVersion: version,
        runningBuildId: "future-build",
      },
      steps: [
        { step: "activating", status: "completed" },
        plugin,
        ...(options.extraFailure ? [{ step: "cleanup", status: "failed" }] : []),
        ...(options.duplicatePlugins ? [{ ...plugin }] : []),
      ],
    }),
  );
  const result = spawnSync(
    process.execPath,
    [
      command,
      "assert-successful-update-json",
      file,
      version,
      "",
      String(options.verifyRestart ?? "1"),
    ],
    {
      ...execOptions,
      env: {
        ...process.env,
        OPENCLAW_UPGRADE_SURVIVOR_SCENARIO: String(options.scenario ?? "late-plugin-failure"),
      },
    },
  );
  if (error) {
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(error);
  } else {
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("resident");
  }
});

it.skipIf(process.platform === "win32").each<[string, SchemaOverrides]>([
  ["base tarball after archive removal", {}],
  ["unmigrated base tarball", { actual: 16, succeeds: false }],
  ["paired transition without metadata", { schema: undefined, actual: 16, succeeds: false }],
  ["string schema", { schema: "16", actual: 16, succeeds: false }],
  ["negative schema", { schema: -1, actual: 16, succeeds: false }],
  ["fractional schema", { schema: 16.5, actual: 16, succeeds: false }],
  [
    "older metadata-less tarball",
    { baseline: "2026.7.1-2", version: "2026.8.1", schema: undefined, actual: 15 },
  ],
  ["unpaired baseline without metadata", { baseline: "2026.8.2", schema: undefined, actual: 15 }],
  ["published npm schema 16", { kind: "npm", schema: undefined, actual: 16 }],
  ["published npm rejects schema 17", { kind: "npm", schema: undefined, succeeds: false }],
])("candidate schema: %s", async (_name, overrides) => {
  const { scenario, kind, baseline, version, schema, actual, succeeds } = {
    scenario: "base",
    kind: "tarball",
    baseline: "2026.9.2",
    version: "2026.9.3",
    schema: 17,
    actual: 17,
    succeeds: true,
    ...overrides,
  };
  const root = tempDirs.make("survivor-resolved-schema-");
  mkdirSync(join(root, "state"));
  const database = new DatabaseSync(join(root, "state", "openclaw.sqlite"));
  database.exec(`PRAGMA user_version = ${actual}`);
  database.close();
  const candidate = join(root, "candidate.tgz");
  if (kind === "tarball") {
    mkdirSync(join(root, "package"));
    writeFileSync(
      join(root, "package/package.json"),
      JSON.stringify({
        name: "openclaw",
        version,
        ...(schema === undefined ? {} : { openclaw: { schemaVersions: { state: schema } } }),
      }),
    );
    await packToArchive({ pkgDir: join(root, "package"), outDir: root, outName: "candidate.tgz" });
  }
  const resolveCandidate = survivorFunctions(
    "resolve_candidate_version",
    "resolve_candidate_install_mode",
  );
  const assertSurvival = survivorFunctions("assert_survival", "probe_gateway_endpoint");
  const result = spawnSync(
    "bash",
    [
      "-c",
      `set -eu
ARTIFACT_ROOT="$1"
SCENARIO="$2"
CANDIDATE_KIND="$3"
CANDIDATE_SPEC="$4"
baseline_version="$5"
survival_assert_stage=automatic
read_installed_version() { printf '%s' "$FIXTURE_CANDIDATE_VERSION"; }
npm() { printf '%s' "$FIXTURE_CANDIDATE_VERSION"; }
node() {
  if [ "$1" = scripts/e2e/lib/upgrade-survivor/assertions.mjs ]; then return 0; fi
  "$FIXTURE_NODE" "$@"
}
${resolveCandidate}
${assertSurvival}
resolve_candidate_version
printf '%s' "$candidate_version" > "$ARTIFACT_ROOT/resolved-version"
if [ "$CANDIDATE_KIND" = tarball ]; then rm -- "$CANDIDATE_SPEC"; fi
assert_survival
`,
      "survivor-resolved-schema",
      root,
      scenario,
      kind,
      kind === "tarball" ? candidate : "openclaw@2026.9.3",
      baseline,
    ],
    {
      ...execOptions,
      env: {
        ...process.env,
        OPENCLAW_STATE_DIR: root,
        FIXTURE_NODE: process.execPath,
        FIXTURE_CANDIDATE_VERSION: version,
      },
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect(result.status, result.stderr).toBe(succeeds ? 0 : 1);
  if (succeeds) {
    expect(readFileSync(join(root, "resolved-version"), "utf8")).toBe(version);
    if (kind === "tarball") {
      expect(existsSync(candidate)).toBe(false);
    }
    if (baseline === "2026.9.2" && version === "2026.9.3") {
      expect(JSON.parse(readFileSync(join(root, "schema-after-update.json"), "utf8"))).toEqual({
        publishedVersion: actual,
        contentVersion: actual,
      });
    }
  }
});

it.each<{
  outcome?: "success" | "recoverable";
  future?: boolean;
  repaired?: boolean;
  replacement?: boolean;
  baseline?: string;
  candidate?: string;
  switchChannel?: boolean;
  persistedChannel?: string;
  pendingActivation?: boolean;
  settlement?: "succeeded" | "failed" | "running";
}>([
  {},
  { baseline: "2026.8.33", switchChannel: true },
  { baseline: "2026.8.32" },
  { baseline: "2026.9.1-beta.1" },
  { baseline: "2026.8.33+build" },
  { baseline: "2026.8.33", candidate: "2026.9.33" },
  { baseline: "2026.8.33", candidate: "2026.9.33-beta.1", switchChannel: true },
  { baseline: "2026.8.33", switchChannel: true, persistedChannel: "extended-stable" },
  { outcome: "recoverable" },
  { future: true },
  { future: true, repaired: true },
  { replacement: false },
  { baseline: "2026.12.1-beta.1", candidate: "2026.11.12", pendingActivation: true },
  { pendingActivation: true, settlement: "failed" },
  { pendingActivation: true, settlement: "running" },
])(
  "updater restart: $outcome future=$future repaired=$repaired replacement=$replacement baseline=$baseline pending=$pendingActivation settlement=$settlement",
  ({
    outcome = "success",
    future = false,
    repaired = false,
    replacement = true,
    baseline = "2026.9.1",
    candidate = "2026.9.2",
    switchChannel = false,
    persistedChannel = "stable",
    pendingActivation = false,
    settlement = "succeeded",
  }) => {
    const root = tempDirs.make("survivor-restart-result-");
    const state = join(root, "state");
    const receipt = { runId: "prepared-run", phase: "activating", status: "running", steps: [] };
    const clock = join(root, "expired-clock.mjs");
    if (pendingActivation) {
      mkdirSync(join(state, "git-install", "releases"), { recursive: true });
      mkdirSync(join(state, "state"));
      writeFileSync(
        join(state, "git-install", "releases", ".trial"),
        JSON.stringify({ runId: receipt.runId, phase: "pending" }),
      );
      writeFileSync(join(root, "command-receipt.json"), JSON.stringify(receipt));
      writeFileSync(
        join(root, "status-receipt.json"),
        JSON.stringify({ lastRun: { ...receipt, phase: "finished", status: settlement } }),
      );
      const database = new DatabaseSync(join(state, "state", "openclaw.sqlite"));
      try {
        database.exec("CREATE TABLE update_runs (run_id TEXT, phase TEXT, status TEXT)");
        database
          .prepare("INSERT INTO update_runs VALUES (?, ?, ?)")
          .run(receipt.runId, settlement === "running" ? "activating" : "finished", settlement);
      } finally {
        database.close();
      }
      writeFileSync(clock, "Date.now = (() => { let now = 0; return () => now += 720001; })();\n");
    }
    const helper = survivorFunctions(
      "is_extended_stable_release_version",
      "replace_historical_mobile_pairing_candidate",
    );
    const expectedVersion = future ? "2100.1.0" : candidate;
    writeFileSync(
      join(root, "config.json"),
      JSON.stringify({ update: { channel: persistedChannel } }),
    );
    const expectedSpec = future ? "file:/fixture/future.tgz" : "file:/fixture/candidate.tgz";
    const result = spawnSync(
      "bash",
      [
        "-c",
        `set -eu
ARTIFACT_ROOT="$1"
EXPECTED_VERSION="$2"
OUTCOME="$3"
AFTER_REPAIR="$4"
REPLACEMENT="$5"
update_repair_required="$6"
SCENARIO="$7"
PENDING_ACTIVATION="\${11}"
UPDATE_RESTART_MODE=auto-auth
[ "$PENDING_ACTIVATION" != 1 ] || UPDATE_RESTART_MODE=manual
OPENCLAW_STATE_DIR="$ARTIFACT_ROOT/state"
COMMAND_TIMEOUT=1
ROOT_MANAGED_VPS=0
baseline_spec="$9"
baseline_version="$9"
candidate_version="\${10}"
OPENCLAW_CONFIG_PATH="$ARTIFACT_ROOT/config.json"
CANDIDATE_KIND=ref
UPDATE_JSON="$ARTIFACT_ROOT/update.json"
UPDATE_ERR="$ARTIFACT_ROOT/update.err"
POST_UPDATE_VALIDATE_JSON="$ARTIFACT_ROOT/validate.json"
POST_UPDATE_VALIDATE_ERR="$ARTIFACT_ROOT/validate.err"
SYSTEMCTL_SHIM_PID_FILE="$ARTIFACT_ROOT/service.pid"
SYSTEMCTL_SHIM_LOG="$ARTIFACT_ROOT/service.log"
printf '1234\n' >"$SYSTEMCTL_SHIM_PID_FILE"
printf 'start\nready\n' >"$SYSTEMCTL_SHIM_LOG"
: >"$ARTIFACT_ROOT/events"
candidate_update_spec() { printf 'file:/fixture/candidate.tgz'; }
read_installed_version() { printf '%s' "$EXPECTED_VERSION"; }
openclaw_e2e_print_log() { :; }
start_gateway() { printf 'gateway-ready\n' >>"$ARTIFACT_ROOT/events"; }
stop_gateway() { printf 'gateway-stop\n' >>"$ARTIFACT_ROOT/events"; }
openclaw_e2e_maybe_timeout() {
  if [ "$2" = openclaw ] && [ "$3" = update ] && [ "$4" = status ]; then
    printf 'update-status\n' >>"$ARTIFACT_ROOT/events"
    cat "$ARTIFACT_ROOT/status-receipt.json"
    return
  fi
  printf '%s\n' "$@" >"$ARTIFACT_ROOT/argv"
  printf 'update\n' >>"$ARTIFACT_ROOT/events"
  if [ "$REPLACEMENT" = 1 ]; then
    printf '5678\n' >"$SYSTEMCTL_SHIM_PID_FILE"
    printf 'restart\n' >>"$SYSTEMCTL_SHIM_LOG"
  fi
  if [ "$PENDING_ACTIVATION" = 1 ]; then cat "$ARTIFACT_ROOT/command-receipt.json"; fi
  [ "$OUTCOME" = success ]
}
node() {
  if [ "$1" = --input-type=module ]; then "$FIXTURE_NODE" "$@"; return; fi
  if [ "$1" = -e ]; then printf 1000; return; fi
  [ "$1" = scripts/e2e/lib/upgrade-survivor/assertions.mjs ] || return 90
  printf '%s|%s\n' "$2" "$4" >>"$ARTIFACT_ROOT/events"
  [ "$4" = "$EXPECTED_VERSION" ] || return 91
  [ "$5" = "$last_update_observation_root" ] && [ -d "$5" ] || return 92
  case "$2" in
    assert-recoverable-update-json) [ "$6" = "$baseline_version" ] && [ "$OUTCOME" = recoverable ] ;;
    assert-successful-update-json) [ "$OUTCOME" = success ] ;;
    *) return 93 ;;
  esac
}
assert_update_restart_service_replaced() {
  printf 'replacement|%s|%d\n' "$1" "$2" >>"$ARTIFACT_ROOT/events"
  [ "$1" = 1234 ] && [ "$2" -eq 2 ] && [ "$REPLACEMENT" = 1 ]
}
${helper}
result_status=0
update_candidate "$AFTER_REPAIR" "$8" "$EXPECTED_VERSION" || result_status=$?
printf '\nresult:%s:%s:%s\n' "\${update_outcome:-unset}" "\${update_restart_source:-unset}" "\${update_exit_code:-unset}"
exit "$result_status"
`,
        "restart-result",
        root,
        expectedVersion,
        outcome,
        future ? "1" : "0",
        replacement ? "1" : "0",
        repaired ? "1" : "0",
        future ? "mobile-pairing-reconnect" : "legacy-operator-state",
        expectedSpec,
        baseline,
        candidate,
        pendingActivation ? "1" : "0",
      ],
      {
        ...execOptions,
        env: {
          ...process.env,
          FIXTURE_NODE: process.execPath,
          NODE_OPTIONS:
            pendingActivation && settlement === "running"
              ? `--import=${clock}`
              : process.env.NODE_OPTIONS,
        },
      },
    );
    const settled = !pendingActivation || settlement === "succeeded";
    expect(result.status, result.stderr).toBe(
      settled && replacement && (!switchChannel || persistedChannel === "stable") ? 0 : 1,
    );
    if (pendingActivation && !settled) {
      expect(result.stderr).toContain(
        settlement === "running" ? "release update did not finish" : "expected finished/succeeded",
      );
      expect(readFileSync(join(root, "events"), "utf8").trim().split("\n")).toEqual([
        "update",
        "gateway-ready",
      ]);
      expect(result.stdout).toContain("result:failed:unset:0");
      return;
    }
    if (switchChannel && persistedChannel !== "stable") {
      expect(result.stderr).toContain("update channel was not persisted as stable");
    }
    const args = readFileSync(join(root, "argv"), "utf8").trim().split("\n");
    expect(args.slice(args.indexOf("openclaw") + 1)).toEqual([
      "update",
      "--tag",
      expectedSpec,
      "--yes",
      "--json",
      ...(switchChannel ? ["--channel", "stable"] : []),
      ...(pendingActivation ? ["--no-restart"] : []),
    ]);
    const events = readFileSync(join(root, "events"), "utf8").trim().split("\n");
    expect(events).toEqual([
      "update",
      ...(pendingActivation ? ["gateway-ready", "update-status", "gateway-stop"] : []),
      ...(!future ? [`assert-recoverable-update-json|${expectedVersion}`] : []),
      ...(outcome === "success" ? [`assert-successful-update-json|${expectedVersion}`] : []),
      ...(!pendingActivation ? ["replacement|1234|2"] : []),
    ]);
    const attribution =
      pendingActivation || !replacement
        ? "unset"
        : !future
          ? "baseline-update"
          : repaired
            ? "candidate-after-repair"
            : "candidate-to-future";
    expect(result.stdout).toContain(
      `result:${outcome}:${attribution}:${outcome === "recoverable" ? 1 : 0}`,
    );
  },
);

function consentWarning(id: string) {
  const reason = `Plugin "${id}" requires capability consent. Use openclaw plugins install or openclaw plugins enable with --accept-capabilities, then retry.`;
  return { reason, message: reason };
}

type PluginOutcome = {
  status: string;
  pluginId?: string;
  code?: string | undefined;
  message?: string;
  nextVersion?: string;
};

function deniedUpdate(status = "error") {
  return {
    status,
    mode: "npm",
    reason: status === "error" ? "post-update-plugins" : undefined,
    before: { version: "2026.7.1-2" },
    after: { version: "2026.8.1" },
    steps: ["global update", "global install swap"].map((name) => ({ name, exitCode: 0 })),
    postUpdate: {
      plugins: {
        status: status === "error" ? "error" : "warning",
        reason: status === "error" ? "post-plugin-doctor-invalid-config" : undefined,
        sync: { errors: [] as string[] },
        npm: { outcomes: [] as PluginOutcome[] },
        integrityDrifts: [] as string[],
        warnings: ["codex", "discord", "whatsapp"].map(consentWarning),
      },
    },
  };
}

function deferredUpdate() {
  const update = deniedUpdate("ok");
  const plugins = update.postUpdate.plugins;
  const reason = 'Plugin "codex" requires capability consent; rerun with --accept-capabilities.';
  const message = `Plugin "codex" could not be processed after the core update: ${reason} Run openclaw update repair to retry post-update plugin repair. Run openclaw plugins inspect codex --runtime --json for details.`;
  const retained = `Kept installed plugin "codex"; replacement deferred. ${consentWarning("codex").reason}`;
  plugins.npm.outcomes = [
    {
      pluginId: "codex",
      status: "error",
      code: "PLUGIN_CAPABILITY_CONSENT_REQUIRED",
      message,
    },
    { pluginId: "discord", status: "updated", nextVersion: "2026.8.1" },
  ];
  plugins.warnings = [
    { reason, message },
    consentWarning("whatsapp"),
    { reason: retained, message: retained },
  ];
  return update;
}

function check(result: unknown) {
  const filename = join(tempDirs.make("survivor-update-result-"), "update.json");
  writeFileSync(filename, JSON.stringify(result));
  return spawnSync(
    process.execPath,
    [command, "assert-recoverable-update-json", filename, "2026.8.1", "", "2026.7.1-2"],
    execOptions,
  );
}

describe("published upgrade survivor consent recovery", () => {
  it.each([
    { pluginId: "acpx", status: "error" },
    { pluginId: "feishu", status: "ok" },
  ])("admits $pluginId fixture consent after a $status update", ({ pluginId, status }) => {
    const update = deniedUpdate(status);
    update.postUpdate.plugins.warnings.push(consentWarning(pluginId));
    const result = check(update);
    expect(result.status, result.stderr).toBe(0);
  });

  it("repairs capability deferrals even when retaining the old plugin makes core update successful", () => {
    const update = deferredUpdate();
    const result = check(update);
    expect(result.status, result.stderr).toBe(0);
    update.steps.pop();
    expect(check(update).status).not.toBe(0);
  });

  it.each(["INSTALL_FAILED", undefined])("rejects unrelated plugin outcome %s", (code) => {
    const update = deferredUpdate();
    expectDefined(update.postUpdate.plugins.npm.outcomes[0], "Codex update outcome").code = code;
    expect(check(update).status).not.toBe(0);
  });

  it("accepts only the reviewed externalized fixture packages after successful core replacement", () => {
    const update = deniedUpdate();
    update.postUpdate.plugins.warnings.push({
      reason: "Config remained invalid after updated plugin migrations.",
      message: "Post-update plugin migration did not produce a valid config; refusing to restart.",
    });
    const result = check(update);
    expect(result.status, result.stderr).toBe(0);
  });

  const invalidUpdates: Record<string, (result: ReturnType<typeof deniedUpdate>) => unknown> = {
    "core update failure": (result) =>
      (expectDefined(result.steps[0], "global update step").exitCode = 1),
    "wrong installed version": (result) => (result.after.version = "2026.7.1-2"),
    "wrong baseline version": (result) => (result.before.version = "2026.8.1"),
    "missing core swap": (result) => result.steps.pop(),
    "other update failure": (result) => (result.reason = "doctor"),
    "plugin sync failure": (result) => result.postUpdate.plugins.sync.errors.push("network failed"),
    "plugin update failure": (result) =>
      result.postUpdate.plugins.npm.outcomes.push({ status: "error" }),
    "integrity drift": (result) => result.postUpdate.plugins.integrityDrifts.push("changed"),
    "unreviewed plugin": (result) => {
      const warning = expectDefined(result.postUpdate.plugins.warnings[0], "Codex consent warning");
      warning.reason = warning.reason.replace("codex", "unreviewed");
      warning.message = warning.reason;
    },
    "unrelated warning": (result) =>
      result.postUpdate.plugins.warnings.push({
        reason: "broken config",
        message: "broken config",
      }),
    "no consent denial": (result) => (result.postUpdate.plugins.warnings = []),
  };
  it.each(Object.entries(invalidUpdates))("refuses repair after %s", (_name, mutate) => {
    const result = deniedUpdate();
    mutate(result);
    expect(check(result).status).not.toBe(0);
  });
});
