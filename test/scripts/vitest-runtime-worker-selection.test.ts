import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  TUI_PTY_BUILT_CLI_CANARY_PATTERN,
  resolveCiVitestWorkerPreset,
  shouldUseRuntimeOnlyVitestWorkers,
  shouldUseToolingOnlyVitestWorkers,
} from "../../scripts/lib/vitest-runtime-selection.mts";
import { buildVitestRunPlans } from "../../scripts/test-projects.test-support.mts";
import { boundaryTestFiles } from "../vitest/vitest.unit-paths.mjs";

const e2e = "test/vitest/vitest.e2e.config.ts";
const tui = "test/vitest/vitest.tui-pty.config.ts";
const doctor = "test/scripts/doctor-config-preflight-plugin-index.built-cli.e2e.test.ts";
const sqlite = "test/scripts/sqlite-sessions-transcripts-flip-proof.built-cli.e2e.test.ts";
const nativeHost = "extensions/browser/src/browser/extension-install.native-host.e2e.test.ts";
const discord = "test/e2e/qa-lab/plugins/discord-show-widget-contextual-presenter.e2e.test.ts";
const execApproval = "src/agents/bash-tools.exec-gateway-approval.e2e.test.ts";
const local = "src/tui/tui-pty-local.e2e.test.ts";
const built = { OPENCLAW_TUI_PTY_USE_BUILT_CLI: "1" };
const reply = "test/vitest/vitest.auto-reply.config.ts";
const delivery = "src/auto-reply/reply/dispatch-from-config.delivery.test.ts";
const gatewayServer = "test/vitest/vitest.gateway-server.config.ts";
const gatewayDatabase = "test/vitest/vitest.gateway-database-workers.config.ts";
const gatewayMethods = "test/vitest/vitest.gateway-methods.config.ts";
const gatewayAggregate = "test/vitest/vitest.gateway.config.ts";
const githubReadTarget = "src/gateway/server-methods/sessions-github-read.target.test.ts";
const streamApproval = "src/gateway/server-methods/cron-stream-approval.integration.test.ts";
const recapFreshness = "src/gateway/session-activity-summaries.freshness.test.ts";
const statusText = "src/status/status-text.test.ts";
const updateFailure = "src/update/prepare-failure.test.ts";
const pluginUpdate = "src/plugins/update.test.ts";
const agentCommand = "src/commands/agent.test.ts";
const pluginVersionDrift =
  "src/commands/doctor/shared/missing-configured-plugin-install.version-drift.test.ts";
const unitSrc = "test/vitest/vitest.unit-src.config.ts";
const configPatch = "src/gateway/server.config-patch.test.ts";
const cronCompletion = "src/gateway/server-cron-completion.test.ts";
const cronService = "src/gateway/server-cron.test.ts";
const cronCohort = [
  "src/gateway/server-close.cron.test.ts",
  "src/gateway/server-cron-completion.test.ts",
  "src/gateway/server-cron-failure-repair.final-effect.test.ts",
  "src/gateway/server-cron-lazy.shutdown.test.ts",
  "src/gateway/server-cron-lazy.test.ts",
  "src/gateway/server-cron-notice-delivery.test.ts",
  "src/gateway/server-cron-notice-repair-silence.test.ts",
  "src/gateway/server-cron-notifications.repair.test.ts",
  "src/gateway/server-cron-notifications.test.ts",
  "src/gateway/server-cron-primary-webhook.test.ts",
  "src/gateway/server-cron-reconciled.test.ts",
  "src/gateway/server-cron.drain.test.ts",
  "src/gateway/server-cron.mcp-reload.test.ts",
  "src/gateway/server-cron.session-target.test.ts",
  "src/gateway/server-cron.stream-lifecycle.test.ts",
  "src/gateway/server-cron.test.ts",
  "src/gateway/server-reload-hot.cron-lazy.test.ts",
  "src/gateway/server.cron-schedule-validation.test.ts",
  "src/gateway/server.cron.test.ts",
];
const gatewayLifecycle = [
  "src/gateway/server.sessions.fixture-lifecycle.test.ts",
  "src/gateway/server.startup-fixture-lifetime.test.ts",
];
const gatewayAcquisition = "src/gateway/test-helpers.acquisition.test.ts";
const commands = "test/vitest/vitest.commands.config.ts";
const doctorCommandFiles = [
  "src/commands/doctor-config-preflight.container-upgrade.test.ts",
  "src/commands/doctor-maintenance.schema-preflight.test.ts",
  "src/commands/doctor-maintenance.stopped-systemd.test.ts",
  "src/commands/doctor-plugin-package-consent.test.ts",
];
const ciVolumeTargets = [
  "src/config/io.load-async.test.ts",
  "src/plugins/loader.runtime-registry.test.ts",
  "test/scripts/ci-git-prerequisites.test.ts",
  "test/scripts/ci-node-test-plan.selection-capacity.test.ts",
  "test/scripts/ci-node-test-volume.test.ts",
  "test/scripts/type-suppression-inventory.test.ts",
];
const ciFailedTests = "test/scripts/ci-failed-tests.test.ts";
const prProvision = "test/scripts/pr-worktree-provision.test.ts";
const changedLanes = "test/scripts/changed-lanes.test.ts";
const googleMeetStartup = "extensions/google-meet/src/transports/chrome-startup.test.ts";
const extensions = "test/vitest/vitest.extensions.config.ts";
const lifecycleCheck = "test/scripts/check-runtime-process-lifecycle.test.ts";
const ciGitChecks = ["test/scripts/ci-git-owner.test.ts", "test/scripts/ci-linux-git.test.ts"];
const toolingDiscovery = [
  "test/scripts/test-projects-routing.test.ts",
  "test/scripts/native-glob-coordinates.test.ts",
];
const manifestFixtures = [
  "test/scripts/ci-workflow-complete.test.ts",
  "test/scripts/ci-test-runtime-trial.test.ts",
];

it.each([
  { name: "Google Meet startup", config: extensions, files: [googleMeetStartup], runtime: true },
  { name: "broad extensions", config: extensions, files: [], runtime: false },
  {
    name: "mixed Google Meet startup",
    config: extensions,
    files: [googleMeetStartup, "extensions/google-meet/src/unknown.test.ts"],
    runtime: false,
  },
  {
    name: "GitHub publication target reads",
    config: gatewayMethods,
    files: [githubReadTarget],
    runtime: true,
  },
  {
    name: "mixed GitHub publication target reads",
    config: gatewayMethods,
    files: [githubReadTarget, "src/gateway/server-methods/unknown.test.ts"],
    runtime: false,
  },
  { name: "broad Gateway aggregate", config: gatewayAggregate, files: [], runtime: false },
  { name: "stream approval", config: gatewayMethods, files: [streamApproval], runtime: true },
  { name: "recap freshness", config: gatewayDatabase, files: [recapFreshness], runtime: true },
  {
    name: "status text",
    config: "test/vitest/vitest.unit.config.ts",
    files: [statusText],
    runtime: true,
  },
  { name: "CI status text", config: unitSrc, files: [statusText], runtime: true },
  { name: "broad CI source unit", config: unitSrc, files: [], runtime: false },
  {
    name: "mixed CI status text",
    config: unitSrc,
    files: [statusText, "src/status/unknown.test.ts"],
    runtime: false,
  },
  {
    name: "mixed status text",
    config: "test/vitest/vitest.unit.config.ts",
    files: [statusText, "src/status/unknown.test.ts"],
    runtime: false,
  },
  {
    name: "aggregate recap freshness",
    config: gatewayAggregate,
    files: [recapFreshness],
    runtime: true,
  },
  {
    name: "mixed recap freshness",
    config: gatewayDatabase,
    files: [recapFreshness, "src/gateway/unknown.test.ts"],
    runtime: false,
  },
  {
    name: "mixed stream approval",
    config: gatewayMethods,
    files: [streamApproval, "src/gateway/server-methods/unknown.test.ts"],
    runtime: false,
  },
  {
    name: "mixed Gateway aggregate",
    config: gatewayAggregate,
    files: [githubReadTarget, "src/gateway/server-methods/unknown.test.ts"],
    runtime: false,
  },
  {
    name: "custom GitHub publication config",
    config: "custom.config.ts",
    files: [githubReadTarget],
    runtime: false,
  },
  { name: "Gateway lifecycle", config: gatewayServer, files: gatewayLifecycle, runtime: true },
  { name: "config RPC", files: [configPatch], config: gatewayServer, runtime: true },
  { name: "cron completion", config: gatewayServer, files: [cronCompletion], runtime: true },
  { name: "cron service", config: gatewayServer, files: [cronService], runtime: true },
  { name: "complete cron cohort", config: gatewayServer, files: cronCohort, runtime: true },
  {
    name: "mixed cron cohort",
    config: gatewayServer,
    files: [...cronCohort, "src/gateway/unknown.test.ts"],
    runtime: false,
  },
  {
    name: "mixed cron service",
    config: gatewayServer,
    files: [cronService, "src/gateway/unknown.test.ts"],
    runtime: false,
  },
  {
    name: "mixed cron completion",
    config: gatewayServer,
    files: [cronCompletion, "src/gateway/unknown.test.ts"],
    runtime: false,
  },
  {
    name: "Gateway acquisition",
    config: gatewayDatabase,
    files: [gatewayAcquisition],
    runtime: true,
  },
  {
    name: "mixed Gateway lifecycle",
    config: gatewayServer,
    files: [...gatewayLifecycle, "src/gateway/unknown.test.ts"],
    runtime: false,
  },
  { name: "agent command", config: commands, files: [agentCommand], runtime: true },
  {
    name: "mixed agent commands",
    config: commands,
    files: [agentCommand, "src/commands/unknown.test.ts"],
    runtime: false,
  },
  { name: "Doctor commands", config: commands, files: doctorCommandFiles, runtime: true },
  {
    name: "plugin update",
    config: "test/vitest/vitest.infra.config.ts",
    files: [pluginUpdate],
    runtime: true,
  },
  { name: "plugin version drift", config: commands, files: [pluginVersionDrift], runtime: true },
  {
    name: "Doctor infra",
    config: "test/vitest/vitest.infra.config.ts",
    files: [
      "src/flows/doctor-health.update-schema.test.ts",
      "src/flows/doctor-health.managed-admission.test.ts",
      "src/flows/doctor-health.managed-approvals.test.ts",
      "src/flows/doctor-health.managed-settlement.test.ts",
      "src/flows/doctor-health.readonly-config.test.ts",
    ],
    runtime: true,
  },
  {
    name: "Doctor unit",
    config: "test/vitest/vitest.unit.config.ts",
    files: [
      "src/flows/doctor-health.migration-refusal.test.ts",
      "src/flows/doctor-health.nocow.test.ts",
      "src/flows/doctor-health.plugin-load.test.ts",
      "src/flows/doctor-health.readonly-filesystem.test.ts",
    ],
    runtime: true,
  },
  {
    name: "broad unit",
    config: "test/vitest/vitest.unit.config.ts",
    files: [],
    runtime: false,
  },
  {
    name: "mixed Doctor unit",
    config: "test/vitest/vitest.unit.config.ts",
    files: ["src/flows/doctor-health.nocow.test.ts", "src/flows/unknown.test.ts"],
    runtime: false,
  },
  {
    name: "mixed Doctor infra",
    config: "test/vitest/vitest.infra.config.ts",
    files: ["src/flows/doctor-health.managed-settlement.test.ts", "src/flows/unknown.test.ts"],
    runtime: false,
  },
  { name: "broad Doctor commands", config: commands, files: [], runtime: false },
  {
    name: "CI volume tooling",
    config: "test/vitest/vitest.unit-fast-isolated.config.ts",
    files: ciVolumeTargets.slice(2),
    runtime: true,
  },
  {
    name: "mixed Doctor commands",
    config: commands,
    files: [...doctorCommandFiles, "src/commands/unknown.test.ts"],
    runtime: false,
  },
  {
    name: "Doctor setup and runtime registry",
    config: "test/vitest/vitest.plugins.config.ts",
    files: [
      "src/plugins/doctor-repair-setup.test.ts",
      "src/plugins/loader.runtime-registry.test.ts",
    ],
    runtime: true,
  },
  {
    name: "plugin reload product",
    config: "test/vitest/vitest.gateway-server.config.ts",
    files: [
      "src/gateway/server.plugin-reload-send-continuation.product.test.ts",
      "src/gateway/server.plugin-reload-send-revocation.product.test.ts",
      "src/gateway/server.setup-config-application.product.test.ts",
    ],
    runtime: true,
  },
  {
    name: "mixed plugin reload product",
    config: "test/vitest/vitest.gateway-server.config.ts",
    files: ["src/gateway/server.plugin-reload-send-revocation.product.test.ts", "unknown.test.ts"],
    runtime: false,
  },
  { name: "reply delivery", config: reply, files: [delivery], runtime: true },
  { name: "broad reply", config: reply, files: [], runtime: false },
  {
    name: "custom reply config",
    config: "custom.config.ts",
    files: [delivery],
    runtime: false,
  },
  {
    name: "mixed reply",
    config: reply,
    files: [delivery, "src/auto-reply/reply/unknown.test.ts"],
    runtime: false,
  },
  { name: "Doctor", config: e2e, files: [doctor], runtime: true },
  { name: "SQLite", config: e2e, files: [sqlite], runtime: true },
  { name: "native host", config: e2e, files: [nativeHost], runtime: true },
  { name: "Discord attachment", config: e2e, files: [discord], runtime: true },
  { name: "exec approval", config: e2e, files: [execApproval], runtime: true },
  {
    name: "all built proofs",
    config: e2e,
    files: [doctor, `./${sqlite}`, nativeHost, discord],
    runtime: true,
  },
  { name: "broad E2E", config: e2e, files: [], runtime: false },
  { name: "E2E directory", config: e2e, files: ["test/scripts"], runtime: false },
  {
    name: "unknown built proof",
    config: e2e,
    files: ["test/scripts/other.built-cli.e2e.test.ts"],
    runtime: false,
  },
  {
    name: "mixed E2E",
    config: e2e,
    files: [doctor, "test/e2e/other.e2e.test.ts"],
    runtime: false,
  },
  { name: "custom config", config: "custom.config.ts", files: [doctor], runtime: false },
  {
    name: "built local PTY canaries",
    config: tui,
    files: [local],
    env: built,
    pattern: TUI_PTY_BUILT_CLI_CANARY_PATTERN,
    runtime: true,
  },
  {
    name: "built local PTY canaries as RegExp",
    config: tui,
    files: [local],
    env: built,
    pattern: new RegExp(TUI_PTY_BUILT_CLI_CANARY_PATTERN),
    runtime: true,
  },
  { name: "complete built local PTY", config: tui, files: [local], env: built, runtime: false },
  {
    name: "arbitrary built local PTY selection",
    config: tui,
    files: [local],
    env: built,
    pattern: "launches openclaw|control-channel",
    runtime: false,
  },
  {
    name: "source local PTY canaries",
    config: tui,
    files: [local],
    pattern: TUI_PTY_BUILT_CLI_CANARY_PATTERN,
    runtime: false,
  },
  { name: "source local PTY", config: tui, files: [local], runtime: false },
  {
    name: "broad built PTY",
    config: tui,
    files: [],
    env: built,
    pattern: TUI_PTY_BUILT_CLI_CANARY_PATTERN,
    runtime: false,
  },
  {
    name: "mixed built PTY",
    config: tui,
    files: [local, "src/tui/tui-pty-harness.e2e.test.ts"],
    env: built,
    pattern: TUI_PTY_BUILT_CLI_CANARY_PATTERN,
    runtime: false,
  },
])("keeps the compiler scope for $name", ({ config, files, env = {}, pattern, runtime }) => {
  expect(shouldUseRuntimeOnlyVitestWorkers(config, ["run", ...files], env, pattern)).toBe(runtime);
});

it.each([
  { name: "Google Meet startup", targets: [googleMeetStartup], config: extensions },
  {
    name: "changed-file check routing",
    targets: [changedLanes],
    config: "test/vitest/vitest.tooling.config.ts",
    preset: "tooling",
  },
  {
    name: "CI Git process fixtures",
    targets: ciGitChecks,
    config: "test/vitest/vitest.tooling.config.ts",
    preset: "tooling",
  },
  {
    name: "test routing and native discovery",
    targets: toolingDiscovery,
    config: "test/vitest/vitest.tooling.config.ts",
    preset: "tooling",
  },
  {
    name: "CI manifest fixtures",
    targets: manifestFixtures,
    config: "test/vitest/vitest.tooling.config.ts",
    preset: "tooling",
  },
  {
    name: "worker lifecycle source checker",
    targets: [lifecycleCheck],
    config: "test/vitest/vitest.tooling.config.ts",
    preset: "tooling",
  },
  {
    name: "CI failure diagnostics",
    targets: [ciFailedTests],
    config: "test/vitest/vitest.tooling.config.ts",
    preset: "tooling",
  },
  {
    name: "native PR provisioning",
    targets: [prProvision],
    config: "test/vitest/vitest.infra.config.ts",
  },
  {
    name: "update preparation failures",
    targets: [updateFailure],
    config: "test/vitest/vitest.infra.config.ts",
  },
  { name: "plugin updates", targets: [pluginUpdate], config: "test/vitest/vitest.infra.config.ts" },
  { name: "plugin version drift", targets: [pluginVersionDrift], config: commands },
  { name: "agent command", targets: [agentCommand], config: commands },
  { name: "GitHub publication target", targets: [githubReadTarget], config: gatewayAggregate },
  { name: "stream approval", targets: [streamApproval], config: gatewayAggregate },
  { name: "recap freshness", targets: [recapFreshness], config: gatewayDatabase },
  { name: "status text", targets: [statusText], config: "test/vitest/vitest.unit.config.ts" },
  { name: "cron completion", targets: [cronCompletion], config: gatewayServer },
  { name: "cron service", targets: [cronService], config: gatewayServer },
  { name: "complete cron cohort", targets: cronCohort, config: gatewayServer },
])("uses narrow workers for the planned $name", ({ targets, config, preset = "runtime" }) => {
  const plans = buildVitestRunPlans(targets);
  expect(plans).toHaveLength(1);
  const plan = plans[0]!;
  expect(plan.config).toBe(config);
  expect(
    (preset === "tooling" ? shouldUseToolingOnlyVitestWorkers : shouldUseRuntimeOnlyVitestWorkers)(
      plan.config,
      ["run", ...plan.forwardedArgs],
      {},
      undefined,
      plan.includePatterns ?? undefined,
    ),
  ).toBe(true);
  expect(
    resolveCiVitestWorkerPreset([
      { configs: [plan.config], includePatterns: plan.includePatterns },
    ]),
  ).toBe(preset);
});

it.each([
  { targets: [googleMeetStartup], extraArgs: false, preset: "runtime" },
  { targets: [googleMeetStartup, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: [googleMeetStartup], extraArgs: true, preset: "full" },
  { targets: [changedLanes], extraArgs: false, preset: "tooling" },
  { targets: [changedLanes, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: [changedLanes], extraArgs: true, preset: "full" },
  { targets: [ciGitChecks[0]!], extraArgs: false, preset: "tooling" },
  { targets: [ciGitChecks[1]!], extraArgs: false, preset: "tooling" },
  { targets: ciGitChecks, extraArgs: false, preset: "tooling" },
  { targets: [...ciGitChecks, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: ciGitChecks, extraArgs: true, preset: "full" },
  { targets: toolingDiscovery, extraArgs: false, preset: "tooling" },
  { targets: [...toolingDiscovery, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: toolingDiscovery, extraArgs: true, preset: "full" },
  { targets: manifestFixtures, extraArgs: false, preset: "tooling" },
  { targets: [...manifestFixtures, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: manifestFixtures, extraArgs: true, preset: "full" },
  { targets: [lifecycleCheck], extraArgs: false, preset: "tooling" },
  { targets: [lifecycleCheck, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: [lifecycleCheck], extraArgs: true, preset: "full" },
  { targets: [ciFailedTests], extraArgs: false, preset: "tooling" },
  { targets: [ciFailedTests, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: [ciFailedTests], extraArgs: true, preset: "full" },
  { targets: [prProvision], extraArgs: false, preset: "runtime" },
  { targets: [prProvision, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: [prProvision], extraArgs: true, preset: "full" },
  { targets: [agentCommand], extraArgs: false, preset: "runtime" },
  { targets: [agentCommand, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: [agentCommand], extraArgs: true, preset: "full" },
  { targets: [updateFailure], extraArgs: false, preset: "runtime" },
  { targets: [updateFailure, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: [updateFailure], extraArgs: true, preset: "full" },
  { targets: [pluginUpdate, pluginVersionDrift], extraArgs: false, preset: "runtime" },
  { targets: [pluginUpdate, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: [pluginVersionDrift, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: [pluginUpdate, pluginVersionDrift], extraArgs: true, preset: "full" },
  { targets: ciVolumeTargets, extraArgs: false, preset: "runtime" },
  { targets: [...ciVolumeTargets, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: [githubReadTarget], extraArgs: false, preset: "runtime" },
  { targets: [githubReadTarget, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: [streamApproval], extraArgs: false, preset: "runtime" },
  { targets: [streamApproval, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: [recapFreshness], extraArgs: false, preset: "runtime" },
  { targets: [recapFreshness, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: [statusText], extraArgs: false, preset: "runtime" },
  { targets: [statusText, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: [statusText], extraArgs: true, preset: "full" },
  { targets: [cronCompletion], extraArgs: false, preset: "runtime" },
  { targets: [cronCompletion, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: [cronService], extraArgs: false, preset: "runtime" },
  { targets: cronCohort, extraArgs: false, preset: "runtime" },
  { targets: [...cronCohort, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: [cronService, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: [...gatewayLifecycle, gatewayAcquisition], extraArgs: false, preset: "runtime" },
  { targets: [execApproval, delivery], extraArgs: false, preset: "runtime" },
  { targets: [execApproval, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: [execApproval], extraArgs: true, preset: "full" },
])("keeps CI target workers $preset for $targets", ({ targets, extraArgs, preset }) => {
  expect(
    resolveCiVitestWorkerPreset(
      targets.map((target) => ({ target })),
      extraArgs,
    ),
  ).toBe(preset);
});

it.each([
  { files: [statusText], extraArgs: false, preset: "runtime" },
  { files: [statusText, "src/status/unknown.test.ts"], extraArgs: false, preset: "full" },
  { files: [], extraArgs: false, preset: "full" },
  { files: [statusText], extraArgs: true, preset: "full" },
])("keeps CI source-unit workers $preset for $files", ({ files, extraArgs, preset }) => {
  expect(
    resolveCiVitestWorkerPreset([{ configs: [unitSrc], includePatterns: files }], extraArgs),
  ).toBe(preset);
});

it.each([
  { build: "runtime", files: [configPatch], preset: "runtime" },
  { build: "private-qa", files: [configPatch], preset: "full" },
  { build: "runtime", files: [configPatch], requiresDist: true, preset: "full" },
  { build: "unknown", files: [configPatch], preset: "full" },
  { build: "runtime", files: [configPatch, "src/gateway/unknown.test.ts"], preset: "full" },
  { build: "runtime", files: [], preset: "full" },
])(
  "keeps $build build workers $preset for $files",
  ({ build, files, requiresDist = false, preset }) => {
    expect(
      resolveCiVitestWorkerPreset([
        { configs: [gatewayServer], includePatterns: files, pretestBuildMode: build, requiresDist },
      ]),
    ).toBe(preset);
  },
);

it("retains full workers when the boundary inventory gains an unqualified owner", () => {
  const previousLength = boundaryTestFiles.length;
  boundaryTestFiles.push("test/new-boundary-owner.test.ts");
  try {
    expect(
      shouldUseToolingOnlyVitestWorkers("test/vitest/vitest.boundary.config.ts", ["run"], {}),
    ).toBe(false);
  } finally {
    boundaryTestFiles.length = previousLength;
  }
});

it("keeps the built PTY CI canary aligned with runtime-only preparation", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  expect(workflow).toContain(`--testNamePattern "${TUI_PTY_BUILT_CLI_CANARY_PATTERN}"`);
});
