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
const pluginUpdate = "src/plugins/update.test.ts";
const agentCommand = "src/commands/agent.test.ts";
const pluginVersionDrift =
  "src/commands/doctor/shared/missing-configured-plugin-install.version-drift.test.ts";
const unitSrc = "test/vitest/vitest.unit-src.config.ts";
const personalEnrollment = "src/gateway/server.auth.trusted-proxy-device-autoapprove.test.ts";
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
const scopeMatrix = "src/gateway/server.operator-role-scope-matrix.test.ts";
const stopFollowup = "src/gateway/server.subagent-stop-followup.product.test.ts";
const gatewayRuntimeProofs = [scopeMatrix, stopFollowup];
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
const changedLanes = "test/scripts/changed-lanes.test.ts";
const googleMeetStartup = "extensions/google-meet/src/transports/chrome-startup.test.ts";
const extensions = "test/vitest/vitest.extensions.config.ts";
const ciGitChecks = ["test/scripts/ci-git-owner.test.ts", "test/scripts/ci-linux-git.test.ts"];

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
  { name: "stream approval", config: gatewayMethods, files: [streamApproval], runtime: true },
  { name: "recap freshness", config: gatewayDatabase, files: [recapFreshness], runtime: true },
  {
    name: "status text",
    config: "test/vitest/vitest.unit.config.ts",
    files: [statusText],
    runtime: true,
  },
  { name: "CI status text", config: unitSrc, files: [statusText], runtime: true },
  {
    name: "aggregate recap freshness",
    config: gatewayAggregate,
    files: [recapFreshness],
    runtime: true,
  },
  { name: "Gateway lifecycle", config: gatewayServer, files: gatewayLifecycle, runtime: true },
  {
    name: "personal enrollment",
    config: gatewayServer,
    files: [personalEnrollment],
    runtime: true,
  },
  { name: "Gateway scope matrix", config: gatewayServer, files: [scopeMatrix], runtime: true },
  { name: "Gateway stop follow-up", config: gatewayServer, files: [stopFollowup], runtime: true },
  {
    name: "Gateway runtime proofs",
    config: gatewayAggregate,
    files: gatewayRuntimeProofs,
    runtime: true,
  },
  {
    name: "mixed Gateway runtime proofs",
    config: gatewayAggregate,
    files: [...gatewayRuntimeProofs, "src/gateway/unknown.test.ts"],
    runtime: false,
  },
  { name: "config RPC", files: [configPatch], config: gatewayServer, runtime: true },
  { name: "cron completion", config: gatewayServer, files: [cronCompletion], runtime: true },
  { name: "cron service", config: gatewayServer, files: [cronService], runtime: true },
  { name: "complete cron cohort", config: gatewayServer, files: cronCohort, runtime: true },
  {
    name: "Gateway acquisition",
    config: gatewayDatabase,
    files: [gatewayAcquisition],
    runtime: true,
  },
  { name: "agent command", config: commands, files: [agentCommand], runtime: true },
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
    name: "CI volume tooling",
    config: "test/vitest/vitest.unit-fast-isolated.config.ts",
    files: ciVolumeTargets.slice(2),
    runtime: true,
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
    ],
    runtime: true,
  },
  { name: "reply delivery", config: reply, files: [delivery], runtime: true },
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
    name: "CI Git process fixtures",
    targets: ciGitChecks,
    config: "test/vitest/vitest.tooling.config.ts",
    preset: "tooling",
  },
  {
    name: "installed cold catalog",
    targets: ["test/scripts/installed-profile-defaults.test.ts"],
    config: "test/vitest/vitest.unit-fast-isolated.config.ts",
    preset: "tooling",
  },
  {
    name: "lint suppression scan",
    targets: ["test/scripts/lint-suppressions.test.ts"],
    config: "test/vitest/vitest.tooling.config.ts",
    preset: "tooling",
  },
  {
    name: "DeepSeek catalog defaults",
    targets: ["test/scripts/deepseek-profile-defaults.test.ts"],
    config: "test/vitest/vitest.tooling.config.ts",
    preset: "tooling",
  },
  { name: "GitHub publication target", targets: [githubReadTarget], config: gatewayAggregate },
  { name: "Gateway scope matrix", targets: [scopeMatrix], config: gatewayServer },
  { name: "Gateway stop follow-up", targets: [stopFollowup], config: gatewayServer },
  { name: "Gateway runtime proofs", targets: gatewayRuntimeProofs, config: gatewayServer },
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
  { targets: [personalEnrollment], extraArgs: false, preset: "runtime" },
  { targets: [`./${personalEnrollment}`], extraArgs: false, preset: "runtime" },
  { targets: [personalEnrollment.replaceAll("/", "\\")], extraArgs: false, preset: "runtime" },
  { targets: [`./${changedLanes}`], extraArgs: false, preset: "tooling" },
  { targets: [], extraArgs: false, preset: "full" },
  { targets: [personalEnrollment, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: [changedLanes], extraArgs: false, preset: "tooling" },
  { targets: [changedLanes, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: [changedLanes], extraArgs: true, preset: "full" },
  { targets: [execApproval, delivery], extraArgs: false, preset: "runtime" },
  { targets: [execApproval, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: gatewayRuntimeProofs, extraArgs: false, preset: "runtime" },
  { targets: [...gatewayRuntimeProofs, "unknown.test.ts"], extraArgs: false, preset: "full" },
  { targets: gatewayRuntimeProofs, extraArgs: true, preset: "full" },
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
  { build: "runtime", files: gatewayRuntimeProofs, preset: "runtime" },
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

it("shares tooling workers across the cold-catalog CI shard", () => {
  const plans = [
    { configs: ["test/vitest/vitest.boundary.config.ts"] },
    {
      configs: ["test/vitest/vitest.unit-fast-isolated.config.ts"],
      includePatterns: ["test/scripts/installed-profile-defaults.test.ts"],
    },
    {
      configs: ["test/vitest/vitest.tooling.config.ts"],
      includePatterns: ["test/scripts/runtime-process-build-graph.test.ts"],
    },
    {
      configs: ["test/vitest/vitest.tooling.config.ts"],
      includePatterns: ["test/scripts/pr-wrapper-source-closure.test.ts"],
    },
    {
      configs: ["test/vitest/vitest.tooling.config.ts"],
      includePatterns: ["test/scripts/eager-import-closure.test.ts"],
    },
  ];
  expect(resolveCiVitestWorkerPreset(plans)).toBe("tooling");
  expect(resolveCiVitestWorkerPreset(plans, true)).toBe("full");
  plans[1]!.includePatterns!.push("test/scripts/unknown-catalog.test.ts");
  expect(resolveCiVitestWorkerPreset(plans)).toBe("full");
});

it("shares tooling workers across the lint-suppression CI shard", () => {
  const plans = [
    "test/scripts/eager-import-closure.test.ts",
    "test/scripts/plugin-sdk-surface-report.test.ts",
    "test/scripts/runtime-process-build-graph.test.ts",
    "test/scripts/lint-suppressions.test.ts",
  ].map((file) => ({
    configs: ["test/vitest/vitest.tooling.config.ts"],
    includePatterns: [file],
  }));
  expect(resolveCiVitestWorkerPreset(plans)).toBe("tooling");
  expect(resolveCiVitestWorkerPreset(plans, true)).toBe("full");
  plans[3]!.includePatterns.push("test/scripts/unknown-lint.test.ts");
  expect(resolveCiVitestWorkerPreset(plans)).toBe("full");
});

it("shares tooling workers across the DeepSeek catalog CI shard", () => {
  const plans = [
    [
      "test/scripts/deepseek-profile-defaults.test.ts",
      "test/scripts/update-restart-module-outcome.test.ts",
    ],
    ["test/scripts/lint-suppressions.test.ts", "test/scripts/test-projects.test.ts"],
    ["test/scripts/eager-import-closure.test.ts"],
    ["test/scripts/plugin-sdk-surface-report.test.ts"],
    ["test/scripts/runtime-process-build-graph.test.ts"],
  ].map((includePatterns) => ({
    configs: ["test/vitest/vitest.tooling.config.ts"],
    includePatterns,
  }));
  expect(resolveCiVitestWorkerPreset(plans)).toBe("tooling");
  expect(resolveCiVitestWorkerPreset(plans, true)).toBe("full");
  plans[0]!.includePatterns.push("test/scripts/unknown-catalog.test.ts");
  expect(resolveCiVitestWorkerPreset(plans)).toBe("full");
});

it("keeps the built PTY CI canary aligned with runtime-only preparation", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  expect(workflow).toContain(`--testNamePattern "${TUI_PTY_BUILT_CLI_CANARY_PATTERN}"`);
});
