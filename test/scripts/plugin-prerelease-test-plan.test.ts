import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, matchesGlob } from "node:path";
import { runInNewContext } from "node:vm";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { listAvailableExtensionIds } from "../../scripts/lib/changed-extensions.mts";
import { findLaneByName } from "../../scripts/lib/docker-e2e-plan.mts";
import { BUNDLED_PLUGIN_INSTALL_UNINSTALL_SHARDS } from "../../scripts/lib/docker-e2e-scenarios.mts";
import {
  resolveExtensionTestPlan,
  resolveExtensionTestConfig,
} from "../../scripts/lib/extension-test-plan.mts";
import {
  assertPluginPrereleaseTestPlanComplete,
  createPluginPrereleaseTestPlan,
  resolvePluginPrereleaseExtensionRuntime,
} from "../../scripts/lib/plugin-prerelease-test-plan.mts";
import { resolveVitestPretestBuildMode } from "../../scripts/lib/vitest-build-prerequisites.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  evaluateWorkflowExpression,
  evaluateWorkflowRunner,
  runWorkflowShellScript,
} from "./ci-workflow.test-support.js";
import { parseExtensionMatrix } from "./plugin-prerelease.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

type WorkflowStep = {
  id?: string;
  env?: Record<string, string>;
  name?: string;
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
};

function readFullReleaseValidationWorkflow() {
  return parse(readFileSync(".github/workflows/full-release-validation.yml", "utf8"));
}

function readPluginPrereleaseWorkflow() {
  return parse(readFileSync(".github/workflows/plugin-prerelease.yml", "utf8"));
}

function getDockerLane(name: string) {
  const lane = findLaneByName(name);
  if (!lane) {
    throw new Error(`Missing Docker E2E lane ${name}`);
  }
  return lane;
}

function pluginCandidateArtifactJson(selectedSha = "a".repeat(40)) {
  return JSON.stringify({
    packageArtifactName: "docker-e2e-package-123-1",
    packageArtifactId: "456",
    packageArtifactDigest: "b".repeat(64),
    packageArtifactRunId: "123",
    packageArtifactRunAttempt: "1",
    packageFileName: "openclaw-current.tgz",
    packageSourceSha: selectedSha,
    packageSha256: "c".repeat(64),
    packageVersion: "2026.8.1",
    imageArtifactName: "docker-e2e-shared-images-123-1",
    imageArtifactId: "789",
    imageArtifactDigest: "d".repeat(64),
    imageArtifactRunId: "123",
    imageArtifactRunAttempt: "1",
    imageArchiveSha256: "e".repeat(64),
  });
}

function runPluginPhaseValidation(params: {
  candidateArtifactJson?: string;
  expectedSha?: string;
  fullReleaseValidation?: boolean;
  phase: string;
}) {
  const workflow = readPluginPrereleaseWorkflow();
  const step = workflow.jobs.preflight.steps.find(
    (candidate: WorkflowStep) => candidate.name === "Validate phase inputs",
  );
  if (!step?.run) {
    throw new Error("Missing plugin prerelease phase validation step");
  }
  return runWorkflowShellScript(step.run, {
    env: {
      CANDIDATE_ARTIFACT_JSON: params.candidateArtifactJson ?? "",
      EXPECTED_SHA: params.expectedSha ?? "",
      FULL_RELEASE_VALIDATION: String(params.fullReleaseValidation ?? true),
      PATH: process.env.PATH,
      PHASE: params.phase,
    },
  });
}

function runPluginManifest(
  phase: "all" | "candidate" | "independent",
  eventName = "workflow_dispatch",
  runtimePolicy = "",
  targetRoot?: string,
  runnerBackend = "",
  boatJobLimit = "20",
) {
  const workflow = readPluginPrereleaseWorkflow();
  const step = workflow.jobs.preflight.steps.find(
    (candidate: WorkflowStep) => candidate.name === "Build plugin prerelease manifest",
  );
  if (!step?.run) {
    throw new Error("Missing plugin prerelease manifest step");
  }
  const root = tempDirs.make("openclaw-plugin-prerelease-phase-");
  const outputPath = join(root, "github-output");
  const run = step.run.replace(
    "./.frv-tooling/scripts/lib/ci-blacksmith-capacity.mjs",
    new URL("../../scripts/lib/ci-blacksmith-capacity.mjs", import.meta.url).href,
  );
  const result = runWorkflowShellScript(run, {
    cwd: targetRoot,
    linuxWorkflow: true,
    env: {
      FULL_RELEASE_VALIDATION: eventName === "schedule" ? "false" : "true",
      GITHUB_EVENT_NAME: eventName,
      GITHUB_REPOSITORY: "openclaw/openclaw",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_OUTPUT: outputPath,
      PATH: process.env.PATH,
      PHASE: phase,
      OPENCLAW_CI_RUNNER_BACKEND: runnerBackend,
      OPENCLAW_CI_BOAT_NODE_JOB_LIMIT: boatJobLimit,
      OPENCLAW_CI_TEST_RUNTIME_POLICY: runtimePolicy,
    },
  });
  return {
    output: existsSync(outputPath) ? readFileSync(outputPath, "utf8") : "",
    result,
  };
}

function runPluginSummary(params: {
  docker: string;
  extensions: string;
  inspector?: string;
  node: string;
  runDocker: boolean;
  runExtensions: boolean;
  runNode: boolean;
  runNpmSecurity: boolean;
  runStatic: boolean;
  static: string;
}) {
  const workflow = readPluginPrereleaseWorkflow();
  const step = workflow.jobs["plugin-prerelease-suite"].steps.find(
    (candidate: WorkflowStep) => candidate.name === "Verify plugin prerelease suite",
  );
  if (!step?.run) {
    throw new Error("Missing plugin prerelease summary step");
  }
  return runWorkflowShellScript(step.run, {
    env: {
      DOCKER_RESULT: params.docker,
      EXTENSIONS_RESULT: params.extensions,
      INSPECTOR_RESULT: params.inspector ?? "skipped",
      NODE_RESULT: params.node,
      PATH: process.env.PATH,
      RUN_DOCKER: String(params.runDocker),
      RUN_EXTENSIONS: String(params.runExtensions),
      RUN_NODE: String(params.runNode),
      RUN_NPM_SECURITY: String(params.runNpmSecurity),
      RUN_STATIC: String(params.runStatic),
      SECURITY_RESULT: "success",
      STATIC_RESULT: params.static,
    },
  });
}

describe("scripts/lib/plugin-prerelease-test-plan.mts", () => {
  it.each([
    { fullReleaseValidation: false, expectedPolicy: "bun-all", requiresBun: true },
    { fullReleaseValidation: true, expectedPolicy: "dual-all", requiresBun: true },
    {
      fullReleaseValidation: false,
      runtimePolicy: " node ",
      expectedPolicy: "node",
      requiresBun: false,
    },
    {
      fullReleaseValidation: true,
      runtimePolicy: "node",
      expectedPolicy: "node",
      requiresBun: false,
    },
    {
      fullReleaseValidation: false,
      runtimePolicy: "dual-all",
      expectedPolicy: "dual-all",
      requiresBun: true,
    },
    {
      fullReleaseValidation: true,
      runtimePolicy: "bun-all",
      expectedPolicy: "bun-all",
      requiresBun: true,
    },
  ])(
    "selects $expectedPolicy for release=$fullReleaseValidation with override=$runtimePolicy",
    async ({ fullReleaseValidation, runtimePolicy, expectedPolicy, requiresBun }) => {
      expect(
        await resolvePluginPrereleaseExtensionRuntime({
          fullReleaseValidation,
          env: { OPENCLAW_CI_TEST_RUNTIME_POLICY: runtimePolicy },
        }),
      ).toEqual({ test_runtime_policy: expectedPolicy, requires_bun: requiresBun });
    },
  );

  it("runs the package and Docker product lanes through the existing scheduler", () => {
    const plan = assertPluginPrereleaseTestPlanComplete();

    expect(plan.dockerLanes).toEqual([
      "npm-onboard-channel-agent",
      "npm-onboard-discord-candidate-channel-agent",
      "npm-onboard-slack-candidate-channel-agent",
      "doctor-switch",
      "update-channel-switch",
      "plugins-offline",
      "plugins",
      "kitchen-sink-plugin",
      "kitchen-sink-rpc",
      "plugin-update",
      "config-reload",
      "gateway-network",
      "mcp-channels",
      "cron-mcp-cleanup",
      ...Array.from(
        { length: BUNDLED_PLUGIN_INSTALL_UNINSTALL_SHARDS },
        (_, index) => `bundled-plugin-install-uninstall-${index}`,
      ),
    ]);

    for (const lane of plan.dockerLanes) {
      expect(getDockerLane(lane).name).toBe(lane);
    }
    const candidateLane = getDockerLane("npm-onboard-discord-candidate-channel-agent");
    expect(candidateLane.command).toContain("OPENCLAW_DOCKER_E2E_TRUSTED_HARNESS_DIR");
    expect(candidateLane.command).toContain(
      'OPENCLAW_LIVE_DOCKER_REPO_ROOT="${OPENCLAW_DOCKER_E2E_REPO_ROOT:-$PWD}"',
    );
  });

  it("uses kitchen-sink npm and ClawHub scenarios as the registry install canary", () => {
    const lane = getDockerLane("kitchen-sink-plugin");
    const script = readFileSync("scripts/e2e/kitchen-sink-plugin-docker.sh", "utf8");
    const sweepScript = readFileSync("scripts/e2e/lib/kitchen-sink-plugin/sweep.sh", "utf8");
    const assertionsScript = readFileSync(
      "scripts/e2e/lib/kitchen-sink-plugin/assertions.mjs",
      "utf8",
    );

    expect(lane).toEqual({
      command: "OPENCLAW_SKIP_DOCKER_BUILD=1 pnpm test:docker:kitchen-sink-plugin",
      e2eImageKind: "functional",
      live: false,
      name: "kitchen-sink-plugin",
      resources: ["npm"],
      stateScenario: "empty",
      weight: 3,
    });
    const recordedVersion = readFileSync(
      "scripts/e2e/lib/kitchen-sink-plugin/npm-version.txt",
      "utf8",
    ).trim();
    expect(recordedVersion).toMatch(/^\d+\.\d+\.\d+(?:[+-][0-9A-Za-z.-]+)?$/);
    expect(script).toContain("npm:@openclaw/kitchen-sink@beta");
    expect(script).toContain("clawhub:@openclaw/kitchen-sink@latest");
    expect(script).toContain("clawhub:@openclaw/kitchen-sink@beta");
    expect(script).toContain("OPENCLAW_KITCHEN_SINK_PLUGIN_MAX_MEMORY_MIB");
    expect(script).toContain(
      "npm-to-clawhub|clawhub:@openclaw/kitchen-sink@latest|openclaw-kitchen-sink-fixture|clawhub|success|basic||${KITCHEN_SINK_NPM_SPEC}",
    );
    expect(script).toContain("scripts/e2e/lib/kitchen-sink-plugin/sweep.sh");
    expect(sweepScript).toContain('plugins install "$KITCHEN_SINK_SPEC" --force');
    expect(sweepScript).toContain('plugins install "$KITCHEN_SINK_PREINSTALL_SPEC" --force');
    expect(sweepScript).toContain("assert-cutover-preinstalled");
    expect(sweepScript).toContain('install_args+=("--force")');
    expect(sweepScript).toContain("KITCHEN_SINK_PERSONALITY");
    expect(sweepScript).toContain("OPENCLAW_KITCHEN_SINK_PERSONALITY");
    expect(sweepScript).toContain('plugins uninstall "$KITCHEN_SINK_SPEC" --force');
    const successScenario = sweepScript.slice(
      sweepScript.indexOf("run_success_scenario()"),
      sweepScript.indexOf("run_failure_scenario()"),
    );
    const installIndex = successScenario.indexOf('plugins install "${install_args[@]}" --force');
    const configureIndex = successScenario.indexOf("assertions.mjs configure-runtime");
    const enableIndex = successScenario.indexOf('plugins enable "$KITCHEN_SINK_ID"');
    expect(installIndex).toBeGreaterThanOrEqual(0);
    expect(configureIndex).toBeGreaterThan(installIndex);
    expect(enableIndex).toBeGreaterThan(configureIndex);
    expect(successScenario).toContain('plugins inspect "$KITCHEN_SINK_ID" --runtime --json');
    expect(successScenario).toContain("plugins inspect --all --runtime --json");
    expect(sweepScript).toContain("run_failure_scenario");
    expect(assertionsScript).toContain("assertCutoverPreinstalled");
    expect(assertionsScript).toContain("record.source !== source");
    expect(assertionsScript).toContain("record.clawhubPackage !== packageName");
    expect(assertionsScript).toContain("record.artifactKind");
    expect(assertionsScript).toContain("assertClawHubExternalInstallContract");
    expect(assertionsScript).toContain("expectedErrorMessages");
    expect(assertionsScript).toContain(
      'const INVALID_PROBE_DIAGNOSTIC_SURFACE_MODES = new Set(["full", "adversarial"]);',
    );
    expect(assertionsScript).toContain("!INVALID_PROBE_DIAGNOSTIC_SURFACE_MODES.has(surfaceMode)");
    expect(readFileSync("scripts/e2e/lib/clawhub-fixture-server.cjs", "utf8")).toContain(
      'from "openclaw/plugin-sdk/plugin-entry"',
    );
    expect(readFileSync("scripts/e2e/lib/clawhub-fixture-server.cjs", "utf8")).toContain(
      "X-ClawHub-Artifact-Sha256",
    );
    expect(script).toContain("docker_e2e_sample_stats_until_exit");
    expect(script).toContain("scripts/e2e/lib/docker-stats/assert-resource-ceiling.mjs");
    expect(sweepScript).toContain("assertions.mjs scan-logs");
  });

  it("keeps the generic plugin Docker lane as an external install contract canary", () => {
    const lane = getDockerLane("plugins");
    const sweepScript = readFileSync("scripts/e2e/lib/plugins/sweep.sh", "utf8");
    const clawhubScript = readFileSync("scripts/e2e/lib/plugins/clawhub.sh", "utf8");
    const assertionsScript = readFileSync("scripts/e2e/lib/plugins/assertions.mjs", "utf8");
    const fixtureServer = readFileSync("scripts/e2e/lib/clawhub-fixture-server.cjs", "utf8");
    const prereleasePlan = createPluginPrereleaseTestPlan();

    expect(lane).toEqual({
      command: "OPENCLAW_SKIP_DOCKER_BUILD=1 pnpm test:docker:plugins",
      e2eImageKind: "functional",
      live: false,
      name: "plugins",
      resources: ["npm", "service"],
      stateScenario: "empty",
      weight: 6,
    });
    expect(prereleasePlan.surfaces).toContain("external-install-boundary");
    expect(sweepScript).toContain("run_plugins_clawhub_scenario");
    expect(clawhubScript).toContain('plugins install "$CLAWHUB_PLUGIN_SPEC"');
    expect(assertionsScript).toContain("assertClawHubExternalInstallContract");
    expect(fixtureServer).toContain('"is-number": "7.0.0"');
    expect(fixtureServer).toContain('openclaw: ">=2026.4.11"');
    expect(fixtureServer).toContain(
      "const versionPath = `${packagePath}/versions/${fixture.version}`;",
    );
    expect(fixtureServer).toContain("[`${versionPath}/artifact`, artifactResolverDetail]");
  });

  it("forwards validated frozen-target omissions to the selected shard adapters", () => {
    const workflow = readPluginPrereleaseWorkflow();
    const preflight = workflow.jobs.preflight;
    const nodeStep = workflow.jobs["plugin-prerelease-node-shard"].steps.find(
      (step: WorkflowStep) => step.name === "Run release-only plugin Node shard",
    );
    const extensionStep = workflow.jobs["plugin-prerelease-extension-shard"].steps.find(
      (step: WorkflowStep) => step.name === "Run extension shard",
    );
    expect(preflight.outputs.node_test_exclude_patterns_json).toBe(
      "${{ steps.node_test_exclusions.outputs.patterns_json }}",
    );
    expect(nodeStep.env.NODE_TEST_EXCLUDE_PATTERNS_JSON).toBe(
      "${{ needs.preflight.outputs.node_test_exclude_patterns_json }}",
    );
    expect(extensionStep.env.FRV_TEST_EXCLUDE_PATHS_JSON).toBe(
      "${{ needs.preflight.outputs.extension_test_exclude_patterns_json }}",
    );
    expect(extensionStep.env.OPENCLAW_ENABLE_PRIVATE_QA_CLI).toBe("1");
    expect(extensionStep.run).not.toContain("extensions/codex/src/app-server/run-attempt.test.ts");
  });

  it("gates plugin Docker fanout on full release validation", () => {
    const workflow = readPluginPrereleaseWorkflow();
    const manifest = workflow.jobs.preflight.steps.find(
      (step: WorkflowStep) => step.name === "Build plugin prerelease manifest",
    );
    const dockerSuite = workflow.jobs["plugin-prerelease-docker-suite"];

    expect(workflow.on.workflow_dispatch.inputs.full_release_validation.default).toBe(false);
    expect(workflow.on.workflow_dispatch.inputs.test_runtime_policy).toMatchObject({
      default: "",
      type: "string",
    });
    expect(manifest.env.OPENCLAW_CI_TEST_RUNTIME_POLICY).toBe("${{ inputs.test_runtime_policy }}");
    expect(manifest.env.FULL_RELEASE_VALIDATION).toBe(
      "${{ inputs.full_release_validation && 'true' || 'false' }}",
    );
    expect(manifest.run).toContain(
      'const fullReleaseValidation = process.env.FULL_RELEASE_VALIDATION === "true";',
    );
    expect(manifest.run).toContain(
      "const runDocker = runCandidate && fullReleaseValidation && dockerLanes.length > 0;",
    );
    expect(dockerSuite.if).toBe(
      "${{ inputs.full_release_validation && needs.preflight.outputs.run_plugin_prerelease_docker == 'true' }}",
    );
    expect(dockerSuite.secrets).toBeUndefined();
  });

  it("rejects an invalid extension batch override before planning plugin work", () => {
    const { result, output } = runPluginManifest("independent", "workflow_dispatch", "bun");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("test_runtime_policy must be node, bun-all, or dual-all");
    expect(output).toBe("");
  });

  it.each(["", "node", "bun-all", "dual-all"])(
    "keeps the extension deadline proportional to the %s runtime policy",
    (runtimePolicy) => {
      const workflow = readPluginPrereleaseWorkflow();
      expect(
        evaluateWorkflowExpression(
          workflow.jobs["plugin-prerelease-extension-shard"]["timeout-minutes"],
          {
            eventName: "workflow_dispatch",
            repository: "openclaw/openclaw",
            runAttempt: 1,
            matrix: { test_runtime_policy: runtimePolicy },
          },
        ),
      ).toBe(runtimePolicy === "dual-all" ? 120 : 60);
    },
  );

  it.each([
    { name: "missing resolver", returnedRuntime: undefined },
    {
      name: "legacy Node resolver",
      returnedRuntime: { test_runtime_policy: "node", requires_bun: false },
    },
    {
      name: "qualified dual resolver",
      returnedRuntime: { test_runtime_policy: "dual", requires_bun: true },
    },
    {
      name: "missing Bun setup",
      returnedRuntime: { test_runtime_policy: "dual-all", requires_bun: false },
    },
  ])(
    "rejects an unsupported explicit override with a frozen target's $name",
    ({ returnedRuntime }) => {
      const targetRoot = tempDirs.make("openclaw-plugin-runtime-target-");
      const scriptsRoot = join(targetRoot, "scripts", "lib");
      mkdirSync(scriptsRoot, { recursive: true });
      symlinkSync(join(process.cwd(), "node_modules"), join(targetRoot, "node_modules"), "dir");
      writeFileSync(
        join(scriptsRoot, "plugin-prerelease-test-plan.mjs"),
        `export const assertPluginPrereleaseTestPlanComplete = () => ({ staticChecks: [], dockerLanes: [] });
${returnedRuntime ? `export const resolvePluginPrereleaseExtensionRuntime = () => (${JSON.stringify(returnedRuntime)});` : ""}`,
      );
      writeFileSync(
        join(scriptsRoot, "extension-test-plan.mjs"),
        `export const DEFAULT_EXTENSION_TEST_SHARD_COUNT = 1;
export const createExtensionTestShards = () => [{
  index: 0, checkName: "extensions-fixture", extensionIds: ["fixture"],
  planGroups: [{ config: "fixture.config.ts", roots: ["extensions/fixture"] }],
}];`,
      );

      const legacy = runPluginManifest("independent", "workflow_dispatch", "", targetRoot);
      expect(legacy.result.status, legacy.result.stderr).toBe(0);
      const legacyMatrix = legacy.output
        .split("\n")
        .find((line) => line.startsWith("plugin_prerelease_extension_matrix="));
      expect(
        JSON.parse(expectDefined(legacyMatrix, "legacy extension matrix").split("=")[1]!).include,
      ).toEqual([
        expect.objectContaining({ check_name: "extensions-fixture", task: "extensions-batch" }),
      ]);
      expect(legacyMatrix).not.toContain('"test_runtime":');
      const { result, output } = runPluginManifest(
        "independent",
        "workflow_dispatch",
        "dual-all",
        targetRoot,
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "Target ref does not support requested test_runtime_policy: dual-all",
      );
      expect(output).toBe("");
    },
  );

  it("requires a complete immutable candidate for the plugin candidate phase", () => {
    const selectedSha = "a".repeat(40);
    const independent = runPluginPhaseValidation({
      candidateArtifactJson: "",
      phase: "independent",
    });
    const missing = runPluginPhaseValidation({
      candidateArtifactJson: "",
      expectedSha: selectedSha,
      phase: "candidate",
    });
    const valid = runPluginPhaseValidation({
      candidateArtifactJson: pluginCandidateArtifactJson(selectedSha),
      expectedSha: selectedSha,
      phase: "candidate",
    });

    expect(independent.status, independent.stderr).toBe(0);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain(
      "phase=candidate requires the complete immutable package and Docker image artifact tuple.",
    );
    expect(valid.status, valid.stderr).toBe(0);
  });

  it("keeps hourly extension coverage with its complete release owner and required result", () => {
    const workflow = readPluginPrereleaseWorkflow();
    const context = {
      eventName: "schedule" as const,
      repository: "openclaw/openclaw",
      ref: "refs/heads/main",
      sha: "a".repeat(40),
      runAttempt: 1,
    };
    const evaluate = (value: string, overrides = {}) =>
      evaluateWorkflowExpression(value.startsWith("${{") ? value : `\${{ ${value} }}`, {
        ...context,
        ...overrides,
      });
    expect(workflow.on.schedule).toEqual([{ cron: "37 * * * *" }]);
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(evaluate(workflow.jobs.resolve_target.if)).toBe(true);
    expect(evaluate(workflow.jobs.resolve_target.if, { repository: "contributor/openclaw" })).toBe(
      false,
    );
    expect(evaluate(workflow.jobs.resolve_target.if, { ref: "refs/heads/topic" })).toBe(false);
    expect(
      evaluate(workflow.jobs["plugin-prerelease-suite"].if, {
        repository: "contributor/openclaw",
        preflightOutputs: {},
      }),
    ).toBe(false);
    const resolver = workflow.jobs.resolve_target.steps.find(
      (step: WorkflowStep) => step.id === "resolve",
    );
    expect(evaluate(resolver.env.TARGET_REF)).toBe(context.sha);
    expect(evaluate(resolver.env.EXPECTED_SHA)).toBe(context.sha);
    expect(evaluate(workflow.concurrency.group)).toBe("plugin-prerelease-hourly-main");
    expect(evaluate(workflow.concurrency.group, { sha: "b".repeat(40) })).toBe(
      "plugin-prerelease-hourly-main",
    );
    expect(evaluate(workflow.concurrency["cancel-in-progress"])).toBe(false);
    const validation = workflow.jobs.preflight.steps.find(
      (step: WorkflowStep) => step.name === "Validate phase inputs",
    );
    expect(evaluate(validation.env.PHASE)).toBe("independent");
    const exclusions = workflow.jobs.preflight.steps.find(
      (step: WorkflowStep) => step.id === "node_test_exclusions",
    );
    expect(evaluate(exclusions.env.NODE_TEST_EXCLUDE_PATTERNS_JSON)).toBe("[]");
    expect(evaluate(exclusions.env.EXTENSION_TEST_EXCLUDE_PATTERNS_JSON)).toBe("[]");
    const extensionJob = workflow.jobs["plugin-prerelease-extension-shard"];
    expect(extensionJob.strategy).toMatchObject({ "fail-fast": false });
    const parallelism = extensionJob.strategy["max-parallel"];
    const boat = { runnerBackend: "boat" } as const;
    expect(evaluate(parallelism, boat)).toBe(14);
    expect(evaluate(parallelism)).toBe(12);
    expect(evaluate(parallelism, { ...boat, runAttempt: 2 })).toBe(12);
    expect(evaluate(parallelism, { ...boat, repository: "contributor/openclaw" })).toBe(12);
    expect(evaluate(parallelism, { ...boat, eventName: "workflow_dispatch" })).toBe(12);
    expect(
      evaluate(parallelism, {
        ...boat,
        eventName: "workflow_dispatch",
        inputs: { full_release_validation: true },
      }),
    ).toBe(36);
    expect(
      extensionJob.steps.find((step: WorkflowStep) => step.name === "Run extension shard").env,
    ).toMatchObject({
      OPENCLAW_CI_TEST_RUNTIME: "${{ matrix.test_runtime }}",
      OPENCLAW_CI_TEST_RUNTIME_POLICY: "${{ matrix.test_runtime_policy || 'node' }}",
    });
    expect(
      extensionJob.steps.find(
        (step: WorkflowStep) => step.uses === "./.github/actions/setup-test-bun",
      ).if,
    ).toBe("matrix.requires_bun == true");

    const hourly = runPluginManifest("independent", "schedule", "", undefined, "boat", "");
    const boatHourly = runPluginManifest("independent", "schedule", "", undefined, "boat", "21");
    const release = runPluginManifest("independent");
    const forcedNode = runPluginManifest("independent", "workflow_dispatch", "node");
    expect(hourly.result.status, hourly.result.stderr).toBe(0);
    expect(boatHourly.result.status, boatHourly.result.stderr).toBe(0);
    expect(release.result.status, release.result.stderr).toBe(0);
    expect(forcedNode.result.status, forcedNode.result.stderr).toBe(0);
    const outputs = (output: string) =>
      Object.fromEntries(
        output
          .trim()
          .split("\n")
          .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
      );
    const selected = outputs(hourly.output);
    const manifestStep = workflow.jobs.preflight.steps.find(
      (step: WorkflowStep) => step.id === "manifest",
    );
    expect(manifestStep.env.OPENCLAW_CI_RUNNER_BACKEND).toBe(
      "${{ vars.OPENCLAW_CI_RUNNER_BACKEND }}",
    );
    const physicalRows = JSON.parse(
      expectDefined(selected.plugin_prerelease_extension_matrix, "hourly extension matrix"),
    ).include;
    const boatRows = JSON.parse(
      expectDefined(outputs(boatHourly.output).plugin_prerelease_extension_matrix, "Boat matrix"),
    ).include;
    const releasedFileRows = parseExtensionMatrix(
      outputs(release.output).plugin_prerelease_extension_matrix,
    ).filter((row) => ["telegram", "codex"].includes(row.extensions_csv));
    const hourlyFileRows = parseExtensionMatrix(selected.plugin_prerelease_extension_matrix).filter(
      (row) => ["telegram", "codex"].includes(row.extensions_csv),
    );
    for (const row of hourlyFileRows) {
      const selection = { config: row.vitest_config, includePatterns: row.includePatterns };
      expect(row.exclusion_configs).toEqual([selection]);
      expect(row.pretest_build_mode).toBe(
        resolveVitestPretestBuildMode([
          { configs: [selection.config], includePatterns: selection.includePatterns },
        ]),
      );
    }
    expect(hourlyFileRows.slice(0, 2).map((row) => row.includePatterns)).toEqual(
      releasedFileRows.slice(0, 2).map((row) => row.includePatterns),
    );
    expect(
      hourlyFileRows.filter((row) => row.pretest_build_mode === "runtime").length,
    ).toBeLessThan(releasedFileRows.filter((row) => row.pretest_build_mode === "runtime").length);
    expect(
      boatRows.filter((row: { runner_label: string }) => row.runner_label.startsWith("boat")),
    ).toHaveLength(2);
    expect(
      boatRows.map(({ runner_label: _label, ...row }: Record<string, unknown>) => row),
    ).toEqual(physicalRows.map(({ runner_label: _label, ...row }: Record<string, unknown>) => row));
    expect(
      physicalRows.every((row: { runner_label: string }) => row.runner_label === "ubuntu-24.04"),
    ).toBe(true);
    for (const allowance of ["invalid", "1"]) {
      const limited = runPluginManifest(
        "independent",
        "schedule",
        "",
        undefined,
        "boat",
        allowance,
      );
      expect(limited.result.status, limited.result.stderr).toBe(0);
      const rows = JSON.parse(
        expectDefined(
          outputs(limited.output).plugin_prerelease_extension_matrix,
          "limited Boat matrix",
        ),
      ).include;
      expect(
        rows.filter((row: { runner_label: string }) => row.runner_label.startsWith("boat")),
      ).toHaveLength(allowance === "1" ? 1 : 0);
      expect(
        rows.every(
          (row: { runner_label: string }) =>
            row.runner_label.startsWith("boat") || row.runner_label === "ubuntu-24.04",
        ),
      ).toBe(true);
      expect(rows.map(({ runner_label: _label, ...row }: Record<string, unknown>) => row)).toEqual(
        physicalRows.map(({ runner_label: _label, ...row }: Record<string, unknown>) => row),
      );
    }
    expect(
      boatRows
        .filter((row: { runner_label: string }) => row.runner_label.startsWith("boat"))
        .every((row: { task: string }) => row.task === "extension-file-shard"),
    ).toBe(true);
    const mixedBatches = boatRows.filter(
      (row: { task: string }) => row.task === "extensions-batch",
    );
    expect(mixedBatches.length).toBeGreaterThan(0);
    const batchWorkers = (extensionId: string) =>
      mixedBatches.find((row: { extensions_csv: string }) =>
        row.extensions_csv.split(",").includes(extensionId),
      )?.vitest_max_workers;
    expect(batchWorkers("memory-core")).toBe(4);
    expect(batchWorkers("memory-lancedb")).toBe(1);
    expect(
      mixedBatches.every((row: { runner_label: string }) => row.runner_label === "ubuntu-24.04"),
    ).toBe(true);
    for (const [index, row] of boatRows.entries()) {
      if (!row.runner_label.startsWith("boat")) {
        expect(row).toEqual(physicalRows[index]);
      }
    }
    const boatLabels = new Set(boatRows.map((row: Record<string, unknown>) => row.runner_label));
    for (const runner_label of boatLabels) {
      for (const releaseRunnerGroup of ["", "release-runners"]) {
        for (const eventName of ["schedule", "workflow_dispatch"] as const) {
          const labels = eventName === "schedule" ? runner_label : "ubuntu-24.04";
          expect(
            evaluateWorkflowRunner(workflow.jobs["plugin-prerelease-extension-shard"]["runs-on"], {
              ...context,
              eventName,
              releaseRunnerGroup,
              matrix: { runner_label },
            }),
          ).toEqual(releaseRunnerGroup ? { group: releaseRunnerGroup, labels } : labels);
        }
      }
    }
    const ownership = (matrix: string | undefined) => [
      ...new Map(
        parseExtensionMatrix(matrix).map(
          ({
            runner_label: _label,
            requires_bun: _bun,
            test_runtime_policy: _policy,
            test_runtime: _runtime,
            ...row
          }) => {
            row.check_name = row.check_name.replace(/ \((?:node|bun)\)$/u, "");
            return [row.check_name, row] as const;
          },
        ),
      ).values(),
    ];
    const otherCoverage = (rows: ReturnType<typeof ownership>) => {
      const fileJobs = rows.filter(
        (row) => row.task === "extension-file-shard" && row.extensions_csv !== "knowledge",
      );
      return {
        fileJobs: fileJobs.map(
          ({
            includePatterns,
            exclusion_configs: _exclusions,
            pretest_build_mode: _build,
            ...job
          }) => ({ ...job, fileCount: includePatterns.length }),
        ),
        fileSelectors: fileJobs
          .flatMap((row) =>
            row.includePatterns.map((file) => JSON.stringify([row.vitest_config, file])),
          )
          .toSorted(),
        batchSelectors: rows
          .flatMap((row) =>
            row.task === "extensions-batch"
              ? row.exclusion_configs.flatMap(({ config, includePatterns }) =>
                  includePatterns
                    .filter((pattern) => !pattern.startsWith("extensions/knowledge/"))
                    .map((pattern) => JSON.stringify([config, pattern])),
                )
              : [],
          )
          .toSorted(),
      };
    };
    const releaseOwnership = ownership(outputs(release.output).plugin_prerelease_extension_matrix);
    expect(otherCoverage(ownership(selected.plugin_prerelease_extension_matrix))).toEqual(
      otherCoverage(releaseOwnership),
    );
    for (const [run, policy] of [
      [release, "dual-all"],
      [forcedNode, "node"],
    ] as const) {
      const matrix = outputs(run.output).plugin_prerelease_extension_matrix;
      expect(ownership(matrix)).toEqual(releaseOwnership);
      const rows = parseExtensionMatrix(matrix);
      const usesRuntimePolicy = (row: (typeof rows)[number]) =>
        row.task === "extensions-batch" || row.extensions_csv === "knowledge";
      expect(
        rows.every((row) =>
          usesRuntimePolicy(row)
            ? row.test_runtime_policy === policy &&
              row.requires_bun === (row.test_runtime === "bun") &&
              row.check_name.endsWith(` (${row.test_runtime})`)
            : row.test_runtime_policy === "node" && !row.requires_bun,
        ),
      ).toBe(true);
      const runtimeRows = rows.filter(usesRuntimePolicy);
      expect(new Set(runtimeRows.map((row) => row.check_name)).size).toBe(runtimeRows.length);
      if (policy === "dual-all") {
        for (const row of runtimeRows.filter((entry) => entry.test_runtime === "node")) {
          expect(runtimeRows).toContainEqual({
            ...row,
            check_name: row.check_name.replace(/ \(node\)$/u, " (bun)"),
            test_runtime: "bun",
            requires_bun: true,
          });
        }
        expect(runtimeRows.filter((row) => row.test_runtime === "node")).toHaveLength(
          runtimeRows.length / 2,
        );
      }
    }
    const rows: {
      task: string;
      extensions_csv: string;
      includePatterns?: string[];
      exclusion_configs: { config: string; includePatterns: string[] }[];
      requires_bun?: boolean;
      test_runtime?: string;
      test_runtime_policy?: string;
    }[] = JSON.parse(
      expectDefined(selected.plugin_prerelease_extension_matrix, "hourly extension matrix"),
    ).include;
    expect(
      rows.every((row) =>
        row.task === "extensions-batch"
          ? row.requires_bun && row.test_runtime_policy === "bun-all"
          : !row.requires_bun && row.test_runtime_policy === "node",
      ),
    ).toBe(true);
    const extensionIds = new Set(rows.flatMap((row) => row.extensions_csv.split(",")));
    for (const id of ["device-pair", "active-memory", "talk-voice"]) {
      expect(extensionIds, id).toContain(id);
    }
    expect(listAvailableExtensionIds()).toContain("image-generation-core");
    expect(resolveExtensionTestPlan({ targetArg: "image-generation-core" })).toMatchObject({
      hasTests: false,
      testFileCount: 0,
    });
    expect(extensionIds).not.toContain("image-generation-core");
    const fileTargets = rows
      .filter((row) => row.task === "extension-file-shard")
      .flatMap((row) => row.includePatterns ?? []);
    expect(new Set(fileTargets).size).toBe(fileTargets.length);
    const sourceOnlyFile = "extensions/diffs/src/store.cleanup.test.ts";
    expect(fileTargets).not.toContain(sourceOnlyFile);
    for (const file of [sourceOnlyFile, "extensions/plugin-entry.cli-laziness.test.ts"]) {
      const config = resolveExtensionTestConfig(file);
      expect(
        rows.filter((row) =>
          row.exclusion_configs.some(
            (group) =>
              group.config === config &&
              group.includePatterns.some((pattern) => matchesGlob(file, pattern)),
          ),
        ),
        file,
      ).toHaveLength(1);
    }
    expect(
      rows.filter((row) =>
        row.includePatterns?.includes("extensions/plugin-entry.cli-laziness.test.ts"),
      ),
    ).toEqual([
      expect.objectContaining({
        task: "extension-file-shard",
        vitest_config: "test/vitest/vitest.extensions.config.ts",
      }),
    ]);
    expect(selected.run_plugin_prerelease_extensions).toBe("true");
    expect(selected.run_plugin_prerelease_suite).toBe("true");
    for (const family of ["static", "node", "inspector", "docker"]) {
      expect(selected[`run_plugin_prerelease_${family}`]).toBe("false");
    }
    for (const result of ["success", "failure", "cancelled", "skipped"]) {
      const summary = runPluginSummary({
        docker: "skipped",
        extensions: result,
        node: "skipped",
        static: "skipped",
        runDocker: false,
        runExtensions: true,
        runNode: false,
        runNpmSecurity: false,
        runStatic: false,
      });
      expect(summary.status).toBe(result === "success" ? 0 : 1);
    }
  });

  it("keeps exact release tuples independent without cancelling adopted children", () => {
    const releaseChecksWorkflow = parse(
      readFileSync(".github/workflows/openclaw-release-checks.yml", "utf8"),
    );
    const fullReleaseWorkflow = readFullReleaseValidationWorkflow();

    expect(releaseChecksWorkflow.concurrency).toEqual({
      group:
        "openclaw-release-checks-${{ inputs.expected_sha || inputs.ref }}-${{ github.sha }}-${{ inputs.rerun_group }}-${{ inputs.phase }}-${{ inputs.release_profile == 'minimum' && 'beta' || inputs.release_profile }}-${{ inputs.run_release_soak || inputs.release_profile == 'stable' || inputs.release_profile == 'full' }}",
      "cancel-in-progress": false,
    });
    expect(readPluginPrereleaseWorkflow().concurrency).toEqual({
      group:
        "${{ github.event_name == 'schedule' && 'plugin-prerelease-hourly-main' || format('plugin-prerelease-{0}-{1}-{2}', inputs.target_ref, github.sha, inputs.phase) }}",
      "cancel-in-progress": "${{ github.event_name != 'schedule' && inputs.target_ref == 'main' }}",
    });
    expect(fullReleaseWorkflow.concurrency).toEqual({
      group:
        "full-release-validation-${{ inputs.expected_sha || inputs.ref }}-${{ github.sha }}-${{ inputs.rerun_group }}-${{ inputs.release_profile == 'minimum' && 'beta' || inputs.release_profile }}-${{ inputs.run_release_soak || inputs.release_profile == 'stable' || inputs.release_profile == 'full' }}",
      "cancel-in-progress": false,
    });
    for (const workflow of [fullReleaseWorkflow, releaseChecksWorkflow]) {
      const coverageKey = (profile: string, soak: boolean) =>
        workflow.concurrency.group.replace(
          /\$\{\{\s*([\s\S]*?)\s*\}\}/gu,
          (_: string, expression: string) =>
            String(
              runInNewContext(expression, {
                github: { sha: "a".repeat(40) },
                inputs: {
                  expected_sha: "b".repeat(40),
                  rerun_group: "all",
                  phase: "candidate",
                  release_profile: profile,
                  run_release_soak: soak,
                },
              }),
            ),
        );
      expect(
        new Set([
          coverageKey("beta", false),
          coverageKey("beta", true),
          coverageKey("stable", false),
          coverageKey("full", false),
        ]).size,
      ).toBe(4);
      expect(coverageKey("minimum", false)).toBe(coverageKey("beta", false));
      for (const profile of ["stable", "full"]) {
        expect(coverageKey(profile, false)).toBe(coverageKey(profile, true));
      }
    }
    expect(fullReleaseWorkflow.on.workflow_dispatch.inputs.expected_sha).toEqual({
      description: "Optional full Validation SHA that ref must resolve to",
      required: false,
      default: "",
      type: "string",
    });
    const resolveTargetStep = fullReleaseWorkflow.jobs.resolve_target.steps.find(
      (step: WorkflowStep) => step.name === "Resolve target SHA",
    );
    const targetSummaryStep = fullReleaseWorkflow.jobs.resolve_target.steps.find(
      (step: WorkflowStep) => step.name === "Summarize target",
    );
    expect(resolveTargetStep.env?.EXPECTED_SHA).toBe("${{ inputs.expected_sha }}");
    expect(resolveTargetStep.run).toContain('--expected-sha "$EXPECTED_SHA"');
    expect(targetSummaryStep.run).toContain("- Validation SHA:");
    expect(targetSummaryStep.run).not.toContain("- Code SHA:");
    expect(evaluateWorkflowRunner(releaseChecksWorkflow.jobs.resolve_target["runs-on"])).toBe(
      "ubuntu-24.04",
    );
    expect(
      evaluateWorkflowRunner(releaseChecksWorkflow.jobs.prepare_release_package["runs-on"]),
    ).toBe("ubuntu-24.04");
    expect(evaluateWorkflowRunner(releaseChecksWorkflow.jobs.summary["runs-on"])).toBe(
      "ubuntu-24.04",
    );
    for (const jobName of [
      "normal_ci",
      "plugin_prerelease_independent",
      "plugin_prerelease_candidate",
      "npm_telegram",
      "summary",
    ]) {
      expect(evaluateWorkflowRunner(fullReleaseWorkflow.jobs[jobName]["runs-on"])).toBe(
        "ubuntu-24.04",
      );
    }
    expect(fullReleaseWorkflow.jobs.normal_ci["timeout-minutes"]).toBe(15);
    expect(fullReleaseWorkflow.jobs.normal_ci.needs).toEqual([
      "resolve_target",
      "plugin_compatibility_readiness",
      "evidence_reuse",
      "npm_preflight_first",
    ]);
    expect(fullReleaseWorkflow.jobs.normal_ci.if).toContain(
      "needs.resolve_target.result == 'success'",
    );
    expect(fullReleaseWorkflow.jobs.normal_ci.if).toContain(
      "needs.evidence_reuse.outputs.reuse != 'true'",
    );
    for (const jobName of [
      "plugin_prerelease_independent",
      "plugin_prerelease_candidate",
      "release_checks_independent",
      "release_checks_candidate",
      "npm_telegram",
      "performance",
    ]) {
      expect(fullReleaseWorkflow.jobs[jobName]["timeout-minutes"], jobName).toBe(15);
    }
    const fullReleaseSource = readFileSync(".github/workflows/full-release-validation.yml", "utf8");
    expect(fullReleaseWorkflow.on.workflow_dispatch.inputs.fail_fast).toEqual({
      description:
        "Cancel only an exact active child after its first blocking job; false drains all children and permits same-parent recovery",
      required: false,
      default: false,
      type: "boolean",
    });
    for (const [jobName, kind] of [
      ["normal_ci", "ci"],
      ["plugin_prerelease_independent", "plugin-prerelease"],
      ["plugin_prerelease_candidate", "plugin-prerelease"],
      ["release_checks_independent", "release-checks"],
      ["release_checks_candidate", "release-checks"],
      ["npm_telegram", "npm-telegram"],
    ] as const) {
      const dispatch = expectDefined(
        fullReleaseWorkflow.jobs[jobName].steps.find(
          (step: WorkflowStep) => step.id === "dispatch",
        ) as WorkflowStep | undefined,
        `${jobName} dispatch step`,
      );
      expect(dispatch.env?.CHILD_WORKFLOW_KIND).toBe(kind);
      if (jobName.startsWith("release_checks_")) {
        expect(dispatch.env?.FAIL_FAST).toBe("${{ inputs.fail_fast }}");
        expect(dispatch.run).toContain('-f fail_fast="$FAIL_FAST"');
      } else {
        expect(dispatch.env).not.toHaveProperty("FAIL_FAST");
      }
    }
    expect(
      fullReleaseWorkflow.jobs.performance.steps.find(
        (step: WorkflowStep) => step.id === "dispatch",
      )?.env,
    ).not.toHaveProperty("FAIL_FAST");
    expect(fullReleaseSource).toContain('-f fail_fast="$FAIL_FAST"');
    expect(fullReleaseSource).not.toContain(
      "has failed child jobs before the workflow completed; cancelling the remaining run.",
    );
    expect(fullReleaseSource).not.toContain("exit_on_parent_signal");
    expect(fullReleaseSource).not.toContain("disable_child_cleanup");
    expect(fullReleaseSource).not.toContain("cancel_child");
    expect(fullReleaseSource).toContain(
      'if [[ "$child_head_sha" != "$PARENT_WORKFLOW_SHA" ]]; then',
    );
    expect(releaseChecksWorkflow.on.workflow_dispatch.inputs.fail_fast).toEqual({
      description: "Stop the Matrix QA lane after its first failed check or scenario",
      required: false,
      default: false,
      type: "boolean",
    });
    expect(releaseChecksWorkflow.jobs.qa_live_release_checks.with.fail_fast).toBe(
      "${{ fromJSON(needs.resolve_target.outputs.fail_fast) }}",
    );
    const qaLiveSource = readFileSync(".github/workflows/qa-live-transports-convex.yml", "utf8");
    expect(qaLiveSource).toContain('if [[ "$FAIL_FAST" == "true" ]]');
  });

  it("allows Unreleased notes only for current-tree release checks", () => {
    const workflow = parse(readFileSync(".github/workflows/openclaw-release-checks.yml", "utf8"));
    const fullReleaseWorkflow = readFullReleaseValidationWorkflow();
    const resolveTarget = workflow.jobs.resolve_target;
    const captureInputs = resolveTarget.steps.find(
      (step: WorkflowStep) => step.name === "Capture selected inputs",
    );
    const currentTreeAllowance =
      "${{ needs.resolve_target.outputs.allow_unreleased_changelog == 'true' }}";

    expect(workflow.on.workflow_dispatch.inputs.allow_unreleased_changelog).toEqual({
      default: false,
      description: "Allow explicitly opted-in current-tree packaging to use Unreleased notes",
      required: false,
      type: "boolean",
    });
    expect(resolveTarget.outputs.allow_unreleased_changelog).toBe(
      "${{ steps.inputs.outputs.allow_unreleased_changelog }}",
    );
    expect(captureInputs?.run).toContain('RELEASE_REF_INPUT" == "main"');
    expect(captureInputs?.run).toContain('RELEASE_REF_INPUT" == "refs/heads/main"');
    expect(captureInputs?.run).toContain("release/[0-9]{4}");
    expect(captureInputs?.run).toContain("extended-stable/[0-9]{4}");
    expect(captureInputs?.run).toContain("refs/tags/");
    expect(captureInputs?.run).toContain("RELEASE_ALLOW_UNRELEASED_CHANGELOG_INPUT");
    expect(captureInputs?.run).toContain("allow_unreleased_changelog=false");
    const explicitOptIn = captureInputs?.run.indexOf('"$allow_unreleased_changelog" == "true"');
    const releaseRefGuard = captureInputs?.run.indexOf(
      '"$RELEASE_REF_INPUT" =~ ^(refs/heads/)?(release/',
    );
    expect(explicitOptIn).toBeGreaterThanOrEqual(0);
    expect(releaseRefGuard).toBeGreaterThan(explicitOptIn ?? -1);
    expect(workflow.jobs.install_smoke_release_checks.with.allow_unreleased_changelog).toBe(
      currentTreeAllowance,
    );
    expect(workflow.jobs.live_repo_e2e_release_checks.with.allow_unreleased_changelog).toBe(
      currentTreeAllowance,
    );
    expect(workflow.jobs.docker_e2e_release_checks.with.allow_unreleased_changelog).toBe(
      currentTreeAllowance,
    );
    const fullReleaseAllowance =
      "${{ inputs.allow_unreleased_changelog || (inputs.target_context_ref == '' && (inputs.ref == 'main' || inputs.ref == 'refs/heads/main')) }}";
    const summarizeTarget = fullReleaseWorkflow.jobs.resolve_target.steps.find(
      (step: WorkflowStep) => step.name === "Summarize target",
    );
    const releaseChecksDispatch = fullReleaseWorkflow.jobs.release_checks_candidate.steps.find(
      (step: WorkflowStep) => step.name === "Dispatch release checks candidate phase",
    );
    expect(summarizeTarget?.env?.ALLOW_UNRELEASED_CHANGELOG).toBe(fullReleaseAllowance);
    expect(releaseChecksDispatch?.env?.ALLOW_UNRELEASED_CHANGELOG).toBe(fullReleaseAllowance);
  });

  it("keeps runtime tool coverage blocking in release checks", () => {
    const releaseChecksSource = readFileSync(
      ".github/workflows/openclaw-release-checks.yml",
      "utf8",
    );
    const releaseChecksWorkflow = parse(releaseChecksSource);
    const runtimeToolCoverage = releaseChecksWorkflow.jobs.runtime_tool_coverage_release_checks;

    expect(runtimeToolCoverage["continue-on-error"]).toBeUndefined();
    expect(runtimeToolCoverage.needs).toEqual([
      "resolve_target",
      "qa_lab_runtime_parity_release_checks",
    ]);
    expect(runtimeToolCoverage.steps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "Enforce core runtime tool coverage",
          run: expect.stringContaining("pnpm openclaw qa coverage"),
        }),
      ]),
    );
    expect(runtimeToolCoverage.steps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "Enforce core runtime tool coverage",
          run: expect.stringContaining(
            "--summary .artifacts/qa-e2e/runtime-pair-core/qa-suite-summary.json",
          ),
        }),
      ]),
    );
    expect(releaseChecksWorkflow.jobs.summary.needs).toContain(
      "runtime_tool_coverage_release_checks",
    );
    const verifyStep = releaseChecksWorkflow.jobs.summary.steps.find(
      (step: { name?: string }) => step.name === "Verify release check results",
    );
    expect(verifyStep.env.RUNTIME_TOOL_COVERAGE_RELEASE_CHECKS_RESULT).toBe(
      "${{ needs.runtime_tool_coverage_release_checks.result }}",
    );
    expect(verifyStep.run).toContain(
      '"runtime_tool_coverage_release_checks=${RUNTIME_TOOL_COVERAGE_RELEASE_CHECKS_RESULT}"',
    );
  });

  it("keeps the live-ish availability check redacted", () => {
    const output = execFileSync(
      process.execPath,
      ["--import", "tsx", "scripts/plugin-prerelease-liveish-matrix.mts"],
      {
        encoding: "utf8",
        env: {
          DISCORD_TOKEN: "discord-token-should-not-print",
          OPENAI_API_KEY: "openai-token-should-not-print",
        },
      },
    );

    expect(output).toContain("provider-openai: present (OPENAI_API_KEY, OPENAI_BASE_URL)");
    expect(output).toContain("channel-discord: present (DISCORD_TOKEN, OPENCLAW_DISCORD_TOKEN)");
    expect(output).not.toContain("openai-token-should-not-print");
    expect(output).not.toContain("discord-token-should-not-print");
  });
});
