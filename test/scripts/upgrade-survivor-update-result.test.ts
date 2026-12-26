import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it } from "vitest";
import { packToArchive } from "../../src/plugins/test-helpers/archive-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { packUpgradeCandidate } from "./upgrade-survivor-candidate.test-support.js";
import { readJson, writeJson } from "./upgrade-survivor-io.test-support.js";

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

it.runIf(process.platform === "linux")(
  "reads the mounted candidate once and checks alternate targets separately",
  async () => {
    const root = tempDirs.make("survivor-mounted-candidate-");
    const mounted = { version: "2026.12.17", buildId: "mounted" };
    const alternate = { version: "2026.12.18", buildId: "alternate" };
    const candidate = await packUpgradeCandidate(root, "candidate.tgz", mounted);
    const other = await packUpgradeCandidate(root, "other.tgz", alternate);
    const source = readFileSync("scripts/e2e/lib/upgrade-survivor/run.sh", "utf8");
    const result = spawnSync(
      "bash",
      [
        "-euc",
        `
    ${survivorFunctions("resolve_candidate_version", "resolve_candidate_install_mode")}
    ${survivorFunctions("prepare_candidate_tarball", "is_extended_stable_release_version")}
    ${source.slice(source.indexOf("update_candidate() {"), source.indexOf("  local selector_update="))}
      cp "$candidate_identity" "$ARTIFACT_ROOT/$expected_version.json"
    }
    ARTIFACT_ROOT="$1" RUNTIME_ROOT="$1" UPDATE_JSON="" UPDATE_ERR=""
    CANDIDATE_KIND=tarball CANDIDATE_SPEC="$2" candidate_tarball="" baseline_version=2026.11.34
    export OPENCLAW_CURRENT_PACKAGE_TGZ="$2" OPENCLAW_DOCKER_E2E_SELECTED_SHA=fixture
    resolve_candidate_version
    tar() { if [[ "$*" == *candidate.tgz* ]]; then exit 42; fi; command tar "$@"; }
    update_candidate 0 "file:$3" 2026.12.18
    update_candidate
  `,
        "mounted",
        root,
        candidate,
        other,
      ],
      execOptions,
    );
    expect(result.status, result.stderr).toBe(0);
    for (const build of [mounted, alternate]) {
      expect(readJson(join(root, `${build.version}.json`))).toEqual(build);
    }
  },
);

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
    writeJson(join(root, "package/package.json"), {
      name: "openclaw",
      version,
      ...(schema === undefined ? {} : { openclaw: { schemaVersions: { state: schema } } }),
    });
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
      expect(readJson(join(root, "schema-after-update.json"))).toEqual({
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
  pluginFixture?: boolean;
  residentRestart?: boolean;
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
  { residentRestart: true, replacement: false },
  { baseline: "2026.12.1-beta.1", candidate: "2026.11.12", pendingActivation: true },
  { pendingActivation: true, pluginFixture: true },
  { pendingActivation: true, settlement: "failed" },
  { pendingActivation: true, settlement: "running" },
])(
  "updater restart: $outcome future=$future repaired=$repaired replacement=$replacement baseline=$baseline pending=$pendingActivation settlement=$settlement",
  async ({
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
    pluginFixture = false,
    residentRestart = false,
  }) => {
    const root = tempDirs.make("survivor-restart-result-");
    const state = join(root, "state");
    const clock = join(root, "expired-clock.mjs");
    const expectedVersion = future ? "2100.1.0" : candidate;
    const after = {
      version: expectedVersion,
      buildId: future ? "future-build" : "candidate-build",
    };
    const tarball = await packUpgradeCandidate(
      root,
      future ? "future.tgz" : "candidate.tgz",
      after,
    );
    writeJson(join(root, "serving.json"), { rpc: { ok: true, server: after } });
    if (pendingActivation || residentRestart) {
      mkdirSync(join(state, "git-install/releases"), { recursive: true });
      writeJson(join(root, "committed-trial.json"), {
        ...after,
        runId: "prepared-run",
        phase: "committed",
        outcome: { status: "succeeded" },
      });
    }
    if (pendingActivation) {
      const receipt = {
        runId: "prepared-run",
        phase: "activating",
        status: "running",
        after,
        steps: [],
      };
      mkdirSync(join(state, "state"));
      writeJson(join(state, "git-install", "releases", ".trial"), {
        runId: receipt.runId,
        phase: "pending",
      });
      writeJson(join(root, "command-receipt.json"), receipt);
      writeJson(join(root, "status-receipt.json"), {
        lastRun: { ...receipt, phase: "finished", status: settlement },
      });
      writeJson(join(root, "gateway-probe.json"), {
        targets: [{ url: "ws://127.0.0.1:18789", connect: { ok: true }, server: after }],
      });
      const database = new DatabaseSync(join(state, "state", "openclaw.sqlite"));
      try {
        database.exec(
          "CREATE TABLE update_runs (run_id TEXT, phase TEXT, status TEXT, reason TEXT)",
        );
        database
          .prepare("INSERT INTO update_runs (run_id, phase, status) VALUES (?, ?, ?)")
          .run(receipt.runId, settlement === "running" ? "activating" : "finished", settlement);
      } finally {
        database.close();
      }
      writeFileSync(clock, "Date.now = (() => { let now = 0; return () => now += 720001; })();\n");
    }
    const helper = [
      survivorFunctions(
        "is_extended_stable_release_version",
        "replace_historical_mobile_pairing_candidate",
      ),
      survivorFunctions("await_resident_plugin_maintenance", "assert_managed_membership_warning"),
      survivorFunctions("check_gateway_status", "run_live_models"),
    ].join("\n");
    writeJson(join(root, "config.json"), { update: { channel: persistedChannel } });
    const expectedSpec = `file:${tarball}`;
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
PLUGIN_FIXTURE="\${12}"
RESIDENT_RESTART="\${13}"
unset OPENCLAW_CLAWHUB_URL
if [ "$PLUGIN_FIXTURE" = 1 ]; then OPENCLAW_CLAWHUB_URL=http://127.0.0.1:1; fi
UPDATE_RESTART_MODE=auto-auth
[ "$PENDING_ACTIVATION" != 1 ] || UPDATE_RESTART_MODE=manual
OPENCLAW_STATE_DIR="$ARTIFACT_ROOT/state"
source scripts/lib/openclaw-e2e-instance.sh
COMMAND_TIMEOUT=1
GATEWAY_AUTH_PASSWORD_REF=fixture-password
GATEWAY_AUTH_TOKEN_REF=fixture-token
ROOT_MANAGED_VPS=0
baseline_spec="$9"
baseline_version="$9"
candidate_version="\${10}"
OPENCLAW_CONFIG_PATH="$ARTIFACT_ROOT/config.json"
CANDIDATE_KIND=tarball
UPDATE_JSON="$ARTIFACT_ROOT/update.json"
UPDATE_ERR="$ARTIFACT_ROOT/update.err"
POST_UPDATE_VALIDATE_JSON="$ARTIFACT_ROOT/validate.json"
POST_UPDATE_VALIDATE_ERR="$ARTIFACT_ROOT/validate.err"
SYSTEMCTL_SHIM_PID_FILE="$ARTIFACT_ROOT/service.pid"
SYSTEMCTL_SHIM_LOG="$ARTIFACT_ROOT/service.log"
printf '1234\n' >"$SYSTEMCTL_SHIM_PID_FILE"
printf 'start\nready\n' >"$SYSTEMCTL_SHIM_LOG"
: >"$ARTIFACT_ROOT/events"
read_installed_version() { printf '%s' "$EXPECTED_VERSION"; }
systemctl() { [ "$*" = "--user is-active --quiet openclaw-gateway.service" ]; }
openclaw_e2e_print_log() { :; }
start_gateway() {
  printf 'gateway-ready\n' >>"$ARTIFACT_ROOT/events"
  if [ "$FIXTURE_SETTLEMENT" = succeeded ]; then cp "$ARTIFACT_ROOT/committed-trial.json" "$OPENCLAW_STATE_DIR/git-install/releases/.trial"; fi
}
stop_gateway() { printf 'gateway-stop\n' >>"$ARTIFACT_ROOT/events"; }
openclaw_e2e_maybe_timeout() {
  if [ "$2" = openclaw ] && [ "$3" = gateway ] && [ "$4" = status ]; then
    cat "$ARTIFACT_ROOT/serving.json"; return
  fi
  if [ "$2" = node ] && [ "$3" = "$OPENCLAW_STATE_DIR/git-install/openclaw/openclaw.mjs" ]; then
    shift 3
    printf '%s-%s\n' "$1" "$2" >>"$ARTIFACT_ROOT/events"
    case "$*" in
      "update status --json")
        if [ "$PLUGIN_FIXTURE" = 1 ] && [ "$(grep -c ^update-status$ "$ARTIFACT_ROOT/events")" -gt 1 ]; then
          "$FIXTURE_NODE" -e 'const f=require("node:fs"), j=JSON.parse(f.readFileSync(process.argv[1]));j.lastRun.steps.push({step:"plugins",status:"completed"});console.log(JSON.stringify(j));' "$ARTIFACT_ROOT/status-receipt.json"
        else
          cat "$ARTIFACT_ROOT/status-receipt.json"
        fi
        ;;
      "gateway probe --url ws://127.0.0.1:18789 --token $GATEWAY_AUTH_TOKEN_REF --json") cat "$ARTIFACT_ROOT/gateway-probe.json" ;;
      *) return 90 ;;
    esac
    return
  fi
  printf '%s\n' "$@" >"$ARTIFACT_ROOT/argv"
  printf 'update\n' >>"$ARTIFACT_ROOT/events"
  if [ "$REPLACEMENT" = 1 ]; then
    printf '5678\n' >"$SYSTEMCTL_SHIM_PID_FILE"
    printf 'restart\n' >>"$SYSTEMCTL_SHIM_LOG"
  fi
  if [ "$RESIDENT_RESTART" = 1 ]; then cp "$ARTIFACT_ROOT/committed-trial.json" "$OPENCLAW_STATE_DIR/git-install/releases/.trial"; fi
  if [ "$PENDING_ACTIVATION" = 1 ]; then cat "$ARTIFACT_ROOT/command-receipt.json"; fi
  [ "$OUTCOME" = success ]
}
node() {
  if [ "$1" = --input-type=module ] || [ "$1" = scripts/e2e/lib/upgrade-survivor/first-hop-activation.mjs ] || [ "$2" = assert-status-json ]; then
    "$FIXTURE_NODE" "$@"; return
  fi
  if [ "$1" = -e ]; then printf 1000; return; fi
  [ "$1" = scripts/e2e/lib/upgrade-survivor/assertions.mjs ] || return 90
  printf '%s|%s\n' "$2" "$4" >>"$ARTIFACT_ROOT/events"
  [ "$4" = "$EXPECTED_VERSION" ] || return 91
  [ "$5" = "$last_update_observation_root" ] && [ -d "$5" ] || return 92
  case "$2" in
    assert-recoverable-update-json) [ "$6" = "$baseline_version" ] && [ "$OUTCOME" = recoverable ] ;;
    assert-successful-update-json)
      if [ "$RESIDENT_RESTART" = 1 ]; then printf resident; fi
      [ "$OUTCOME" = success ] ;;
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
printf 'resident-install:%s\n' "\${resident_install:-0}"
exit "$result_status"
`,
        "restart-result",
        root,
        expectedVersion,
        outcome,
        future ? "1" : "0",
        replacement ? "1" : "0",
        repaired ? "1" : "0",
        pluginFixture ? "base" : future ? "mobile-pairing-reconnect" : "legacy-operator-state",
        expectedSpec,
        baseline,
        candidate,
        pendingActivation ? "1" : "0",
        pluginFixture ? "1" : "0",
        residentRestart ? "1" : "0",
      ],
      {
        ...execOptions,
        env: {
          ...process.env,
          FIXTURE_NODE: process.execPath,
          FIXTURE_SETTLEMENT: settlement,
          NODE_OPTIONS:
            pendingActivation && settlement === "running"
              ? `--import=${clock}`
              : process.env.NODE_OPTIONS,
        },
      },
    );
    const settled = !pendingActivation || settlement === "succeeded";
    expect(result.status, result.stderr).toBe(
      settled &&
        (replacement || residentRestart) &&
        (!switchChannel || persistedChannel === "stable")
        ? 0
        : 1,
    );
    if (residentRestart) {
      expect(result.stdout).toContain("resident-install:1");
      expect(readFileSync(join(root, "events"), "utf8")).not.toContain("replacement|");
      return;
    }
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
      ...(pendingActivation
        ? [
            "gateway-ready",
            "update-status",
            "gateway-probe",
            ...(pluginFixture ? ["update-status"] : []),
            "gateway-stop",
          ]
        : []),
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
  writeJson(filename, result);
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
