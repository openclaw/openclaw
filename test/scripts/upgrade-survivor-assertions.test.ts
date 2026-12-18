import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { seedSavedFailureAlert } from "../../scripts/e2e/lib/upgrade-survivor/saved-failure-alert.mjs";
import { UPGRADE_SURVIVOR_ASSERTION_SCENARIOS } from "../../scripts/lib/upgrade-survivor-policy.mjs";
import { readLegacySessionStoreEntries } from "../../src/config/sessions/legacy-store-inspection.js";
import type { PluginInstallRecord } from "../../src/config/types.plugins.js";
import type { PluginUpdateOutcome } from "../../src/plugins/update.js";
import { withTempDirSync } from "../../src/test-helpers/temp-dir.js";
import { withEnv } from "../../src/test-utils/env.js";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  writePluginInspectFixture,
  type PluginInspectFixture,
} from "./plugin-inspect.test-support.js";

const testNodeExecPath = resolveTestNodeExecPath();
const testBashExecPath = process.platform === "darwin" ? "/bin/bash" : "bash";

const ASSERTIONS_PATH = "scripts/e2e/lib/upgrade-survivor/assertions.mjs";

it("requires durable legacy delivery recovery when the resident launcher bypasses the service shim", () => {
  withTempDirSync({ prefix: "openclaw-resident-delivery-" }, (root) => {
    const env = {
      ...process.env,
      OPENCLAW_STATE_DIR: root,
      OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT: root,
      OPENCLAW_UPGRADE_SURVIVOR_UPDATE_RESTART_MODE: "auto-auth",
    };
    const run = (...args: string[]) =>
      spawnSync(testNodeExecPath, [ASSERTIONS_PATH, ...args], { env, encoding: "utf8" });
    const sessionId = "legacy-pending-delivery";
    const sessionKey = "agent:ops:legacy-pending-delivery";
    mkdirSync(join(root, "agents/ops/sessions"), { recursive: true });
    const seed = run("seed-legacy-operator-pending-delivery");
    expect(seed.status, seed.stderr).toBe(0);
    const storePath = join(root, "agents/ops/sessions/sessions.json");
    const archivePath = join(root, "archived-sessions.json");
    writeFileSync(archivePath, readFileSync(storePath));
    mkdirSync(join(root, "session-sqlite-migration-runs"));
    writeFileSync(
      join(root, "session-sqlite-migration-runs/completed.json"),
      JSON.stringify({
        completedAt: new Date().toISOString(),
        targets: [
          {
            validationBeforeArchive: "passed",
            completedMoves: [{ kind: "legacy-store", sourcePath: storePath, archivePath }],
          },
        ],
      }),
    );
    const database = join(root, "agents/ops/agent/openclaw-agent.sqlite");
    mkdirSync(join(database, ".."), { recursive: true });
    using db = new DatabaseSync(database);
    db.exec(
      "CREATE TABLE session_nodes (session_key TEXT, current_session_id TEXT, entry_json TEXT); CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT)",
    );
    db.prepare("INSERT INTO session_nodes VALUES (?, ?, ?)").run(
      sessionKey,
      sessionId,
      JSON.stringify({ sessionId }),
    );
    const output = join(root, "update.log");
    writeFileSync(output, "");
    const verify = (...route: string[]) =>
      run("assert-legacy-operator-pending-delivery", output, output, ...route);

    expect(verify("resident").stderr).toContain(
      "without retaining its saved reply in recovery input",
    );
    db.prepare("INSERT INTO transcript_events VALUES (?, 1, ?)").run(
      sessionId,
      JSON.stringify({
        message: {
          role: "user",
          content: 'The interrupted final reply was captured: "Saved July reply"',
          provenance: {
            kind: "internal_system",
            sourceTool: "main_session_restart_recovery",
            sourceSessionKey: sessionKey,
          },
        },
      }),
    );
    const result = verify("resident");
    expect(result.status, result.stderr).toBe(0);
    expect(verify().stderr).toContain("legacy-operator-pending-delivery-before-start.json");
  });
});

it.each(["(params) {", "(e) {", "(e){"])(
  "injects the upgrade deadline into a built plugin owner %s",
  (signature) => {
    withTempDirSync({ prefix: "openclaw-upgrade-deadline-" }, (root) => {
      const dist = join(root, "dist");
      mkdirSync(dist);
      writeFileSync(
        join(dist, "update-command-plugins-fixture.mjs"),
        `export async function updatePluginsAfterCoreUpdate${signature} return "uninterrupted"; }`,
      );
      const error = "Update finalization timed out in plugins after 15000ms";
      writeFileSync(
        join(dist, "writer.mjs"),
        `function mutateConfigFileWithRetry() { throw new Error(${JSON.stringify(error)}); }
export { mutateConfigFileWithRetry as write };`,
      );
      execFileSync(testNodeExecPath, [
        "scripts/e2e/lib/upgrade-survivor/abandoned-update.mjs",
        "deadline-hook",
        root,
        root,
      ]);
      const driver = join(root, "driver.mjs");
      writeFileSync(
        driver,
        `import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
globalThis.setTimeout = callback => queueMicrotask(callback);
await import(pathToFileURL(${JSON.stringify(join(root, "repair-deadline-hook.mjs"))}).href);
const { updatePluginsAfterCoreUpdate } = await import(pathToFileURL(${JSON.stringify(join(dist, "update-command-plugins-fixture.mjs"))}).href);
await assert.rejects(updatePluginsAfterCoreUpdate({ configWriteOptions: {} }), { message: ${JSON.stringify(error)} });`,
      );
      execFileSync(testNodeExecPath, [driver, "update", "repair"]);
      expect(JSON.parse(readFileSync(join(root, "deadline-write-refused.json"), "utf8"))).toEqual({
        phase: "plugins",
        deadlineMs: 15_000,
        refused: true,
      });
    });
  },
);

function selectFrozenUpgradeOracle(
  root: string,
  version: string,
  baseline = "openclaw@2026.8.35",
  workingVersion?: string,
) {
  const selectedRoot = join(root, "selected");
  const selectedScenario = join(selectedRoot, "scripts/e2e/lib/upgrade-survivor");
  const selectedOracle = join(selectedRoot, ASSERTIONS_PATH);
  mkdirSync(join(selectedOracle, ".."), { recursive: true });
  writeFileSync(join(selectedRoot, "package.json"), JSON.stringify({ version }));
  writeFileSync(
    selectedOracle,
    'throw new Error("selected oracle has no serving-turn command");\n',
  );
  writeFileSync(join(selectedScenario, "run.sh"), "# selected scenario runner\n");
  for (const path of [
    "scripts/lib/npm-publish-plan.mjs",
    "scripts/windows-cmd-helpers.mjs",
    "scripts/lib/bounded-response.mjs",
    "scripts/e2e/lib/plugin-index-sqlite.mjs",
    "scripts/e2e/lib/env-limits.mjs",
    "scripts/e2e/lib/text-file-utils.mjs",
  ]) {
    mkdirSync(join(selectedRoot, path, ".."), { recursive: true });
    writeFileSync(join(selectedRoot, path), "// selected release helper\n");
  }
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", selectedRoot, ...args], { encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--quiet",
    "-m",
    "selected release contract",
  );
  const selectedSha = git("rev-parse", "HEAD");
  if (workingVersion) {
    writeFileSync(join(selectedRoot, "package.json"), JSON.stringify({ version: workingVersion }));
  }
  const source = readFileSync("scripts/e2e/upgrade-survivor-docker.sh", "utf8");
  const policy = source.slice(
    source.indexOf("UPGRADE_SCENARIO_ARGS=()"),
    source.indexOf("\nIMAGE_NAME="),
  );
  const result = spawnSync(
    testBashExecPath,
    [
      "-euo",
      "pipefail",
      "-c",
      `
source "$HARNESS_ROOT_DIR/scripts/lib/frozen-target-compat.sh"
${policy}
printf '%s\\n' "\${UPGRADE_SCENARIO_DIR:-$HARNESS_ROOT_DIR/scripts/e2e/lib/upgrade-survivor}/assertions.mjs"
printf '%s\\n' "$UPGRADE_RUNNER"
printf '%s\\n' "$UPGRADE_TRUSTED_ASSERTIONS"
printf '%s\\n' "$UPGRADE_TRUSTED_DIAGNOSTICS"
printf '%s\\n' \${UPGRADE_SCENARIO_ARGS[@]+"\${UPGRADE_SCENARIO_ARGS[@]}"}
`,
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        ROOT_DIR: selectedRoot,
        HARNESS_ROOT_DIR: process.cwd(),
        OPENCLAW_SELECTED_SHA: selectedSha,
        OPENCLAW_TOOLING_SHA: "f".repeat(40),
        OPENCLAW_ALLOW_FROZEN_TARGET_SCENARIO_OMISSIONS: "1",
        OPENCLAW_UPGRADE_SURVIVOR_BASELINE_SPEC: baseline,
        TMPDIR: root,
      },
    },
  );
  const [oracle, runner, trustedAssertions, trustedDiagnostics, ...mounts] = result.stdout
    .trim()
    .split("\n")
    .filter(Boolean);
  const stagedScenario = mounts[0] === "-v" ? mounts[1]?.split(":", 1)[0] : undefined;
  return {
    result,
    oracle,
    runner,
    trustedAssertions,
    trustedDiagnostics,
    mounts,
    selectedOracle,
    selectedScenario,
    stagedScenario,
  };
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

const RECOVERABLE_UPDATE = {
  status: "error",
  mode: "npm",
  reason: "post-update-plugins",
  before: { version: "2026.7.1-2" },
  after: { version: "2026.8.1" },
  steps: [
    { name: "global update", exitCode: 0 },
    { name: "global install swap", exitCode: 0 },
    { name: "openclaw doctor", exitCode: 0 },
  ],
  postUpdate: {
    plugins: {
      status: "error",
      changed: false,
      reason: "post-plugin-doctor-invalid-config",
      warnings: [
        {
          reason:
            'Plugin "discord" requires capability consent. Use openclaw plugins install or openclaw plugins enable with --accept-capabilities, then retry.',
          message:
            'Plugin "discord" requires capability consent. Use openclaw plugins install or openclaw plugins enable with --accept-capabilities, then retry.',
        },
        {
          reason: "Config remained invalid after updated plugin migrations.",
          message:
            "Post-update plugin migration did not produce a valid config; refusing to restart.",
        },
      ],
      sync: { changed: false, switchedToBundled: [], switchedToNpm: [], warnings: [], errors: [] },
      npm: { changed: false, outcomes: [] },
      integrityDrifts: [],
    },
  },
};

function runJsonAssertion(command: string, value: unknown, ...args: string[]) {
  return runJsonTextAssertion(command, `${JSON.stringify(value, null, 2)}\n`, ...args);
}

function runJsonTextAssertion(command: string, contents: string, ...args: string[]) {
  const root = mkdtempSync(join(tmpdir(), "openclaw-upgrade-json-"));
  const file = join(root, "result.json");
  writeFileSync(file, contents);
  const result = spawnSync(
    testNodeExecPath,
    [
      ASSERTIONS_PATH,
      command,
      file,
      ...args,
      ...(command === "assert-recoverable-update-json" ? ["", "2026.7.1-2"] : []),
    ],
    {
      encoding: "utf8",
    },
  );
  rmSync(root, { force: true, recursive: true });
  return result;
}

function runPrefixedJsonAssertion(command: string, value: unknown, ...args: string[]) {
  return runJsonTextAssertion(
    command,
    `Stopped legacy service before update\n${JSON.stringify(value)}\n`,
    ...args,
  );
}

function withPluginResult(patch: Record<string, unknown>) {
  return {
    ...RECOVERABLE_UPDATE,
    postUpdate: { plugins: { ...RECOVERABLE_UPDATE.postUpdate.plugins, ...patch } },
  };
}

function missingCodexUpdateResult(source: "npm" | "clawhub" | "fallback") {
  const finalMessage =
    source === "npm"
      ? 'Failed to install missing configured plugin "codex" from @openclaw/codex: Package not found on npm: @openclaw/codex@2026.9.4. See https://docs.openclaw.ai/tools/plugin for installable plugins.'
      : 'Failed to install missing configured plugin "codex" from clawhub:@openclaw/codex: Package not found on ClawHub.';
  const messages =
    source === "fallback"
      ? ["@openclaw/codex unavailable; using clawhub:@openclaw/codex instead.", finalMessage]
      : [finalMessage];
  const outcomes: PluginUpdateOutcome[] = [
    ...["discord", "whatsapp"].map((pluginId): PluginUpdateOutcome => ({
      pluginId,
      status: "updated",
      nextVersion: "2026.9.4",
      message: `Repaired ${pluginId}.`,
    })),
    ...messages.map((message): PluginUpdateOutcome => ({
      pluginId: "codex",
      status: "error",
      message,
    })),
  ];
  const errors: string[] = [];
  const integrityDrifts: Array<{ pluginId: string }> = [];
  return {
    status: "ok",
    before: { version: "2026.9.2" },
    after: { version: "2026.9.4" },
    steps: [
      { name: "global update", exitCode: 0 },
      { name: "global install swap", exitCode: 0 },
      { name: "openclaw doctor", exitCode: 0 },
    ],
    run: { status: "succeeded" },
    postUpdate: {
      plugins: {
        status: "warning",
        warnings: messages.map((message) => ({
          pluginId: "codex",
          reason: message,
          message:
            'Plugin "codex" could not be updated. Run `openclaw plugins update codex` to retry.',
          guidance: ["openclaw plugins update codex"],
        })),
        sync: { errors },
        npm: { outcomes },
        integrityDrifts,
      },
    },
  };
}

describe("upgrade recovery result assertions", () => {
  const lifecycle = {
    runId: "00000000-0000-4000-8000-000000000000",
    phase: "finished",
    status: "succeeded",
    after: { version: "2026.11.16-first-hop.0" },
    steps: [
      { step: "activating", status: "completed" },
      { step: "notice:activating", status: "skipped" },
    ],
  };
  it("accepts already-current but not a claimed activation without a trial", () => {
    withTempDirSync({ prefix: "qa-update-status-" }, (root) => {
      const build = { version: lifecycle.after.version, buildId: "selected" };
      const candidate = join(root, "candidate.json");
      const receipt = join(root, "update.json");
      writeJson(candidate, build);
      const verify = () =>
        runJsonAssertion(
          "assert-status-json",
          { rpc: { ok: true, server: build } },
          candidate,
          join(root, ".trial"),
          receipt,
        );
      writeJson(receipt, { ...lifecycle, status: "skipped", reason: "already-current" });
      expect(verify().status).toBe(0);
      writeJson(receipt, lifecycle);
      expect(verify().stderr).toContain("without a launcher trial");
      writeJson(receipt, { status: "ok", run: lifecycle });
      expect(verify().stderr).toContain("without a launcher trial");
      const swap = {
        status: "ok",
        mode: "npm",
        steps: [{ name: "global install swap", exitCode: 0 }],
        run: lifecycle,
      };
      writeJson(receipt, swap);
      expect(verify().status).toBe(0);
      swap.steps = [{ name: "package-swap", exitCode: 0 }];
      writeJson(receipt, swap);
      expect(verify().status).toBe(0);
      writeJson(receipt, {
        ...swap,
        run: { ...lifecycle, phase: "activating", status: "running" },
      });
      expect(verify().stderr).toContain("without a launcher trial");
      writeJson(receipt, { ...swap, steps: [{ name: "package-swap", exitCode: 1 }] });
      expect(verify().stderr).toContain("without a launcher trial");
    });
  });
  it.each([
    { name: "terminal success", patch: {}, status: 0 },
    { name: "prepared activation", patch: { phase: "activating", status: "running" }, status: 1 },
    {
      name: "failed step",
      patch: { steps: [{ step: "activating", status: "failed" }] },
      status: 1,
    },
  ])("classifies lifecycle receipts: $name", ({ patch, status }) => {
    const result = runJsonAssertion(
      "assert-successful-update-json",
      { ...lifecycle, ...patch },
      lifecycle.after.version,
    );
    expect(result.status, result.stderr).toBe(status);
  });

  it.each([true, false])(
    "requires serving Gateway verification for resident restart: %s",
    (ready) => {
      const version = lifecycle.after.version;
      const buildId = "fixture-build";
      const result = runJsonAssertion(
        "assert-successful-update-json",
        {
          ...lifecycle,
          target: { version },
          after: { version, buildId },
          verification: {
            runningVersion: version,
            runningBuildId: buildId,
            booted: true,
            coreReady: ready,
            serviceRunning: true,
            versionMatch: true,
          },
        },
        version,
        "",
        "1",
      );
      expect(result.status, result.stderr).toBe(ready ? 0 : 1);
      expect(result.stdout).toBe(ready ? "resident" : "");
    },
  );

  it.each([
    { name: "skipped startup", patch: {}, succeeds: true },
    { name: "failed startup", patch: { exitCode: 1 }, succeeds: false },
    { name: "unclassified skip", patch: { advisory: undefined }, succeeds: false },
    { name: "another step", patch: { name: "database migration" }, succeeds: false },
    { name: "timeout", patch: { termination: "timeout" }, succeeds: false },
    { name: "signal", patch: { signal: "SIGTERM" }, succeeds: false },
    { name: "killed process", patch: { killed: true }, succeeds: false },
    { name: "truncated output", patch: { outputLimitExceeded: true }, succeeds: false },
    {
      name: "failure facts",
      patch: { failureFacts: [{ code: "startup-failed" }] },
      succeeds: false,
    },
  ])("classifies activated Gateway $name", ({ patch, succeeds }) => {
    const result = runJsonAssertion(
      "assert-successful-update-json",
      {
        status: "ok",
        after: { version: "2026.11.5" },
        steps: [
          {
            name: "activated-gateway-startup",
            exitCode: null,
            advisory: {
              kind: "recoverable-maintenance",
              message:
                "This profile does not configure a local Gateway; the activated release was not started.",
            },
            ...patch,
          },
        ],
        postUpdate: { plugins: { status: "ok", sync: { errors: [] }, npm: { outcomes: [] } } },
      },
      "2026.11.5",
    );
    expect(result.status, result.stderr).toBe(succeeds ? 0 : 1);
    if (!succeeds) {
      expect(result.stderr).toContain("successful update contained a failed core step");
    }
  });

  it.each<{
    name: string;
    patch?: Record<string, unknown>;
    omitStartup?: boolean;
    startupExitCode?: number;
    succeeds: boolean;
  }>([
    { name: "completed startup with cleanup advisory", succeeds: true },
    { name: "missing advisory", patch: { advisory: undefined }, succeeds: false },
    { name: "wrong advisory", patch: { advisory: { kind: "other" } }, succeeds: false },
    { name: "another cleanup step", patch: { name: "candidate-doctor-cleanup" }, succeeds: false },
    { name: "cleanup execution failure", patch: { exitCode: 13 }, succeeds: false },
    { name: "cleanup timeout", patch: { termination: "timeout" }, succeeds: false },
    { name: "cleanup signal", patch: { signal: "SIGTERM" }, succeeds: false },
    { name: "killed cleanup", patch: { killed: true }, succeeds: false },
    { name: "truncated cleanup output", patch: { outputLimitExceeded: true }, succeeds: false },
    {
      name: "cleanup failure facts",
      patch: { failureFacts: [{ code: "cleanup-failed" }] },
      succeeds: false,
    },
    { name: "missing primary startup", omitStartup: true, succeeds: false },
    { name: "failed primary startup", startupExitCode: 1, succeeds: false },
  ])(
    "classifies $name without hiding failed core steps",
    ({ patch, omitStartup, startupExitCode = 0, succeeds }) => {
      const report = {
        status: "ok",
        after: { version: "2026.10.3" },
        steps: [
          ...(omitStartup
            ? []
            : [{ name: "candidate-gateway-startup", exitCode: startupExitCode }]),
          {
            name: "candidate-gateway-startup-cleanup",
            exitCode: null,
            advisory: {
              kind: "recoverable-maintenance",
              message:
                "Update cleanup deadline elapsed before process close and termination requests both completed. Update validation results are unchanged.",
            },
            ...patch,
          },
        ],
        postUpdate: { plugins: { status: "ok", sync: { errors: [] }, npm: { outcomes: [] } } },
      };
      const result = runJsonAssertion("assert-successful-update-json", report, "2026.10.3");
      expect(result.status, result.stderr).toBe(succeeds ? 0 : 1);
      if (!succeeds) {
        expect(result.stderr).toContain("successful update contained a failed core step");
      }
    },
  );

  it.each([
    { name: "completed informational inspection", patch: {}, succeeds: true },
    { name: "warning", patch: { doctorLintFindings: [{ severity: "warning" }] }, succeeds: false },
    { name: "error", patch: { doctorLintFindings: [{ severity: "error" }] }, succeeds: false },
    { name: "missing findings", patch: { doctorLintFindings: undefined }, succeeds: false },
    { name: "empty findings", patch: { doctorLintFindings: [] }, succeeds: false },
    { name: "another step", patch: { name: "database migration" }, succeeds: false },
    { name: "unclassified failure", patch: { advisory: undefined }, succeeds: false },
    { name: "execution failure", patch: { exitCode: 13 }, succeeds: false },
    { name: "timeout", patch: { termination: "timeout" }, succeeds: false },
    { name: "signal", patch: { signal: "SIGTERM" }, succeeds: false },
    { name: "killed process", patch: { killed: true }, succeeds: false },
    { name: "truncated output", patch: { outputLimitExceeded: true }, succeeds: false },
    {
      name: "failure facts",
      patch: { failureFacts: [{ code: "inspection-failed" }] },
      succeeds: false,
    },
  ])(
    "classifies a post-activation $name without changing update success",
    ({ patch, succeeds }) => {
      const report = {
        status: "ok",
        after: { version: "2026.10.3" },
        steps: [
          { name: "global install swap", exitCode: 0 },
          {
            name: "post-activation doctor inspections",
            exitCode: 1,
            termination: "exit",
            signal: null,
            killed: false,
            outputLimitExceeded: false,
            advisory: {
              kind: "recoverable-maintenance",
              message: "Deferred Doctor inspections reported 1 advisory finding after restart.",
            },
            doctorLintFindings: [
              {
                checkId: "core/doctor/command-owner",
                severity: "info",
                message: "Owner guidance.",
              },
            ],
            ...patch,
          },
        ],
        postUpdate: { plugins: { status: "ok", sync: { errors: [] }, npm: { outcomes: [] } } },
      };
      const result = runJsonAssertion("assert-successful-update-json", report, "2026.10.3");
      expect(result.status, result.stderr).toBe(succeeds ? 0 : 1);
      if (!succeeds) {
        expect(result.stderr).toContain("successful update contained a failed core step");
      }
    },
  );

  it.each([false, true])("classifies missing Codex with consent failure=%s", (consentFailure) => {
    const report = missingCodexUpdateResult("fallback");
    if (consentFailure) {
      report.postUpdate.plugins.npm.outcomes = report.postUpdate.plugins.npm.outcomes.map(
        (outcome) =>
          outcome.pluginId === "codex" && outcome.status === "error"
            ? { ...outcome, code: "PLUGIN_CAPABILITY_CONSENT_REQUIRED" }
            : outcome,
      );
    }
    const result = withEnv(
      { OPENCLAW_UPGRADE_SURVIVOR_SCENARIO: "missing-configured-plugin-migration" },
      () => runJsonAssertion("assert-successful-update-json", report, "2026.9.4"),
    );
    if (consentFailure) {
      expect(result.status).not.toBe(0);
    } else {
      expect(result.status, result.stderr).toBe(0);
    }
  });

  it("rejects missing-Codex history with reversed history", () => {
    const report = missingCodexUpdateResult("fallback");
    const outcomes = report.postUpdate.plugins.npm.outcomes;
    const transition = outcomes[2]!;
    outcomes.splice(2, 2, outcomes[3]!, transition);
    report.postUpdate.plugins.warnings[0]!.reason = transition.message;
    report.postUpdate.plugins.warnings[0]!.pluginId = transition.pluginId;
    const result = withEnv(
      { OPENCLAW_UPGRADE_SURVIVOR_SCENARIO: "missing-configured-plugin-migration" },
      () => runJsonAssertion("assert-successful-update-json", report, "2026.9.4"),
    );
    expect(result.status).not.toBe(0);
  });

  it("accepts only a completed core swap stranded on capability consent", () => {
    expect(
      runPrefixedJsonAssertion("assert-recoverable-update-json", RECOVERABLE_UPDATE, "2026.8.1")
        .status,
    ).toBe(0);
    const consentError =
      'Plugin "discord" requires capability consent. Use openclaw plugins install or openclaw plugins enable with --accept-capabilities, then retry.';
    const consentOutcome = {
      pluginId: "discord",
      status: "error",
      code: "PLUGIN_CAPABILITY_CONSENT_REQUIRED",
    };
    const typedConsentResult = withPluginResult({
      reason: undefined,
      warnings: [],
      npm: { outcomes: [consentOutcome] },
    });
    const validResults = [
      RECOVERABLE_UPDATE,
      withPluginResult({ warnings: [], sync: { errors: [consentError] } }),
      withPluginResult({ warnings: [], npm: { outcomes: [consentOutcome] } }),
      typedConsentResult,
    ];
    for (const value of validResults) {
      const result = runJsonAssertion("assert-recoverable-update-json", value, "2026.8.1");
      expect(result.status, result.stderr).toBe(0);
      expect(runJsonAssertion("assert-successful-update-json", value, "2026.8.1").status).not.toBe(
        0,
      );
    }

    const invalidResults = [
      withPluginResult({ reason: undefined }),
      ...[
        { npm: { outcomes: [consentOutcome, { ...consentOutcome, code: "INSTALL_FAILED" }] } },
        { npm: { outcomes: [{ ...consentOutcome, code: undefined }] } },
        { npm: { outcomes: [{ ...consentOutcome, pluginId: "unreviewed" }] } },
        { reason: "registry-timeout" },
        { reason: null },
      ].map((patch) => withPluginResult({ ...typedConsentResult.postUpdate.plugins, ...patch })),
      { ...RECOVERABLE_UPDATE, reason: "global-update-failed" },
      { ...RECOVERABLE_UPDATE, after: { version: "2026.7.1-2" } },
      {
        ...RECOVERABLE_UPDATE,
        steps: RECOVERABLE_UPDATE.steps.map((step, index) =>
          index === 0 ? { ...step, exitCode: 1 } : step,
        ),
      },
      { ...RECOVERABLE_UPDATE, postUpdate: { plugins: { reason: "registry-timeout" } } },
      withPluginResult({ sync: { errors: [consentError, "registry unavailable"] } }),
      withPluginResult({ npm: { outcomes: [{ status: "error", code: "EIO" }] } }),
      withPluginResult({ integrityDrifts: [{ pluginId: "discord" }] }),
      ...["sync", "npm", "integrityDrifts"].map((field) =>
        withPluginResult({ [field]: undefined }),
      ),
    ];
    for (const value of invalidResults) {
      expect(runJsonAssertion("assert-recoverable-update-json", value, "2026.8.1").status).not.toBe(
        0,
      );
    }
  });
});

function writeMigratedSessionState(stateDir: string): undefined {
  const agentSessionsDir = join(stateDir, "agents", "main", "sessions");
  const agentDbDir = join(stateDir, "agents", "main", "agent");
  mkdirSync(agentSessionsDir, { recursive: true });
  mkdirSync(agentDbDir, { recursive: true });

  const db = new DatabaseSync(join(agentDbDir, "openclaw-agent.sqlite"));
  try {
    db.exec(`
      CREATE TABLE session_nodes (
        session_key TEXT PRIMARY KEY,
        current_session_id TEXT NOT NULL,
        entry_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE session_windows (
        session_id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE transcript_events (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        event_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, seq),
        FOREIGN KEY (session_id) REFERENCES session_windows(session_id) ON DELETE CASCADE
      );
    `);
    const insertSession = db.prepare(`
      INSERT INTO session_windows (session_id, session_key, created_at, updated_at)
      VALUES (?, ?, ?, ?)
    `);
    const insertEntry = db.prepare(`
      INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at)
      VALUES (?, ?, ?, ?)
    `);
    const insertTranscript = db.prepare(`
      INSERT INTO transcript_events (session_id, seq, event_json, created_at)
      VALUES (?, ?, ?, ?)
    `);
    for (const [sessionKey, { sessionId, ...entry }] of Object.entries(
      createMigratedSessionStore(),
    )) {
      insertSession.run(sessionId, sessionKey, 1710000000000, 1710000000000);
      insertEntry.run(sessionKey, sessionId, JSON.stringify(entry), 1710000000000);
      insertTranscript.run(
        sessionId,
        1,
        JSON.stringify({ type: "session", id: sessionId }),
        1710000000000,
      );
    }
  } finally {
    db.close();
  }
}

function createMigratedSessionStore(options: { includePrompt?: boolean } = {}) {
  return {
    "agent:main:main": {
      sessionId: "upgrade-main-session",
      ...(options.includePrompt !== false && {
        skillsSnapshot: { prompt: "legacy prompt survives as metadata" },
      }),
    },
    "agent:main:+15551234567": { sessionId: "upgrade-direct-session" },
    "agent:main:slack:channel:cupgrade": { sessionId: "upgrade-group-session" },
    "agent:main:subagent:upgrade-policy-child": {
      sessionId: "upgrade-policy-child",
      spawnedBy: "agent:main:main",
      spawnDepth: 1,
      inheritedToolPolicyVersion: 1,
      inheritedToolAllow: ["message"],
    },
  };
}

function writeMigratedSessionFiles(
  stateDir: string,
  options: { includePrompt?: boolean } = {},
): void {
  const agentSessionsDir = join(stateDir, "agents", "main", "sessions");
  mkdirSync(agentSessionsDir, { recursive: true });
  const store = createMigratedSessionStore(options);
  writeJson(join(agentSessionsDir, "sessions.json"), store);
  for (const { sessionId } of Object.values(store)) {
    writeFileSync(
      join(agentSessionsDir, `${sessionId}.jsonl`),
      `${JSON.stringify({ type: "session", id: sessionId })}\n`,
    );
  }
}

function writeLegacyCacheSessionState(
  stateDir: string,
  options: { empty?: boolean; includePrompt?: boolean; replaceNodes?: boolean } = {},
) {
  const dbPath = join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    if (options.replaceNodes) {
      db.exec("DROP TABLE session_nodes;");
    }
    db.exec(`
      CREATE TABLE cache_entries (
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL
      );
    `);
    if (options.empty) {
      return;
    }
    const insert = db.prepare(
      "INSERT INTO cache_entries (scope, key, value_json) VALUES (?, ?, ?)",
    );
    for (const [key, entry] of Object.entries(createMigratedSessionStore(options))) {
      insert.run("session_entries", key, JSON.stringify(entry));
    }
  } finally {
    db.close();
  }
}

function writeLegacySessionEntriesState(stateDir: string): void {
  const dbPath = join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      DROP TABLE session_nodes;
      CREATE TABLE session_entries (
        session_key TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        entry_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    const insert = db.prepare(`
      INSERT INTO session_entries (session_key, session_id, entry_json, updated_at)
      VALUES (?, ?, ?, ?)
    `);
    for (const [key, entry] of Object.entries(createMigratedSessionStore())) {
      insert.run(key, entry.sessionId, JSON.stringify(entry), 1710000000000);
    }
  } finally {
    db.close();
  }
}

function writeSharedRuntimeCaches(stateDir: string, versioned = false): void {
  const roots = ["discord", "telegram", "whatsapp"].map((plugin) =>
    join(plugin, ".openclaw-runtime-deps-copy-stale"),
  );
  if (versioned) {
    roots.push(
      ...["discord", "feishu", "telegram", "whatsapp"].map(
        (plugin) => `openclaw-2026.6.1-${plugin}`,
      ),
    );
  }
  for (const root of roots) {
    const dir = join(stateDir, "plugin-runtime-deps", root, "node_modules", "stale-sentinel");
    mkdirSync(dir, { recursive: true });
    writeJson(join(dir, "package.json"), { name: "stale-sentinel", version: "0.0.0" });
  }
}

function runSessionStateAssertion(
  setup: (stateDir: string) => NodeJS.ProcessEnv | undefined,
  options: { scenario?: string; commands?: string[] } = {},
): void {
  withTempDirSync({ prefix: "openclaw-upgrade-survivor-session-state-" }, (root) => {
    const stateDir = join(root, "state");
    const workspace = join(root, "workspace");
    mkdirSync(join(stateDir, "agents", "main", "sessions"), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "IDENTITY.md"), "# survivor\n");
    writeJson(join(stateDir, "agents", "main", "sessions", "legacy-session.json"), {
      id: "legacy-session",
    });
    writeSharedRuntimeCaches(stateDir, options.scenario === "versioned-runtime-deps");
    const fixtureEnv = setup(stateDir);
    for (const command of options.commands ?? ["assert-state"]) {
      execFileSync(testNodeExecPath, [ASSERTIONS_PATH, command], {
        env: {
          ...process.env,
          ...fixtureEnv,
          OPENCLAW_STATE_DIR: stateDir,
          OPENCLAW_TEST_WORKSPACE_DIR: workspace,
          OPENCLAW_UPGRADE_SURVIVOR_SCENARIO: options.scenario ?? "base",
          OPENCLAW_UPGRADE_SURVIVOR_BASELINE_VERSION: "2026.6.1",
        },
        stdio: "pipe",
      });
    }
  });
}

function seedSessionSourceFixture(stateDir: string, scenario = "base", missingPath = false) {
  const root = join(stateDir, "..");
  const env = {
    ...process.env,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: join(root, "openclaw.json"),
    OPENCLAW_TEST_WORKSPACE_DIR: join(root, "workspace"),
    OPENCLAW_UPGRADE_SURVIVOR_SCENARIO: scenario,
    OPENCLAW_UPGRADE_SURVIVOR_UPDATE_RESTART_MODE: "manual",
    OPENCLAW_UPGRADE_SURVIVOR_RUNTIME_ROOT: root,
    OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT: join(root, "artifacts"),
    OPENCLAW_UPGRADE_SURVIVOR_MISSING_LOAD_PATH_SEEDED: "",
  };
  writeJson(env.OPENCLAW_CONFIG_PATH, { plugins: { allow: [], entries: {} } });
  env.OPENCLAW_UPGRADE_SURVIVOR_MISSING_LOAD_PATH_SEEDED = execFileSync(
    testBashExecPath,
    [
      "-euc",
      `source scripts/e2e/lib/upgrade-survivor/missing-load-path.sh
SCENARIO="$OPENCLAW_UPGRADE_SURVIVOR_SCENARIO"
UPDATE_RESTART_MODE="$OPENCLAW_UPGRADE_SURVIVOR_UPDATE_RESTART_MODE"
baseline_version=2026.9.3
phase() { shift; "$@"; }
${missingPath ? "run_missing_load_path_fixture seed" : ""}
"$1" "$2" seed
printf '%s' "\${OPENCLAW_UPGRADE_SURVIVOR_MISSING_LOAD_PATH_SEEDED:-}"
`,
      "survivor-session-source-seed",
      testNodeExecPath,
      ASSERTIONS_PATH,
    ],
    { env, encoding: "utf8" },
  ).trim();
  return env;
}

function assertConfiguredPluginState(params: { installPath?: string } = {}): void {
  withTempDirSync({ prefix: "openclaw-upgrade-survivor-" }, (root) => {
    const stateDir = join(root, "state");
    const workspace = join(root, "workspace");
    const matrixInstallDir = params.installPath ?? join(stateDir, "extensions", "matrix");
    mkdirSync(join(stateDir, "agents", "main", "sessions"), { recursive: true });
    mkdirSync(join(stateDir, "plugins"), { recursive: true });
    mkdirSync(matrixInstallDir, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "IDENTITY.md"), "# survivor\n");
    writeJson(join(stateDir, "agents", "main", "sessions", "legacy-session.json"), {
      id: "legacy-session",
    });
    writeMigratedSessionState(stateDir);
    writeSharedRuntimeCaches(stateDir);
    writeJson(join(matrixInstallDir, "package.json"), {
      name: "@openclaw/matrix",
      version: "2026.11.5-beta.1",
    });
    writeJson(join(stateDir, "plugins", "installs.json"), {
      installRecords: {
        matrix: {
          source: "clawhub",
          spec: "clawhub:@openclaw/matrix@beta",
          installPath: matrixInstallDir,
          clawhubPackage: "@openclaw/matrix",
          clawhubChannel: "official",
          artifactKind: "npm-pack",
        },
      },
      plugins: [{ pluginId: "matrix", enabled: true }],
    });
    const coveragePath = join(root, "coverage.json");
    writeJson(coveragePath, {
      acceptedIntents: ["configured-plugin-installs"],
    });

    for (const args of [
      ["assert-baseline-plugin", "2026.11.5-beta.1", "matrix", "beta"],
      ["assert-state"],
    ]) {
      execFileSync(testNodeExecPath, [ASSERTIONS_PATH, ...args], {
        env: {
          ...process.env,
          OPENCLAW_STATE_DIR: stateDir,
          OPENCLAW_TEST_WORKSPACE_DIR: workspace,
          OPENCLAW_UPGRADE_SURVIVOR_CONFIG_COVERAGE_JSON: coveragePath,
          OPENCLAW_UPGRADE_SURVIVOR_SCENARIO: "configured-plugin-installs",
        },
        stdio: "pipe",
      });
    }
  });
}

function assertConfig(params: {
  acceptedIntents: string[];
  baselineVersion?: string;
  baselineSkillLibraryToolSplit?: boolean;
  config: unknown;
  scenario: string;
  stage?: "baseline" | "survival";
  updateChannel?: string;
}): void {
  withTempDirSync({ prefix: "openclaw-upgrade-survivor-config-" }, (root) => {
    const configPath = join(root, "openclaw.json");
    const coveragePath = join(root, "coverage.json");
    writeJson(configPath, params.config);
    writeJson(coveragePath, {
      acceptedIntents: params.acceptedIntents,
      baselineVersion: params.baselineVersion,
      baselineSkillLibraryToolSplit: params.baselineSkillLibraryToolSplit,
    });

    execFileSync(testNodeExecPath, [ASSERTIONS_PATH, "assert-config"], {
      env: {
        ...process.env,
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_UPGRADE_SURVIVOR_CONFIG_COVERAGE_JSON: coveragePath,
        OPENCLAW_UPGRADE_SURVIVOR_SCENARIO: params.scenario,
        OPENCLAW_UPGRADE_SURVIVOR_ASSERT_STAGE: params.stage ?? "survival",
        OPENCLAW_UPGRADE_SURVIVOR_UPDATE_CHANNEL: params.updateChannel ?? "",
      },
      stdio: "pipe",
    });
  });
}

const ACCEPTED_SURFACE = {
  channels: [],
  providers: [],
  tools: [],
  contracts: [],
  hooks: [],
  mcpServers: [],
  cliCommands: [],
  cliBackends: [],
  skills: [],
  dangerousConfigFlags: [],
};

function acceptedSurfaceHash(): string {
  return createHash("sha256").update(JSON.stringify(ACCEPTED_SURFACE)).digest("hex");
}

function recordOfficialAcceptance(records: Record<string, PluginInstallRecord>) {
  Object.assign(records.discord!, {
    acceptedSurface: ACCEPTED_SURFACE,
    acceptedSurfaceHash: acceptedSurfaceHash(),
    acceptedSurfaceAt: "2026-08-27T00:00:00.000Z",
    acceptedSurfaceIntegrity: records.discord!.integrity,
  });
}

function assertCompanionPluginRecords(
  mutate?: (
    records: Record<string, PluginInstallRecord>,
    installPaths: Record<"codex" | "discord" | "whatsapp", string>,
  ) => void,
  capabilityConsentSupported = true,
  recoveryPluginIds?: string[],
  options: {
    mutateInspection?: (inspections: Record<string, PluginInspectFixture>) => void;
    isolateAssertionRuntime?: boolean;
  } = {},
): void {
  withTempDirSync({ prefix: "openclaw-upgrade-survivor-companions-" }, (root) => {
    const stateDir = join(root, "state");
    const version = "2026.8.1";
    const discordInstallPath = join(
      stateDir,
      "npm",
      "projects",
      "discord",
      "node_modules",
      "@openclaw",
      "discord",
    );
    const codexInstallPath = join(
      stateDir,
      "npm",
      "projects",
      "codex",
      "node_modules",
      "@openclaw",
      "codex",
    );
    const whatsappInstallPath = join(stateDir, "extensions", "whatsapp");
    for (const [installPath, packageName] of [
      [discordInstallPath, "@openclaw/discord"],
      [whatsappInstallPath, "@openclaw/whatsapp"],
      [codexInstallPath, "@openclaw/codex"],
    ] as const) {
      mkdirSync(installPath, { recursive: true });
      writeJson(join(installPath, "package.json"), { name: packageName, version });
    }
    const npmIntegrity = "sha512-upgrade-survivor";
    const clawpackSha256 = "a".repeat(64);
    const consent = (integrity: string) => ({
      acceptedSurface: ACCEPTED_SURFACE,
      acceptedSurfaceHash: acceptedSurfaceHash(),
      acceptedSurfaceAt: "2026-08-27T00:00:00.000Z",
      acceptedSurfaceIntegrity: integrity,
    });
    const records: Record<string, PluginInstallRecord> = {
      discord: {
        source: "npm",
        spec: `@openclaw/discord@${version}`,
        resolvedName: "@openclaw/discord",
        resolvedVersion: version,
        integrity: npmIntegrity,
        installPath: discordInstallPath,
        ...(recoveryPluginIds
          ? {
              sourcePath: join(root, "unverified-plugin.tgz"),
              artifactKind: "npm-pack" as const,
              ...(capabilityConsentSupported ? consent(npmIntegrity) : {}),
            }
          : {}),
      },
      whatsapp: {
        source: "clawhub",
        spec: `clawhub:@openclaw/whatsapp@${version}`,
        version,
        clawhubPackage: "@openclaw/whatsapp",
        clawhubChannel: "official",
        clawhubUrl: "http://127.0.0.1:18765",
        artifactKind: "npm-pack",
        clawpackSha256,
        installPath: whatsappInstallPath,
        ...(capabilityConsentSupported ? consent(clawpackSha256) : {}),
      },
      codex: {
        source: "npm",
        spec: `@openclaw/codex@${version}`,
        resolvedName: "@openclaw/codex",
        resolvedVersion: version,
        integrity: npmIntegrity,
        installPath: codexInstallPath,
        ...(recoveryPluginIds
          ? {
              sourcePath: join(root, "unverified-plugin.tgz"),
              artifactKind: "npm-pack" as const,
              ...(capabilityConsentSupported ? consent(npmIntegrity) : {}),
            }
          : {}),
      },
    };
    mutate?.(records, {
      codex: codexInstallPath,
      discord: discordInstallPath,
      whatsapp: whatsappInstallPath,
    });
    mkdirSync(join(stateDir, "plugins"), { recursive: true });
    writeJson(join(stateDir, "plugins", "installs.json"), { installRecords: records });
    const updateFile = join(root, "update.json");
    if (recoveryPluginIds) {
      writeJson(updateFile, {
        ...RECOVERABLE_UPDATE,
        postUpdate: {
          plugins: {
            ...RECOVERABLE_UPDATE.postUpdate.plugins,
            warnings: recoveryPluginIds.map((pluginId) => ({
              reason: `Plugin "${pluginId}" requires capability consent. Use openclaw plugins install or openclaw plugins enable with --accept-capabilities, then retry.`,
              message: `Plugin "${pluginId}" requires capability consent. Use openclaw plugins install or openclaw plugins enable with --accept-capabilities, then retry.`,
            })),
          },
        },
      });
    }
    const bin = join(root, "bin");
    const fixtureEnv = writePluginInspectFixture(bin, records, options.mutateInspection);
    let assertionsPath = ASSERTIONS_PATH;
    if (options.isolateAssertionRuntime) {
      const isolatedScripts = join(root, "production-assertion-runtime", "scripts");
      const isolatedLib = join(isolatedScripts, "e2e", "lib");
      cpSync("scripts/e2e/lib", isolatedLib, { recursive: true });
      const updateOracle = "extensions/qa-lab/update-oracle.ts";
      cpSync(updateOracle, join(isolatedScripts, "..", updateOracle));
      mkdirSync(join(isolatedScripts, "lib"), { recursive: true });
      for (const file of [
        "release-version.mjs",
        "sqlite-transcript-payload.mjs",
        "update-receipt.mjs",
        "upgrade-survivor-policy.mjs",
        "upgrade-survivor-scenarios.json",
      ]) {
        cpSync(join("scripts/lib", file), join(isolatedScripts, "lib", file));
      }
      cpSync(
        "scripts/prepublish-plugin-registry-artifact.mjs",
        join(isolatedScripts, "prepublish-plugin-registry-artifact.mjs"),
      );
      cpSync("scripts/windows-cmd-helpers.mjs", join(isolatedScripts, "windows-cmd-helpers.mjs"));
      assertionsPath = join(isolatedLib, "upgrade-survivor", "assertions.mjs");
    }
    execFileSync(
      testNodeExecPath,
      [
        assertionsPath,
        ...(recoveryPluginIds
          ? ["assert-recovered-plugin-installs", updateFile, version, "", "2026.7.1-2"]
          : ["assert-companion-installs", version, capabilityConsentSupported ? "1" : "0"]),
      ],
      {
        cwd: options.isolateAssertionRuntime ? root : undefined,
        env: {
          ...process.env,
          ...fixtureEnv,
          OPENCLAW_STATE_DIR: stateDir,
          PATH: options.isolateAssertionRuntime ? "" : fixtureEnv.PATH,
        },
        stdio: "pipe",
      },
    );
  });
}

describe("upgrade survivor assertions", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  it("accepts saved-alert order compaction without accepting lost or changed saved state", async () => {
    const root = tempDirs.make("openclaw-saved-alert-order-");
    mkdirSync(join(root, "state"));
    using db = new DatabaseSync(join(root, "state/openclaw.sqlite"));
    db.exec(`
      CREATE TABLE cron_jobs (
        store_key TEXT, job_id TEXT PRIMARY KEY, sort_order INTEGER, updated_at INTEGER,
        job_json TEXT, owner_agent_id TEXT DEFAULT 'main',
        grant_definition_revision TEXT DEFAULT 'revision',
        grant_definition_generation INTEGER DEFAULT 1,
        grant_definition_updated_at INTEGER DEFAULT 100,
        state_json TEXT DEFAULT '{}', runtime_updated_at_ms INTEGER DEFAULT 100
      )
    `);
    const ownerKey = "agent:main:saved-alert-upgrade";
    const job = {
      id: "a-alert",
      owner: { agentId: "main", sessionKey: ownerKey },
      agentId: "main",
      name: "Saved alert",
      enabled: false,
      payload: { kind: "agentTurn", message: "Disabled saved alert" },
      schedule: { kind: "every", everyMs: 86_400_000 },
      delivery: {
        mode: "announce",
        channel: "slack",
        to: "channel:C123456789",
        accountId: "reports",
      },
      failureAlert: { accountId: "alerts", after: 1, cooldownMs: 0 },
    };
    const movedJob = {
      ...job,
      delivery: { ...job.delivery, channel: "telegram", to: "19098680" },
      failureAlert: { after: 1, cooldownMs: 0 },
    };
    let publicJob: typeof job | typeof movedJob = job;
    const artifacts = new Map<string, unknown>();
    const fixture = await seedSavedFailureAlert({
      state: root,
      servicePidFile: join(root, "service.pid"),
      writeJson: (name: string, value: unknown) => artifacts.set(name, value),
      gateway: async (_name: string, method: string) => {
        if (method === "sessions.create") {
          return { ok: true, key: ownerKey, sessionId: "saved-alert-owner", runStarted: false };
        }
        if (method === "cron.update") {
          return { job: movedJob };
        }
        assert(["cron.add", "cron.get"].includes(method), "Unexpected fixture request");
        return { job: publicJob };
      },
    });
    const insert = db.prepare(
      "INSERT INTO cron_jobs (store_key, job_id, sort_order, updated_at, job_json) VALUES (?, ?, ?, ?, ?)",
    );
    insert.run("reports", "z-newer", 1, 200, "{}");
    insert.run("reports", "c-tie", 1, 200, "{}");
    insert.run("reports", job.id, 1, 100, JSON.stringify(job));
    insert.run("reports", "b-tail", 10, 1, "{}");
    insert.run("other-store", "foreign-job", 0, 1, "{}");
    fixture.captureOriginalOffline();
    const order = [job.id, "c-tie", "z-newer", "b-tail"];
    order.forEach((id, index) =>
      db.prepare("UPDATE cron_jobs SET sort_order = ? WHERE job_id = ?").run(index, id),
    );
    fixture.assertRetainedOffline();
    expect(artifacts.get("saved-alert-before-update")).toMatchObject({ sort_order: 1 });
    expect(artifacts.get("saved-alert-after-roundtrip")).toMatchObject({ sort_order: 0 });
    for (const name of ["saved-alert-before-update", "saved-alert-after-roundtrip"]) {
      expect(artifacts.get(name + "-order")).toEqual(order);
    }

    db.exec("CREATE TEMP TABLE saved_rows AS SELECT * FROM cron_jobs");
    for (const [change, error] of [
      ["UPDATE cron_jobs SET sort_order = 4 WHERE job_id = 'a-alert'", /order or membership/],
      ["DELETE FROM cron_jobs WHERE job_id = 'c-tie'", /order or membership/],
      ["DELETE FROM cron_jobs WHERE job_id = 'a-alert'", /saved alert job disappeared/],
      ...[
        "job_json = '{}'",
        "owner_agent_id = 'other'",
        "grant_definition_revision = 'changed'",
        "grant_definition_generation = 2",
        "grant_definition_updated_at = 101",
        "updated_at = 101",
        'state_json = \'{"lastStatus":"error"}\'',
        "runtime_updated_at_ms = 101",
      ].map(
        (assignment) =>
          [
            "UPDATE cron_jobs SET " + assignment + " WHERE job_id = 'a-alert'",
            /definition or authorization/,
          ] as const,
      ),
    ] as const) {
      db.exec(change);
      expect(() => fixture.assertRetainedOffline()).toThrow(error);
      db.exec("DELETE FROM cron_jobs; INSERT INTO cron_jobs SELECT * FROM saved_rows");
    }

    await fixture.move();
    const movedDefinition = { ...movedJob, directFailureAlert: "failureAlert" };
    const updateDefinition = db.prepare("UPDATE cron_jobs SET job_json = ? WHERE job_id = ?");
    updateDefinition.run(JSON.stringify(movedDefinition), job.id);
    db.exec("UPDATE cron_jobs SET sort_order = sort_order + 10");
    fixture.captureMovedOffline();
    db.exec("UPDATE cron_jobs SET sort_order = sort_order - 10");
    expect(() => fixture.assertPersistedOffline()).toThrow(/Public reload proof did not complete/);
    publicJob = movedJob;
    await fixture.afterRestart();
    fixture.assertPersistedOffline();
    for (const marker of [undefined, "delivery"]) {
      updateDefinition.run(
        JSON.stringify({ ...movedDefinition, directFailureAlert: marker }),
        job.id,
      );
      expect(() => fixture.assertPersistedOffline()).toThrow(/definition or authorization/);
    }
    updateDefinition.run(JSON.stringify(movedDefinition), job.id);
    fixture.assertPersistedOffline();
  });

  it.each([
    ["2026.8.35", true, "openclaw@2026.9.2", ""],
    ["2026.9.3", false, "openclaw@2026.8.35", "2026.8.35"],
  ])(
    "selects upgrade assertion ownership from immutable target %s",
    (version, selected, baseline, workingVersion) => {
      withTempDirSync({ prefix: "openclaw-upgrade-oracle-" }, (root) => {
        const proof = selectFrozenUpgradeOracle(root, version, baseline, workingVersion);
        expect(proof.result.status, proof.result.stderr).toBe(0);
        expect(proof.oracle).toBe(
          selected ? proof.selectedOracle : join(process.cwd(), ASSERTIONS_PATH),
        );
        expect(proof.runner).toBe(
          join(
            selected
              ? proof.selectedScenario
              : join(process.cwd(), "scripts/e2e/lib/upgrade-survivor"),
            "run.sh",
          ),
        );
        if (selected) {
          expect(proof.trustedAssertions).toBe(
            "/tmp/openclaw-release-harness/scripts/e2e/lib/upgrade-survivor/assertions.mjs",
          );
          expect(proof.trustedDiagnostics).toBe(
            "/tmp/openclaw-release-harness/scripts/e2e/lib/upgrade-survivor/diagnostics.mjs",
          );
          expect(proof.mounts.join("\n")).not.toContain("upgrade-survivor-trusted");
          expect(readFileSync(join(proof.stagedScenario!, "assertions.mjs"), "utf8")).toBe(
            readFileSync(proof.selectedOracle, "utf8"),
          );
          const artifacts = join(root, "artifacts");
          const published = join(root, "published");
          const runtimeScripts = join(root, "runtime/scripts");
          const runtimeScenario = join(runtimeScripts, "e2e/lib/upgrade-survivor");
          cpSync(proof.stagedScenario!, runtimeScenario, { recursive: true });
          mkdirSync(join(runtimeScripts, "lib"), { recursive: true });
          cpSync(
            "scripts/lib/release-version.mjs",
            join(runtimeScripts, "lib/release-version.mjs"),
          );
          mkdirSync(artifacts);
          writeJson(join(artifacts, "summary.json"), {
            status: "passed",
            baseline: { spec: baseline, version: baseline.slice("openclaw@".length) },
            candidate: { kind: "package", version },
            scenario: "base",
            installedVersion: version,
            candidateInstallMode: "updater",
            updateRestartMode: "manual",
            updateOutcome: "success",
            phases: [],
          });
          const publication = spawnSync(
            testNodeExecPath,
            [
              "--input-type=module",
              "-e",
              `import { pathToFileURL } from "node:url";
const [projector, artifacts, destination] = process.argv.slice(1);
const { publishDiagnostics } = await import(pathToFileURL(projector).href);
publishDiagnostics(artifacts, destination, value => value, "passed");`,
              join(runtimeScenario, "diagnostics.mjs"),
              artifacts,
              published,
            ],
            { encoding: "utf8", cwd: root },
          );
          expect(publication.status, publication.stderr).toBe(0);
          expect(JSON.parse(readFileSync(join(published, "summary.json"), "utf8"))).toMatchObject({
            status: "passed",
            candidate: { version },
            installedVersion: version,
          });
        }
        expect(proof.mounts).toEqual(
          selected
            ? [
                "-v",
                expect.stringMatching(
                  /openclaw-upgrade-scenario\.[^/]+:\/app\/scripts\/e2e\/lib\/upgrade-survivor:ro$/u,
                ),
                "-v",
                expect.stringContaining(
                  "/extensions/qa-lab/update-oracle.ts:/tmp/openclaw-release-harness/extensions/qa-lab/update-oracle.ts:ro",
                ),
                "-v",
                expect.stringMatching(
                  /npm-registry-server\.mjs:\/app\/scripts\/e2e\/lib\/plugins\/npm-registry-server\.mjs:ro$/u,
                ),
                "-v",
                expect.stringMatching(
                  /npm-publish-plan\.mjs:\/app\/scripts\/lib\/npm-publish-plan\.mjs:ro$/u,
                ),
                "-v",
                expect.stringMatching(
                  /bounded-response\.mjs:\/app\/scripts\/lib\/bounded-response\.mjs:ro$/u,
                ),
                "-v",
                expect.stringMatching(
                  /plugin-index-sqlite\.mjs:\/app\/scripts\/e2e\/lib\/plugin-index-sqlite\.mjs:ro$/u,
                ),
                "-v",
                expect.stringMatching(
                  /env-limits\.mjs:\/app\/scripts\/e2e\/lib\/env-limits\.mjs:ro$/u,
                ),
                "-v",
                expect.stringMatching(
                  /text-file-utils\.mjs:\/app\/scripts\/e2e\/lib\/text-file-utils\.mjs:ro$/u,
                ),
              ]
            : [],
        );
      });
    },
  );

  it.each([
    {
      name: "legacy default-only doctor export",
      sdkPath: "runtime-doctor",
      declaresTypes: false,
      runtime: 'throw new Error("undeclared SDK must not be imported");\n',
      failure: undefined,
    },
    {
      name: "declared constructor missing at runtime",
      sdkPath: "runtime-doctor",
      declaresTypes: true,
      runtime: "export {};\n",
      failure: "declared a keyed store constructor but did not export it",
    },
    {
      name: "declared SDK import failure",
      sdkPath: "runtime-doctor",
      declaresTypes: true,
      runtime: 'throw new Error("synthetic SDK import failure");\n',
      failure: "synthetic SDK import failure",
    },
    {
      name: "dedicated default-only store export missing its constructor",
      sdkPath: "plugin-state-store-runtime",
      declaresTypes: false,
      runtime: "export {};\n",
      failure: "declared a keyed store constructor but did not export it",
    },
  ])(
    "classifies baseline shared state for $name",
    ({ sdkPath, declaresTypes, runtime, failure }) => {
      withTempDirSync({ prefix: "openclaw-upgrade-baseline-sdk-" }, (root) => {
        const packageRoot = join(root, "package");
        const stateDir = join(root, "state");
        const version = "1.0.0";
        mkdirSync(packageRoot);
        mkdirSync(stateDir);
        writeJson(join(packageRoot, "package.json"), {
          name: "openclaw",
          version,
          type: "module",
          exports: {
            [`./plugin-sdk/${sdkPath}`]: {
              ...(declaresTypes ? { types: "./runtime-doctor.d.ts" } : {}),
              default: "./runtime-doctor.js",
            },
          },
        });
        writeFileSync(
          join(packageRoot, "runtime-doctor.d.ts"),
          "export declare function createPluginStateSyncKeyedStore(): unknown;\n",
        );
        writeFileSync(join(packageRoot, "runtime-doctor.js"), runtime);
        const baselinePath = join(stateDir, "survivor-baseline.json");
        writeJson(baselinePath, { marker: "existing fixture" });
        const result = spawnSync(
          testNodeExecPath,
          [
            "scripts/e2e/lib/upgrade-survivor/sqlite-volume-shared-state.mjs",
            "seed-baseline-plugin-state",
            packageRoot,
          ],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              OPENCLAW_STATE_DIR: stateDir,
              OPENCLAW_UPGRADE_SURVIVOR_BASELINE_VERSION: version,
            },
          },
        );
        const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
        if (failure) {
          expect(result.status).not.toBe(0);
          expect(result.stderr).toContain(failure);
          expect(baseline).toEqual({ marker: "existing fixture" });
        } else {
          expect(result.status, result.stderr).toBe(0);
          expect(baseline).toEqual({
            marker: "existing fixture",
            sharedState: {
              status: "not-applicable",
              packageVersion: version,
              reason: "baseline SDK does not declare createPluginStateSyncKeyedStore",
            },
          });
          expect(result.stdout).toContain("not-applicable");
        }
      });
    },
  );

  it("verifies legacy auth import in the current shared owner without losing credentials or state", () => {
    const fixture = JSON.parse(
      readFileSync(
        "scripts/e2e/lib/upgrade-survivor/fixtures/auth-profile-v2026.7.2-beta.5.json",
        "utf8",
      ),
    );
    const verify = (corruption?: "credential" | "state" | "archive") =>
      runSessionStateAssertion(
        (stateDir) => {
          writeMigratedSessionState(stateDir);
          const sources = [
            ["agents/main/agent/auth-profiles.json", fixture.authProfiles],
            ["agents/main/agent/auth-state.json", fixture.authState],
            ["agents/main/agent/auth.json", fixture.legacyAuth],
            ["credentials/oauth.json", fixture.legacyOAuth],
          ] as const;
          mkdirSync(join(stateDir, "credentials"), { recursive: true });
          for (const [source, contents] of sources) {
            writeJson(
              join(stateDir, `${source}.migrated-fixture`),
              corruption === "archive" ? {} : contents,
            );
          }
          const store = {
            ...fixture.authProfiles,
            profiles: {
              ...fixture.authProfiles.profiles,
              "xai:default": fixture.legacyAuth.xai,
              "anthropic:default": {
                type: "oauth",
                provider: "anthropic",
                ...fixture.legacyOAuth.anthropic,
              },
            },
          };
          if (corruption === "credential") {
            store.profiles["anthropic:default"].access = "changed-access";
          }
          mkdirSync(join(stateDir, "state"), { recursive: true });
          const db = new DatabaseSync(join(stateDir, "state", "openclaw.sqlite"));
          try {
            db.exec(`
              CREATE TABLE config_machine_state (state_key PRIMARY KEY, value_json);
              CREATE TABLE migration_sources (migration_kind, status, removed_source);
            `);
            const insert = db.prepare("INSERT INTO config_machine_state VALUES (?, ?)");
            insert.run("authProfiles.store", JSON.stringify(store));
            insert.run(
              "authProfiles.state",
              JSON.stringify(corruption === "state" ? {} : fixture.authState),
            );
            sources.forEach(() => {
              db.prepare("INSERT INTO migration_sources VALUES (?, 'completed', 1)").run(
                "auth-profile-json-to-sqlite-v2",
              );
            });
          } finally {
            db.close();
          }
        },
        { scenario: "auth-profile-v2026-7-2-beta-5" },
      );
    expect(() => verify()).not.toThrow();
    for (const corruption of ["credential", "state", "archive"] as const) {
      expect(() => verify(corruption)).toThrow(/auth (?:profile|state|archive)/);
    }
  });

  it.runIf(process.platform !== "win32")(
    "rechecks migrated meeting state before materializing transcript exports",
    () => {
      expect(() =>
        runSessionStateAssertion(
          (stateDir) => {
            writeMigratedSessionState(stateDir);
            const archive = join(
              stateDir,
              "transcripts.migrated-fixture",
              "2026-07-01",
              "design-review",
            );
            mkdirSync(archive, { recursive: true });
            writeFileSync(
              join(archive, "transcript.jsonl"),
              ["legacy-u-1", "legacy-u-2"].map((id) => JSON.stringify({ id })).join("\n") + "\n",
            );
            writeFileSync(join(archive, "summary.md"), "Shipped transcript summary\n");
            mkdirSync(join(stateDir, "state"), { recursive: true });
            const db = new DatabaseSync(join(stateDir, "state", "openclaw.sqlite"));
            try {
              db.exec(`
              CREATE TABLE meeting_transcript_sessions (session_id, started_at, next_utterance_seq);
              INSERT INTO meeting_transcript_sessions VALUES ('design-review', '2026-07-01T10:00:00.000Z', 2);
              CREATE TABLE meeting_transcript_utterances (session_id, sequence, utterance_id, text);
              INSERT INTO meeting_transcript_utterances VALUES ('design-review', 0, 'legacy-u-1', 'First shipped transcript line');
              INSERT INTO meeting_transcript_utterances VALUES ('design-review', 1, 'legacy-u-2', 'Second shipped transcript line');
              CREATE TABLE migration_sources (migration_kind, status, removed_source, source_record_count);
              INSERT INTO migration_sources VALUES ('meeting-transcripts-files-v1', 'archived', 1, 2);
            `);
            } finally {
              db.close();
            }
            const binDir = join(stateDir, "bin");
            mkdirSync(binDir);
            writeFileSync(
              join(binDir, "openclaw"),
              `#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
assert.deepEqual(process.argv.slice(2), ["transcripts", "path", "2026-07-01/design-review", "--dir"]);
const root = process.env.OPENCLAW_STATE_DIR;
const sessionDir = path.join(root, "transcripts", "2026-07-01", "design-review");
fs.cpSync(path.join(root, "transcripts.migrated-fixture", "2026-07-01", "design-review"), sessionDir, { recursive: true });
process.stdout.write(sessionDir + "\\n");
`,
              { mode: 0o755 },
            );
            return { PATH: `${binDir}${delimiter}${process.env.PATH}` };
          },
          {
            scenario: "meeting-transcripts-sqlite",
            commands: ["assert-state", "assert-state", "assert-meeting-transcript-export"],
          },
        ),
      ).not.toThrow();
    },
  );

  it("lists the dependency-free scenario contract", () => {
    const scenarios = JSON.parse(
      execFileSync(testNodeExecPath, [ASSERTIONS_PATH, "list-scenarios"], {
        encoding: "utf8",
      }),
    ) as string[];

    expect(scenarios).toEqual(UPGRADE_SURVIVOR_ASSERTION_SCENARIOS);
    expect(new Set(scenarios).size).toBe(scenarios.length);
  });

  it("validates Tool Search at baseline 2026.9.7 and after upgrade", () => {
    const run = (toolSearch: unknown, stage: "baseline" | "survival" = "survival") =>
      assertConfig({
        acceptedIntents: ["tool-search"],
        baselineVersion: "2026.9.7",
        config: { tools: { toolSearch } },
        scenario: "base",
        stage,
      });
    expect(() => run({ mode: "tools" }, "baseline")).not.toThrow();
    expect(() => run({ mode: "code", codeTimeoutMs: 5000 }, "baseline")).toThrow(
      /Tool Search mode/,
    );
    expect(() => run({ mode: "tools", codeTimeoutMs: 5000 }, "baseline")).toThrow(/legacy timeout/);
    expect(() => run({ mode: "tools" })).not.toThrow();
  });

  it("requires the pre-split skill_workshop allowlist to gain skill_library once", () => {
    const run = (config: unknown, stage: "baseline" | "survival" = "survival") =>
      assertConfig({
        acceptedIntents: ["skill-library-split"],
        baselineVersion: "2026.10.9",
        config,
        scenario: "base",
        stage,
      });
    const marker = { migrations: { skillLibraryToolSplit: true } };
    expect(() => run({ tools: { allow: ["read", "skill_workshop"] } }, "baseline")).not.toThrow();
    expect(() =>
      run({ meta: marker, tools: { allow: ["read", "skill_workshop", "skill_library"] } }),
    ).not.toThrow();
    expect(() => run({ meta: marker, tools: { allow: ["read", "skill_workshop"] } })).toThrow(
      /exactly once/,
    );
    expect(() => run({ tools: { allow: ["read", "skill_workshop", "skill_library"] } })).toThrow(
      /marker/,
    );
  });

  it("preserves an already stamped Skill Library policy without granting the new tool", () => {
    const run = (config: unknown, stage: "baseline" | "survival" = "survival") =>
      assertConfig({
        acceptedIntents: ["skill-library-split"],
        baselineVersion: "2026.11.10",
        baselineSkillLibraryToolSplit: true,
        config,
        scenario: "base",
        stage,
      });
    const meta = { migrations: { skillLibraryToolSplit: true } };
    const tools = { allow: ["read", "skill_workshop"] };
    expect(() => run({ meta, tools }, "baseline")).not.toThrow();
    expect(() => run({ meta, tools })).not.toThrow();
    expect(() => run({ tools })).toThrow(/marker/);
    expect(() =>
      run({ meta, tools: { allow: ["read", "skill_workshop", "skill_library"] } }),
    ).toThrow(/exactly once/);
  });

  it("allows token rotation and requires each reconnect to use the newest stored token", () => {
    const root = mkdtempSync(join(tmpdir(), "openclaw-mobile-pairing-evidence-"));
    const phases = ["baseline", "candidate-first", "candidate-restart", "final"];
    const hashes = ["a", "b", "c", "d", "e"].map((value) => value.repeat(64));
    const files = phases.map((phase, index) => {
      const file = join(root, `${phase}.json`);
      const scopedNodeSurfaceReapproval = index > 0;
      writeJson(file, {
        phase,
        ok: true,
        health: true,
        connectedDevicePresent: true,
        pendingPairingCount: scopedNodeSurfaceReapproval ? 1 : 0,
        pendingDevicePairingCount: 0,
        pendingNodePairingCount: scopedNodeSurfaceReapproval ? 1 : 0,
        pairedDevicePresent: true,
        pairedNodePresent: true,
        nodeSurfaceReapprovalRequired: scopedNodeSurfaceReapproval,
        nodeSurfaceReapprovalExpected: scopedNodeSurfaceReapproval,
        nodeSurfaceCommandAdditions: scopedNodeSurfaceReapproval
          ? ["watch.notify", "watch.status"]
          : [],
        missingPasswordReason: true,
        missingPasswordClose1008: true,
        credentials: {
          node: {
            usedTokenHash: hashes[index],
            storedTokenHash: hashes[index + 1],
            deviceTokenReturned: true,
            tokenRotated: true,
          },
          operator: {
            usedTokenHash: hashes[0],
            storedTokenHash: hashes[0],
            deviceTokenReturned: true,
            tokenRotated: false,
          },
        },
      });
      return file;
    });
    const verify = () =>
      execFileSync(
        testNodeExecPath,
        [ASSERTIONS_PATH, "assert-mobile-pairing-evidence", ...files],
        {
          stdio: "pipe",
        },
      );
    const finalEvidenceFile = files[2];
    if (!finalEvidenceFile) {
      throw new Error("final mobile pairing evidence fixture missing");
    }

    try {
      expect(verify).not.toThrow();
      const stale = JSON.parse(readFileSync(finalEvidenceFile, "utf8"));
      stale.credentials.node.usedTokenHash = hashes[0];
      writeJson(finalEvidenceFile, stale);
      expect(verify).toThrow(/newest stored token/);
      stale.credentials.node.usedTokenHash = hashes[2];
      stale.nodeSurfaceCommandAdditions = ["watch.status", "system.run"];
      writeJson(finalEvidenceFile, stale);
      expect(verify).toThrow(/known command-surface reapproval/);
      stale.nodeSurfaceCommandAdditions = [];
      stale.pendingPairingCount = 0;
      stale.pendingNodePairingCount = 0;
      stale.nodeSurfaceReapprovalRequired = false;
      writeJson(finalEvidenceFile, stale);
      expect(verify).toThrow(/known command-surface reapproval/);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it.each(["base"])("seeds recent ordered session timestamps for %s", (scenario) => {
    withTempDirSync({ prefix: "openclaw-upgrade-survivor-seed-" }, (root) => {
      const stateDir = join(root, "state");
      const workspace = join(root, "workspace");
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(workspace, { recursive: true });

      const beforeSeed = Date.now();
      execFileSync(testNodeExecPath, [ASSERTIONS_PATH, "seed"], {
        env: {
          ...process.env,
          OPENCLAW_STATE_DIR: stateDir,
          OPENCLAW_TEST_WORKSPACE_DIR: workspace,
          OPENCLAW_UPGRADE_SURVIVOR_SCENARIO: scenario,
        },
        stdio: "pipe",
      });
      const afterSeed = Date.now();

      const sessionsDir = join(stateDir, "agents", "main", "sessions");
      const otherStore = join(stateDir, "sessions", "sessions.json");
      expect(() => readFileSync(otherStore)).toThrow(/ENOENT/);
      const storePath = join(sessionsDir, "sessions.json");
      const original = readFileSync(storePath, "utf8");
      const sessions = JSON.parse(original) as Record<
        string,
        { sessionId?: unknown; sessionFile?: unknown; updatedAt?: unknown }
      >;
      const keys = [
        "agent:main:main",
        "agent:main:+15551234567",
        "agent:main:slack:channel:cupgrade",
        "agent:main:subagent:upgrade-policy-child",
      ];
      expect(Object.keys(sessions)).toEqual(keys);
      const issues: Parameters<typeof readLegacySessionStoreEntries>[1] = [];
      const admitted = readLegacySessionStoreEntries({ storePath }, issues);
      expect(issues).toEqual([]);
      expect(admitted.entries.map(({ sessionKey }) => sessionKey)).toEqual(keys);
      for (const { entry } of admitted.entries) {
        expect(entry).toMatchObject({ modelProvider: "openai", model: "gpt-5.5" });
      }
      expect(readFileSync(storePath, "utf8")).toBe(original);
      const seededRows = keys.map((key) => sessions[key]);
      expect(seededRows.map((row) => row?.sessionId)).toEqual([
        "upgrade-main-session",
        "upgrade-direct-session",
        "upgrade-group-session",
        "upgrade-policy-child",
      ]);

      for (const row of seededRows) {
        assert(row);
        const transcriptPath = join(sessionsDir, `${String(row.sessionId)}.jsonl`);
        expect(row.sessionFile).toBe(transcriptPath);
        expect(JSON.parse(readFileSync(transcriptPath, "utf8")).id).toBe(row.sessionId);
      }

      const timestamps = seededRows.map((row) => row?.updatedAt);
      for (const timestamp of timestamps) {
        expect(typeof timestamp).toBe("number");
      }
      const [mainUpdatedAt, directUpdatedAt, groupUpdatedAt] = timestamps as [
        number,
        number,
        number,
      ];
      expect(directUpdatedAt - mainUpdatedAt).toBe(100);
      expect(groupUpdatedAt - mainUpdatedAt).toBe(200);
      expect(mainUpdatedAt).toBeLessThan(directUpdatedAt);
      expect(directUpdatedAt).toBeLessThan(groupUpdatedAt);

      const dayMs = 24 * 60 * 60 * 1000;
      const thirtyDaysMs = 30 * dayMs;
      for (const [timestamp, offset] of [
        [mainUpdatedAt, 0],
        [directUpdatedAt, 100],
        [groupUpdatedAt, 200],
      ] as const) {
        expect(timestamp).toBeGreaterThanOrEqual(beforeSeed - dayMs + offset);
        expect(timestamp).toBeLessThanOrEqual(afterSeed - dayMs + offset);
        expect(timestamp).toBeGreaterThan(afterSeed - thirtyDaysMs);
        expect(timestamp).toBeLessThanOrEqual(afterSeed);
      }
    });
  });

  it("requires every baseline cron SQLite specimen before update", () => {
    withTempDirSync({ prefix: "openclaw-upgrade-survivor-cron-" }, (root) => {
      const stateDir = join(root, "state");
      const workspace = join(root, "workspace");
      const env = {
        ...process.env,
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_TEST_WORKSPACE_DIR: workspace,
        OPENCLAW_UPGRADE_SURVIVOR_SCENARIO: "cron-scheduled-authority",
        OPENCLAW_UPGRADE_SURVIVOR_ASSERT_STAGE: "baseline",
      };
      const run = (command: string) =>
        spawnSync(testNodeExecPath, [ASSERTIONS_PATH, command], { env, encoding: "utf8" });
      const seeded = spawnSync(testNodeExecPath, [ASSERTIONS_PATH, "seed"], {
        env: { ...env, OPENCLAW_UPGRADE_SURVIVOR_SCENARIO: "base" },
        encoding: "utf8",
      });
      expect(seeded.status, seeded.stderr).toBe(0);
      mkdirSync(join(stateDir, "state"), { recursive: true });
      const db = new DatabaseSync(join(stateDir, "state", "openclaw.sqlite"));
      db.exec("CREATE TABLE cron_jobs(job_id TEXT PRIMARY KEY, job_json TEXT NOT NULL)");
      for (let index = 0; index < 6; index++) {
        db.prepare("INSERT INTO cron_jobs VALUES (?, ?)").run(`cron-${index}`, "{}");
      }
      const baseline = run("assert-state");
      expect(baseline.status, baseline.stderr).toBe(0);
      db.prepare("DELETE FROM cron_jobs WHERE job_id = ?").run("cron-4");
      db.close();
      const missingRow = run("assert-state");
      expect(missingRow.status).not.toBe(0);
      expect(missingRow.stderr).toContain("baseline cron authority fixture row count changed");
    });
  });

  it("allows legacy Discord DM config only at the baseline stage", () => {
    const legacyConfig = {
      channels: {
        discord: {
          enabled: true,
          dm: { policy: "allowlist", allowFrom: ["111111111111111111"] },
          guilds: {
            "222222222222222222": {
              channels: { "333333333333333333": { requireMention: true } },
            },
          },
          threadBindings: { idleHours: 72 },
        },
      },
    };
    expect(() =>
      assertConfig({
        acceptedIntents: ["discord-channel"],
        config: legacyConfig,
        scenario: "base",
        stage: "baseline",
      }),
    ).not.toThrow();
    expect(() =>
      assertConfig({
        acceptedIntents: ["discord-channel"],
        config: legacyConfig,
        scenario: "base",
      }),
    ).toThrow(/legacy Discord DM config survived/);
  });

  it.each([
    {
      name: "installed inspection without repository development dependencies",
      mutate: undefined,
      capabilityConsentSupported: true,
      options: { isolateAssertionRuntime: true },
    },
    {
      name: "recorded acceptance on verified official companions",
      mutate: recordOfficialAcceptance,
      capabilityConsentSupported: true,
      options: {},
    },
    {
      name: "frozen companions without capability consent support",
      mutate: undefined,
      capabilityConsentSupported: false,
      options: {},
    },
  ])("accepts $name", ({ mutate, capabilityConsentSupported, options }) => {
    expect(() =>
      assertCompanionPluginRecords(mutate, capabilityConsentSupported, undefined, options),
    ).not.toThrow();
  });

  it.each<{
    name: string;
    mutate: NonNullable<Parameters<typeof assertCompanionPluginRecords>[0]>;
    error: RegExp;
    capabilityConsentSupported?: boolean;
  }>([
    {
      name: "official consent without integrity",
      mutate: (records) => {
        recordOfficialAcceptance(records);
        Reflect.deleteProperty(records.discord!, "acceptedSurfaceIntegrity");
      },
      error: /discord plugin consent integrity/,
    },
    {
      name: "partial official consent",
      mutate: (records) => {
        records.discord!.acceptedSurfaceHash = "partial";
      },
      error: /discord plugin accepted surface missing/,
    },
    {
      name: "custom ClawHub consent without integrity",
      mutate: (records) => {
        Reflect.deleteProperty(records.whatsapp!, "acceptedSurfaceIntegrity");
      },
      error: /whatsapp plugin consent integrity/,
    },
    {
      name: "custom ClawHub consent with a changed hash",
      mutate: (records) => {
        records.whatsapp!.acceptedSurfaceHash = "incorrect";
      },
      error: /whatsapp plugin consent hash changed/,
    },
    {
      name: "custom ClawHub consent without its surface",
      mutate: (records) => {
        Reflect.deleteProperty(records.whatsapp!, "acceptedSurface");
      },
      error: /whatsapp plugin accepted surface missing/,
    },
    {
      name: "unaccepted custom ClawHub record",
      mutate: (records) => {
        for (const field of [
          "acceptedSurface",
          "acceptedSurfaceHash",
          "acceptedSurfaceAt",
          "acceptedSurfaceIntegrity",
        ]) {
          Reflect.deleteProperty(records.whatsapp!, field);
        }
      },
      error: /whatsapp plugin accepted surface missing/,
    },
    {
      name: "unverified npm record",
      mutate: (records) => {
        records.discord!.artifactKind = "npm-pack";
      },
      error: /discord plugin accepted surface missing/,
    },
    {
      name: "official-looking file spec",
      mutate: (records) => {
        records.discord!.spec = "@openclaw/discord@file:payload";
      },
      error: /discord plugin accepted surface missing/,
    },
    {
      name: "official-looking git resolvedSpec",
      mutate: (records) => {
        records.discord!.resolvedSpec = "@openclaw/discord@git+https://example.invalid/discord.git";
      },
      error: /discord plugin accepted surface missing/,
    },
    {
      name: "missing integrity without capability consent support",
      capabilityConsentSupported: false,
      mutate: (records) => {
        Reflect.deleteProperty(records.discord!, "integrity");
      },
      error: /discord plugin integrity missing/,
    },
    {
      name: "npm record without its source-native version",
      mutate: (records) => {
        records.discord!.version = records.discord!.resolvedVersion;
        Reflect.deleteProperty(records.discord!, "resolvedVersion");
      },
      error: /discord plugin version changed/,
    },
    {
      name: "ClawHub record without its source-native version",
      mutate: (records) => {
        records.whatsapp!.resolvedVersion = records.whatsapp!.version;
        Reflect.deleteProperty(records.whatsapp!, "version");
      },
      error: /whatsapp plugin version changed/,
    },
    {
      name: "installed package version differing from its record",
      mutate: (_records, installPaths) => {
        writeJson(join(installPaths.discord, "package.json"), {
          name: "@openclaw/discord",
          version: "2026.8.0",
        });
      },
      error: /discord installed package version changed/,
    },
  ])("rejects $name", ({ mutate, error, capabilityConsentSupported = true }) => {
    expect(() => assertCompanionPluginRecords(mutate, capabilityConsentSupported)).toThrow(error);
  });

  it("binds trusted inspection to the same plugin, package, root, and install record", () => {
    const reject = (
      mutateInspection: (inspections: Record<string, PluginInspectFixture>) => void,
      error: RegExp,
    ) =>
      expect(() =>
        assertCompanionPluginRecords(undefined, true, undefined, { mutateInspection }),
      ).toThrow(error);
    reject((rows) => {
      rows.discord!.plugin.id = "unrelated";
    }, /discord inspected plugin id changed/);
    reject((rows) => {
      rows.discord!.plugin.packageName = "@example/unrelated";
    }, /discord inspected package name changed/);
    reject((rows) => {
      rows.discord!.plugin.rootDir = rows.whatsapp!.plugin.rootDir;
    }, /discord inspected install path changed/);
    reject((rows) => {
      rows.discord!.install.integrity = "different-artifact";
    }, /discord inspected install record changed/);
  });

  it("requires artifact-bound consent for every published recovery plugin", () => {
    const ids = ["codex", "discord", "whatsapp"];
    expect(() => assertCompanionPluginRecords(undefined, true, ids)).not.toThrow();
    for (const id of ids) {
      for (const [field, error] of [
        ["acceptedSurfaceHash", /plugin consent hash changed/],
        ["acceptedSurfaceIntegrity", /plugin consent integrity changed/],
      ] as const) {
        expect(() =>
          assertCompanionPluginRecords(
            (records) => {
              records[id]![field] = "incorrect";
            },
            true,
            ids,
          ),
        ).toThrow(error);
      }
    }
  });

  it("checks configured plugin recovery without requiring an unconfigured companion", () => {
    expect(() =>
      assertCompanionPluginRecords(
        (records, paths) => {
          records.matrix = {
            ...records.whatsapp!,
            clawhubPackage: "@openclaw/matrix",
            spec: "clawhub:@openclaw/matrix@2026.8.1",
          };
          writeJson(join(paths.whatsapp, "package.json"), {
            name: "@openclaw/matrix",
            version: "2026.8.1",
          });
          delete records.whatsapp;
          const bravePath = join(paths.codex, "..", "brave-plugin");
          mkdirSync(bravePath, { recursive: true });
          writeJson(join(bravePath, "package.json"), {
            name: "@openclaw/brave-plugin",
            version: "2026.8.1",
          });
          records.brave = {
            ...records.codex!,
            installPath: bravePath,
            resolvedName: "@openclaw/brave-plugin",
            spec: "@openclaw/brave-plugin@2026.8.1",
          };
        },
        true,
        ["discord", "matrix", "brave"],
      ),
    ).not.toThrow();
  });

  it("requires intact shared runtime cache contents for versioned-runtime-deps", () => {
    const scenario = "versioned-runtime-deps";
    expect(() => runSessionStateAssertion(writeMigratedSessionState, { scenario })).not.toThrow();
    for (const mutation of ["remove", "corrupt"]) {
      expect(() =>
        runSessionStateAssertion(
          (stateDir) => {
            writeMigratedSessionState(stateDir);
            const sentinel = join(
              stateDir,
              "plugin-runtime-deps",
              "openclaw-2026.6.1-feishu",
              "node_modules",
              "stale-sentinel",
              "package.json",
            );
            if (mutation === "remove") {
              rmSync(sentinel);
            } else {
              writeJson(sentinel, { name: "stale-sentinel", version: "changed" });
            }
          },
          { scenario },
        ),
      ).toThrow(/stale-sentinel/);
    }
  });

  it("accepts artifact-only base/manual without retired global sources or a missing-path seed", () => {
    const verify = () =>
      runSessionStateAssertion((stateDir) => {
        const env = seedSessionSourceFixture(stateDir);
        writeMigratedSessionState(stateDir);
        return env;
      });
    expect(verify).not.toThrow();
  });

  it.each([false, true])("preserves frozen inline ACP metadata (shared database: %s)", (shared) => {
    runSessionStateAssertion(
      (stateDir) => {
        const env = seedSessionSourceFixture(stateDir, "acpx-openclaw-tools-bridge");
        const storePath = join(stateDir, "agents", "main", "sessions", "sessions.json");
        const legacy = JSON.parse(readFileSync(storePath, "utf8"));
        const store = createMigratedSessionStore();
        const groupKey = "agent:main:slack:channel:cupgrade";
        writeMigratedSessionFiles(stateDir);
        writeJson(storePath, {
          ...store,
          [groupKey]: { ...store[groupKey], acp: legacy[groupKey].acp },
        });
        if (shared) {
          mkdirSync(join(stateDir, "state"), { recursive: true });
          const db = new DatabaseSync(join(stateDir, "state", "openclaw.sqlite"));
          db.close();
        }
        return env;
      },
      { scenario: "acpx-openclaw-tools-bridge" },
    );
  });

  it.each<{
    name: string;
    setup: (stateDir: string) => void;
    error?: RegExp;
  }>([
    {
      name: "session_nodes over stale file and cache stores",
      setup: (stateDir) => {
        writeMigratedSessionState(stateDir);
        writeMigratedSessionFiles(stateDir, { includePrompt: false });
        writeLegacyCacheSessionState(stateDir, { includePrompt: false });
      },
    },
    {
      name: "empty session_nodes over a valid file store",
      error: /main legacy session row missing/,
      setup: (stateDir) => {
        writeMigratedSessionState(stateDir);
        const db = new DatabaseSync(
          join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite"),
        );
        try {
          db.exec("DELETE FROM session_nodes;");
        } finally {
          db.close();
        }
        writeMigratedSessionFiles(stateDir);
      },
    },
    {
      name: "empty cache_entries over a valid file store",
      error: /main legacy session row missing/,
      setup: (stateDir) => {
        writeMigratedSessionState(stateDir);
        writeLegacyCacheSessionState(stateDir, { empty: true, replaceNodes: true });
        writeMigratedSessionFiles(stateDir);
      },
    },
    {
      name: "cache_entries over a stale file store",
      setup: (stateDir) => {
        writeMigratedSessionState(stateDir);
        writeLegacyCacheSessionState(stateDir, { replaceNodes: true });
        writeMigratedSessionFiles(stateDir, { includePrompt: false });
      },
    },
    {
      name: "session_entries over stale file and cache stores",
      setup: (stateDir) => {
        writeMigratedSessionState(stateDir);
        writeLegacySessionEntriesState(stateDir);
        writeLegacyCacheSessionState(stateDir, { includePrompt: false });
        writeMigratedSessionFiles(stateDir, { includePrompt: false });
      },
    },
    {
      name: "file store when SQLite has no supported session table",
      setup: (stateDir) => {
        const agentDbDir = join(stateDir, "agents", "main", "agent");
        mkdirSync(agentDbDir, { recursive: true });
        const db = new DatabaseSync(join(agentDbDir, "openclaw-agent.sqlite"));
        try {
          db.exec("CREATE TABLE unrelated_state (key TEXT PRIMARY KEY);");
        } finally {
          db.close();
        }
        writeMigratedSessionFiles(stateDir);
      },
    },
  ])("uses the authoritative $name", ({ setup, error }) => {
    const check = () =>
      runSessionStateAssertion((stateDir) => {
        setup(stateDir);
      });
    if (error) {
      expect(check).toThrow(error);
    } else {
      expect(check).not.toThrow();
    }
  });

  it.each(["queued", "cli-failed", "wrong-reply"])(
    "requires a completed persisted managed serving reply (%s)",
    (outcome) => {
      withTempDirSync({ prefix: "openclaw-survivor-serving-turn-" }, (root) => {
        const bin = join(root, "bin");
        mkdirSync(bin);
        writeFileSync(
          join(bin, "openclaw"),
          `#!${testNodeExecPath}
import fs from "node:fs";
const method = process.argv[4];
const params = JSON.parse(process.argv[process.argv.indexOf("--params") + 1]);
const outcome = process.env.PROBE_OUTCOME;
if (outcome === "cli-failed") {
  process.stderr.write(JSON.stringify(process.argv));
  process.exit(47);
}
let result;
if (method === "chat.send") {
  fs.writeFileSync(process.env.PROBE_MARKER_FILE, params.message.match(/OPENCLAW_E2E_SURVIVOR_[A-F0-9]+/)[0]);
  result = { status: outcome === "not-started" ? "error" : "started", runId: "serving-run" };
} else if (method === "agent.wait") {
  const pending = ["queued", "wait-timeout"].includes(outcome) && !fs.existsSync(process.env.PROBE_MARKER_FILE + ".waited");
  fs.writeFileSync(process.env.PROBE_MARKER_FILE + ".waited", "waited");
  result = { runId: params.runId, status: pending ? (outcome === "wait-timeout" ? "timeout" : "pending") : outcome === "turn-failed" ? "error" : "ok", ...(pending ? {} : { endedAt: 1788820180863 }) };
} else if (method === "chat.history") {
  result = { sessionId: outcome === "wrong-session" ? "replacement" : "upgrade-main-session", messages: [{
    role: outcome === "user-only" ? "user" : "assistant",
    content: [{ type: "text", text: outcome === "wrong-reply" ? "other" : fs.readFileSync(process.env.PROBE_MARKER_FILE, "utf8") }],
  }] };
} else { process.exit(47); }
process.stdout.write(JSON.stringify(result));
`,
          { mode: 0o755 },
        );
        const receipt = join(root, "receipt.json");
        const result = spawnSync(
          testNodeExecPath,
          [ASSERTIONS_PATH, "assert-restart-serving-turn", receipt],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              PATH: `${bin}${delimiter}${process.env.PATH}`,
              GATEWAY_AUTH_TOKEN_REF: "synthetic-serving-token",
              PROBE_OUTCOME: outcome,
              PROBE_MARKER_FILE: join(root, "marker"),
            },
          },
        );
        const succeeded = outcome === "queued";
        expect(result.status, result.stderr).toBe(succeeded ? 0 : 1);
        expect(existsSync(receipt)).toBe(succeeded);
        expect(result.stderr).not.toContain("synthetic-serving-token");
        if (outcome === "cli-failed") {
          expect(result.stderr).toContain("chat.send managed serving probe failed (status 47)");
        }
        if (succeeded) {
          const proof = JSON.parse(readFileSync(receipt, "utf8"));
          expect(proof.sessionId).toBe("upgrade-main-session");
          expect(proof.reply.content[0].text).toBe(proof.marker);
          expect(proof.completion.status).toBe("ok");
        }
      });
    },
  );

  it.each([
    { stage: "survival", error: /metadata prompt was not preserved/ },
    { stage: "post-inference", error: undefined },
  ])("checks migrated session state after inference ($stage)", ({ stage, error }) => {
    const check = () =>
      runSessionStateAssertion((stateDir) => {
        writeMigratedSessionState(stateDir);
        const db = new DatabaseSync(
          join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite"),
        );
        try {
          db.prepare("UPDATE session_nodes SET entry_json = ? WHERE session_key = ?").run(
            JSON.stringify({
              skillsSnapshot: {
                prompt: "Current runtime skill instructions",
                skills: [{ name: "survivor-skill" }],
                promptFormatVersion: 4,
              },
            }),
            "agent:main:main",
          );
        } finally {
          db.close();
        }
        return { OPENCLAW_UPGRADE_SURVIVOR_ASSERT_STAGE: stage };
      });
    if (error) {
      expect(check).toThrow(error);
    } else {
      expect(check).not.toThrow();
    }
  });

  it("rejects retired sessionFile metadata in SQLite-backed session rows", () => {
    expect(() =>
      runSessionStateAssertion((stateDir) => {
        writeMigratedSessionState(stateDir);
        const db = new DatabaseSync(
          join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite"),
        );
        try {
          db.prepare("UPDATE session_nodes SET entry_json = ? WHERE session_key = ?").run(
            JSON.stringify({
              sessionFile: join(stateDir, "sessions", "upgrade-main-session.jsonl"),
            }),
            "agent:main:main",
          );
        } finally {
          db.close();
        }
      }),
    ).toThrow(/retained retired sessionFile metadata/);
  });

  it("accepts ClawHub npm-pack installs only inside the managed extensions root", () => {
    expect(() => assertConfiguredPluginState()).not.toThrow();
    withTempDirSync({ prefix: "openclaw-upgrade-survivor-outside-" }, (root) => {
      expect(() =>
        assertConfiguredPluginState({ installPath: join(root, "outside-matrix") }),
      ).toThrow(/managed extensions root/);
    });
  });
});
