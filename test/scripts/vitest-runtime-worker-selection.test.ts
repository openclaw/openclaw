import fs, { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  TUI_PTY_BUILT_CLI_CANARY_PATTERN,
  canRunE2eFromSource,
  canUseRuntimeVitestWorkers,
  resolveCiVitestWorkerPreset,
  shouldUseRuntimeOnlyVitestWorkers,
  shouldUseToolingOnlyVitestWorkers,
} from "../../scripts/lib/vitest-runtime-selection.mts";
import { buildVitestRunPlans } from "../../scripts/test-projects.test-support.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { boundaryTestFiles, e2eSourceTestFiles } from "../vitest/vitest.unit-paths.mjs";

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

function runtimeWorkers(name: string, config: string, files: string[]) {
  return { name, config, files, runtime: true };
}

function fullWorkers(name: string, config: string, files: string[]) {
  return { name, config, files, runtime: false };
}

it.each<ReturnType<typeof runtimeWorkers> & { env?: NodeJS.ProcessEnv; pattern?: string | RegExp }>(
  [
    runtimeWorkers("Google Meet startup", extensions, [googleMeetStartup]),
    fullWorkers("broad extensions", extensions, []),
    fullWorkers("mixed Google Meet startup", extensions, [
      googleMeetStartup,
      "extensions/google-meet/src/unknown.test.ts",
    ]),
    runtimeWorkers("GitHub publication target reads", gatewayMethods, [githubReadTarget]),
    runtimeWorkers("stream approval", gatewayMethods, [streamApproval]),
    runtimeWorkers("recap freshness", gatewayDatabase, [recapFreshness]),
    runtimeWorkers("status text", "test/vitest/vitest.unit.config.ts", [statusText]),
    runtimeWorkers("CI status text", unitSrc, [statusText]),
    runtimeWorkers("aggregate recap freshness", gatewayAggregate, [recapFreshness]),
    runtimeWorkers("Gateway lifecycle", gatewayServer, gatewayLifecycle),
    runtimeWorkers("Gateway scope matrix", gatewayServer, [scopeMatrix]),
    runtimeWorkers("Gateway stop follow-up", gatewayServer, [stopFollowup]),
    runtimeWorkers("Gateway runtime proofs", gatewayAggregate, gatewayRuntimeProofs),
    fullWorkers("mixed Gateway runtime proofs", gatewayAggregate, [
      ...gatewayRuntimeProofs,
      "src/gateway/unknown.test.ts",
    ]),
    runtimeWorkers("config RPC", gatewayServer, [configPatch]),
    runtimeWorkers("cron completion", gatewayServer, [cronCompletion]),
    runtimeWorkers("cron service", gatewayServer, [cronService]),
    runtimeWorkers("complete cron cohort", gatewayServer, cronCohort),
    runtimeWorkers("Gateway acquisition", gatewayDatabase, [gatewayAcquisition]),
    runtimeWorkers("agent command", commands, [agentCommand]),
    runtimeWorkers("Doctor commands", commands, doctorCommandFiles),
    runtimeWorkers("plugin update", "test/vitest/vitest.infra.config.ts", [pluginUpdate]),
    runtimeWorkers("plugin version drift", commands, [pluginVersionDrift]),
    runtimeWorkers("Doctor infra", "test/vitest/vitest.infra.config.ts", [
      "src/flows/doctor-health.update-schema.test.ts",
      "src/flows/doctor-health.managed-admission.test.ts",
      "src/flows/doctor-health.managed-approvals.test.ts",
      "src/flows/doctor-health.managed-settlement.test.ts",
      "src/flows/doctor-health.readonly-config.test.ts",
    ]),
    runtimeWorkers("Doctor unit", "test/vitest/vitest.unit.config.ts", [
      "src/flows/doctor-health.migration-refusal.test.ts",
      "src/flows/doctor-health.nocow.test.ts",
      "src/flows/doctor-health.plugin-load.test.ts",
      "src/flows/doctor-health.readonly-filesystem.test.ts",
    ]),
    runtimeWorkers(
      "CI volume tooling",
      "test/vitest/vitest.unit-fast-isolated.config.ts",
      ciVolumeTargets.slice(2),
    ),
    runtimeWorkers("Doctor setup and runtime registry", "test/vitest/vitest.plugins.config.ts", [
      "src/plugins/doctor-repair-setup.test.ts",
      "src/plugins/loader.runtime-registry.test.ts",
    ]),
    runtimeWorkers("plugin reload product", "test/vitest/vitest.gateway-server.config.ts", [
      "src/gateway/server.plugin-reload-send-continuation.product.test.ts",
      "src/gateway/server.plugin-reload-send-revocation.product.test.ts",
      "src/gateway/server.setup-config-application.product.test.ts",
    ]),
    runtimeWorkers("reply delivery", reply, [delivery]),
    runtimeWorkers("Doctor", e2e, [doctor]),
    runtimeWorkers("SQLite", e2e, [sqlite]),
    runtimeWorkers("native host", e2e, [nativeHost]),
    runtimeWorkers("Discord attachment", e2e, [discord]),
    runtimeWorkers("exec approval", e2e, [execApproval]),
    runtimeWorkers("all built proofs", e2e, [doctor, `./${sqlite}`, nativeHost, discord]),
    fullWorkers("broad E2E", e2e, []),
    fullWorkers("E2E directory", e2e, ["test/scripts"]),
    fullWorkers("mixed E2E", e2e, [doctor, "test/e2e/other.e2e.test.ts"]),
    fullWorkers("custom config", "custom.config.ts", [doctor]),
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
  ],
)("keeps the compiler scope for $name", ({ config, files, env = {}, pattern, runtime }) => {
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

it.each([
  { name: "a product test", files: ["src/gateway/server-startup-early.test.ts"], runtime: true },
  {
    name: "a test whose helper names a fixture",
    files: ["src/gateway/gateway-cli-backend.connect.test.ts"],
    runtime: false,
  },
  {
    name: "a test whose helper names a built test-only path",
    files: ["src/cli/update-cli/update-command-candidate-authority.process.test.ts"],
    runtime: false,
  },
  {
    name: "a mixed selection",
    files: [
      "src/gateway/server-startup-early.test.ts",
      "src/gateway/gateway-cli-backend.connect.test.ts",
    ],
    runtime: false,
  },
  { name: "a missing file", files: ["src/gateway/unknown.test.ts"], runtime: false },
  { name: "a directory", files: ["src/gateway"], runtime: false },
  {
    name: "a hosted run",
    files: ["src/gateway/server-startup-early.test.ts"],
    env: { GITHUB_ACTIONS: "true" },
    runtime: false,
  },
])("chooses local workers for $name", ({ files, env = {}, runtime }) => {
  expect(canUseRuntimeVitestWorkers(gatewayServer, ["run", ...files], env)).toBe(runtime);
});

it("keeps the built PTY CI canary aligned with runtime-only preparation", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  expect(workflow).toContain(`--testNamePattern "${TUI_PTY_BUILT_CLI_CANARY_PATTERN}"`);
});

const e2eRoots = useAutoCleanupTempDirTracker(afterEach);
const [listed = "", alsoListed = ""] = e2eSourceTestFiles;
const unlisted = "test/openclaw-launcher.e2e.test.ts";

it.each<{
  name: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  patterns?: string[];
  output?: string;
  absolute?: boolean;
  source: boolean;
}>([
  { name: "listed files", args: [listed, `./${alsoListed}`], source: true },
  { name: "a listed plan", args: [], patterns: [listed], source: true },
  { name: "an absolute path to a listed file", absolute: true, source: true },
  { name: "an unlisted file", args: [unlisted], source: false },
  { name: "a mix with one unlisted file", args: [listed, unlisted], source: false },
  { name: "an existing build", output: "dist", source: false },
  { name: "an existing runtime overlay", output: "dist-runtime", source: false },
  { name: "a directory", args: [path.posix.dirname(listed)], source: false },
  { name: "a glob", args: [], patterns: ["src/**/*.e2e.test.ts"], source: false },
  { name: "the whole suite", args: [], source: false },
  { name: "a prebuilt runtime", env: { OPENCLAW_E2E_USE_PREBUILT_DIST: "1" }, source: false },
])("skips the E2E build only when safe: $name", (entry) => {
  const cwd = e2eRoots.make("e2e-source-");
  if (entry.output) {
    fs.mkdirSync(path.join(cwd, entry.output));
  }
  const args = ["run", ...(entry.args ?? [entry.absolute ? path.join(cwd, listed) : listed])];
  expect(canRunE2eFromSource(args, entry.env ?? {}, entry.patterns, cwd)).toBe(entry.source);
});

it("lists only existing E2E files that run without the build, sorted", () => {
  expect(e2eSourceTestFiles.filter((file) => !fs.existsSync(file))).toEqual([]);
  expect(e2eSourceTestFiles).toEqual([...new Set(e2eSourceTestFiles)].toSorted());
});
