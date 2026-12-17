import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { shouldRunPublishedDriverUpdate } from "../../scripts/lib/ci-published-driver-update-plan.mts";
import { mainLanes } from "../../scripts/lib/docker-e2e-scenarios.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { runCiManifestFixture } from "./ci-workflow-manifest.test-support.js";
import {
  evaluateWorkflowExpression,
  readWorkflow,
  readWorkflowOutputs,
  runWorkflowShellScript,
  type WorkflowStep,
  requiredWorkflowStep,
  writeExecutable,
} from "./ci-workflow.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const updateWorkflow = readWorkflow(".github/workflows/ci-published-driver-update.yml");
const updateJob = updateWorkflow.jobs.update;
const updateStep = (name: string) => requiredWorkflowStep(updateJob.steps, name);
const actionStep = (action: string) =>
  updateJob.steps.find((step: WorkflowStep) =>
    action.endsWith("@") ? step.uses?.startsWith(action) : step.uses === action,
  );
const baseContext = {
  eventName: "workflow_dispatch",
  repository: "openclaw/openclaw",
  runAttempt: 1,
} as const;
const candidatePackage = "synthetic candidate package\n";
const cellScript = 'bash "$CELL_SCRIPT" "$CANDIDATE" "$ARTIFACTS"';
function fixture(
  label: string,
  inherited: NodeJS.ProcessEnv = { SystemRoot: process.env.SystemRoot, BASH_ENV: "", ENV: "" },
) {
  const root = tempDirs.make(`openclaw-published-driver-${label}-`);
  const file = (name: string, content?: string) => {
    const target = path.join(root, name);
    if (content !== undefined) {
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    return target;
  };
  mkdirSync(file("bin"));
  return {
    file,
    read: (name: string) => readFileSync(file(name), "utf8"),
    executable: (name: string, lines: string[]) => writeExecutable(file(`bin/${name}`), lines),
    run: (script: string, env: NodeJS.ProcessEnv) =>
      runWorkflowShellScript(script, {
        cwd: root,
        env: {
          ...inherited,
          PATH: `${file("bin")}${path.delimiter}${process.env.PATH ?? ""}`,
          ...env,
        },
      }),
  };
}

it.each([
  { paths: ["src\\infra\\update-runner.ts"], expected: true },
  { paths: ["src/state/openclaw-state-lease.ts"], expected: false },
  { paths: null, expected: true },
  { paths: [""], expected: true },
])("retains dispatch owner selection for $paths: $expected", ({ paths, expected }) => {
  expect(shouldRunPublishedDriverUpdate(paths, "workflow_dispatch")).toBe(expected);
  expect(shouldRunPublishedDriverUpdate(paths, "pull_request")).toBe(false);
});

it.each<
  [NonNullable<Parameters<typeof runCiManifestFixture>[0]["eventName"]>, string, boolean, boolean?]
>([
  ["pull_request", "src/infra/update-managed-service-handoff.ts", false],
  ["pull_request", "scripts/install.sh", true],
  ["pull_request", "scripts/install-policy.sh", true],
  ["pull_request", ".github/workflows/ci.yml", true],
  ["pull_request", "src/daemon/systemd.ts", true],
  ["push", "src/agents/context-window-guard.ts", true],
  ["workflow_dispatch", "src/plugins/plugin-native-assignments.ts", true],
  ["schedule", "src/state/openclaw-state-db-open.ts", true],
  ["pull_request", "scripts/update-gateway.sh", false],
  ["workflow_dispatch", "src/infra/update-runner.ts", false, true],
] as const)(
  "connects %s %s to the required job",
  (eventName, file, selected, historical = false) => {
    const result = runCiManifestFixture({
      bundledPlanner: true,
      historicalCompatibility: historical,
      publishedDriverUpdateCapability: !historical,
      eventName,
      changedPaths: [file],
      runNode: file !== "scripts/update-gateway.sh",
      scopeEnv:
        eventName === "schedule"
          ? {
              OPENCLAW_CI_VALIDATION_TIER: "main",
              OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40),
            }
          : {},
    });
    expect(result.status, result.output).toBe(0);
    expect(result.outputs.run_published_driver_update).toBe(String(selected));
    if (selected) {
      expect(result.outputs.run_build_artifacts).toBe("true");
    }
  },
);

it("keeps candidate execution read-only with permissions granted by its caller", () => {
  const checkout = actionStep("actions/checkout@");
  const revision = "a".repeat(40);
  expect(
    evaluateWorkflowExpression(checkout.with.ref, {
      ...baseContext,
      sha: revision,
      targetRef: "b".repeat(40),
    }),
  ).toBe(revision);
  expect(updateWorkflow.permissions).toEqual({ contents: "read", actions: "read" });
  expect(
    readWorkflow(".github/workflows/ci.yml").jobs["published-driver-update"].permissions,
  ).toEqual(updateWorkflow.permissions);
  expect(checkout.with["persist-credentials"]).toBe(false);
  const download = actionStep("actions/download-artifact@");
  expect(download.with["artifact-ids"]).toBe("${{ inputs.candidate_artifact_id }}");
  expect(download.with["github-token"]).toBe("${{ github.token }}");
});

it("admits the refresh diagnostic only on a direct, explicitly pinned replay", () => {
  const caller = readWorkflow(".github/workflows/openclaw-cross-os-release-checks-reusable.yml");
  const guard = requiredWorkflowStep(
    caller.jobs.prepare.steps,
    "Reject non-direct or unpinned Linux refresh diagnostics",
  );
  const sha = "a".repeat(40);
  const direct =
    "openclaw/openclaw/.github/workflows/openclaw-cross-os-release-checks-reusable.yml@refs/heads/diagnostics/1134-linux-refresh";
  const env = {
    DIAGNOSTIC_REQUEST: "true",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_WORKFLOW_REF: direct,
    GITHUB_WORKFLOW_SHA: sha,
    GITHUB_SHA: sha,
    HARNESS_SHA: sha,
    SOURCE_SHA: "0447df3addfef25d3ba8b684bfc9b0e09d057d39",
    SUITES: "ubuntu/packaged-upgrade",
    MODE: "upgrade",
  };
  const f = fixture("refresh");
  expect(f.run(guard.run, env).status).toBe(0);
  const stopped = {
    ...env,
    SOURCE_SHA: "385dfc075d3b4bd3b0cce7df8806a7e1c6623c0b",
    PACKAGE_ID: "17155708760",
    PACKAGE_SHA: "b494028338206606ceb129e19dfce60d7a2edc11f3f52b186886afdbbc091b69",
    REGISTRY_JSON: JSON.stringify({
      prepublishPluginRegistryArtifactId: "17155803594",
      prepublishPluginRegistryManifestSha256:
        "3df3be64d22c3c2c798fad3f1fb66fee00707dc2954c4b6f0d92b8c861f1ea60",
    }),
  };
  expect(f.run(guard.run, stopped).status).toBe(0);
  for (const invalid of [
    { PACKAGE_ID: "1" },
    { PACKAGE_SHA: "0".repeat(64) },
    { REGISTRY_JSON: "" },
    { REGISTRY_JSON: stopped.REGISTRY_JSON.replace("17155803594", "1") },
    { REGISTRY_JSON: stopped.REGISTRY_JSON.replace("3df3", "0000") },
    { MODE: "both", SUITES: "ubuntu/packaged-upgrade,windows/installer-fresh" },
  ]) {
    expect(f.run(guard.run, { ...stopped, ...invalid }).status).not.toBe(0);
  }
  for (const invalid of [
    { HARNESS_SHA: "" },
    { GITHUB_WORKFLOW_REF: direct.replace("diagnostics/1134-linux-refresh", "release-ci/sealed") },
    {
      GITHUB_WORKFLOW_REF: direct.replace(
        "openclaw-cross-os-release-checks-reusable",
        "full-release-validation",
      ),
    },
    { SOURCE_SHA: sha },
    { DIAGNOSTIC_REQUEST: "false" },
  ]) {
    expect(f.run(guard.run, { ...env, ...invalid }).status).not.toBe(0);
  }
});

it("passes the candidate companion registry through the native installer job", () => {
  const registry = {
    prepublishPluginRegistryArtifactId: "987654",
    prepublishPluginRegistryArtifactRunId: "123456",
    prepublishPluginRegistryManifestSha256: "a".repeat(64),
  };
  const registryJson = JSON.stringify(registry);
  const caller = readWorkflow(".github/workflows/openclaw-cross-os-release-checks-reusable.yml")
    .jobs.linux_shell_installer;
  const forwarded = evaluateWorkflowExpression(caller.with.prepublish_plugin_registry_json, {
    ...baseContext,
    additionalNeeds: { prepare: { outputs: { prepublish_plugin_registry_json: registryJson } } },
  });
  expect(forwarded).toBe(registryJson);
  const context = { ...baseContext, inputs: { prepublish_plugin_registry_json: forwarded } };
  const steps = updateWorkflow.jobs["shell-installer"].steps;
  const download = requiredWorkflowStep(steps, "Download matching prerelease companion registry");
  expect(evaluateWorkflowExpression(download.with["artifact-ids"], context)).toBe("987654");
  expect(evaluateWorkflowExpression(download.with["run-id"], context)).toBe("123456");
  const run = requiredWorkflowStep(steps, "Upgrade running and stopped systemd snapshots");
  expect(evaluateWorkflowExpression(run.env.REGISTRY_IDENTITY_JSON, context)).toBe(registryJson);
});

it.each(["", "123456"])("downloads the selected candidate run %j", (candidateRunId) => {
  const download = actionStep("actions/download-artifact@");
  expect(
    evaluateWorkflowExpression(download.with["run-id"], {
      ...baseContext,
      runId: 654321,
      inputs: { candidate_run_id: candidateRunId },
    }),
  ).toBe(candidateRunId || 654321);
});

it.each<[number, number, boolean, boolean, boolean?]>([
  [124, 1, true, false],
  [42, 42, false, false],
  [0, 0, false, false],
  [0, 1, false, true],
  [0, 1, false, false, true],
] as const)(
  "reports command exit %s (expected=%s timeout=%s expired=%s checksum=%s) without cancelling the workflow",
  (commandExit, expectedExit, timedOut, expired, checksumMismatch = false) => {
    const f = fixture("budget", process.env);
    const actualSha256 = createHash("sha256").update(candidatePackage).digest("hex");
    const expectedSha256 = checksumMismatch ? "0".repeat(64) : actualSha256;
    f.file(".artifacts/published-driver-package/openclaw-candidate.tgz", candidatePackage);
    f.file("summary.md", "");
    f.executable("date", ["#!/bin/sh", "echo 1000"]);
    f.executable("timeout", [
      "#!/bin/sh",
      "printf '%s\\n' update > .artifacts/published-driver-update/phase.txt",
      `exit ${commandExit}`,
    ]);
    const step = updateStep("Update published driver to candidate");
    const result = f.run(step.run, {
      CELL_DEADLINE_EPOCH_SECONDS: expired ? "999" : "1525",
      CANDIDATE_SHA256: expectedSha256,
      DRIVER_VERSION: "2026.9.7",
      GITHUB_STEP_SUMMARY: f.file("summary.md"),
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(expectedExit);
    if (checksumMismatch) {
      expect(result.stdout).toContain("::error title=Candidate checksum mismatch::");
      expect(existsSync(f.file(".artifacts/published-driver-update/phase.txt"))).toBe(false);
    } else if (expired) {
      expect(f.read("summary.md")).toContain("candidate preparation exhausted the cell budget");
    } else if (timedOut) {
      expect(result.stdout).toContain("::error title=Published-driver cell stopped::");
      expect(f.read("summary.md")).toContain(
        `timed out or was killed during update (exit ${commandExit})`,
      );
    } else {
      expect(f.read("summary.md")).toBe("");
    }
  },
);

it.each([
  ["pull_request", false, { ref: "refs/pull/42/merge" }],
  ["pull_request_target", false, {}],
  ["schedule", true, {}],
  ["push", true, {}],
  ["workflow_dispatch", true, {}],
  ["workflow_dispatch", false, { ref: "refs/heads/release" }],
  ["schedule", false, { hit: "true" }],
  ["push", false, { repository: "contributor/openclaw" }],
] as const)("cache authorization: %s / allowed=%s / %j", (eventName, allowed, overrides) => {
  const prepare = updateStep("Prepare main published driver seed");
  const save = actionStep("actions/cache/save@");
  const restore = actionStep("actions/cache/restore@");
  const driver = updateJob.steps.find((step: WorkflowStep) => step.id === "driver");
  const context = {
    ...baseContext,
    eventName,
    ref: "refs/heads/main",
    hit: "false",
    ...overrides,
  };
  const cacheMode = String(evaluateWorkflowExpression(driver.env.DRIVER_CACHE_MODE, context));
  const f = fixture("cache-mode");
  f.file("package.json", JSON.stringify({ version: "2026.9.7" }));
  f.file(
    "scripts/lib/release-version.mjs",
    readFileSync("scripts/lib/release-version.mjs", "utf8"),
  );
  f.executable("npm", ["#!/bin/sh", `echo '"2026.9.7"'`]);
  const resolved = f.run(driver.run, {
    DRIVER_CACHE_MODE: cacheMode,
    GITHUB_OUTPUT: f.file("outputs"),
  });
  expect(resolved.status, `${resolved.stdout}${resolved.stderr}`).toBe(0);
  const driverOutputs = readWorkflowOutputs(f.file("outputs"));
  expect(driverOutputs).toMatchObject({ version: "2026.9.7", "cache-mode": cacheMode });
  for (const step of [prepare, save]) {
    expect(
      evaluateWorkflowExpression(`\${{ ${step.if} }}`, {
        ...context,
        steps: {
          driver: { outputs: driverOutputs },
          driver_cache: { outputs: { "cache-hit": context.hit } },
        },
      }),
    ).toBe(allowed);
  }
  expect(save.with.key).toBe(restore.with.key);
  expect(save.with.key).toContain("steps.driver.outputs.version");
  expect(restore.with["restore-keys"]).toBeUndefined();
});

it.each([0, 42])(
  "preserves the cell envelope and cleans its private volume after exit %s",
  (commandExit) => {
    const { CELL_DEADLINE_EPOCH_SECONDS: _inherited, ...env } = process.env;
    const f = fixture("envelope", env);
    f.file("github.env", "");
    f.file("candidate.tgz", candidatePackage);
    f.executable("docker", [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      "const args = process.argv.slice(2);",
      `fs.appendFileSync(${JSON.stringify(f.file("docker.log"))}, JSON.stringify(args) + "\\n");`,
      'if (args[0] === "volume" && args[1] === "create") console.log("fixture-runtime-volume");',
      'if (args[0] === "run") {',
      `  fs.writeFileSync(${JSON.stringify(f.file("deadline.txt"))}, process.env.CELL_DEADLINE_EPOCH_SECONDS);`,
      '  fs.writeFileSync(args[args.indexOf("--cidfile") + 1], "fixture-container");',
      `  process.exitCode = ${commandExit};`,
      "}",
    ]);
    const budgetStep = updateStep("Start cell budget");

    const ciStarted = Math.floor(Date.now() / 1000);
    const ci = f.run(budgetStep.run, { GITHUB_ENV: f.file("github.env") });
    expect(ci.status, `${ci.stdout}${ci.stderr}`).toBe(0);
    const ciDeadline = /^CELL_DEADLINE_EPOCH_SECONDS=(\d+)$/m.exec(f.read("github.env"));
    const ciBudget = Number(ciDeadline?.[1]) - ciStarted;

    const directStarted = Math.floor(Date.now() / 1000);
    const direct = f.run(cellScript, {
      CELL_SCRIPT: path.resolve("scripts/e2e/published-driver-update-docker.sh"),
      CANDIDATE: f.file("candidate.tgz"),
      ARTIFACTS: f.file("artifacts"),
      OPENCLAW_SKIP_DOCKER_BUILD: "1",
    });
    expect(direct.status, `${direct.stdout}${direct.stderr}`).toBe(commandExit);
    const calls: string[][] = f
      .read("docker.log")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(calls.filter(([command]) => command === "volume")).toEqual([
      ["volume", "create"],
      ["volume", "rm", "fixture-runtime-volume"],
    ]);
    const run = calls.find(([command]) => command === "run")!;
    expect(run[run.indexOf("--mount") + 1]).toBe(
      "type=volume,source=fixture-runtime-volume,target=/tmp",
    );
    expect(calls.some(([command]) => command === "build" || command === "pull")).toBe(false);
    const directBudget = Number(f.read("deadline.txt")) - directStarted;

    expect(Math.abs(directBudget - ciBudget)).toBeLessThanOrEqual(2);
    const releaseLane = mainLanes.find((lane) => lane.name === "published-driver-update");
    expect(releaseLane?.timeoutMs).toBeGreaterThan(ciBudget * 1000);
  },
);

it.each([
  ["extended-stable/2026.10.33", "2026.10.33", "2026.9.37", "false"],
  ["release-prep/2026.10.33-final-notes", "2026.10.33", "2026.9.37", "false"],
  ["", "2026.10.33", "2026.9.37", "false"],
  ["main", "2026.11.4", "2026.11.5", "false"],
  ["main", "2026.11.5", "2026.11.5", "true"],
])(
  "resolves published upgrade coverage for context %j and candidate %s",
  (targetContextRef, candidateVersion, driverVersion, postgres) => {
    const driver = readWorkflow(
      ".github/workflows/ci-published-driver-update.yml",
    ).jobs.update.steps.find((step: WorkflowStep) => step.id === "driver");
    const root = tempDirs.make("openclaw-frozen-published-driver-");
    const bin = path.join(root, "bin");
    const lib = path.join(root, "scripts/lib");
    const output = path.join(root, "outputs");
    mkdirSync(bin);
    mkdirSync(lib, { recursive: true });
    for (const name of [
      "release-version.mjs",
      "release-upgrade-baseline.mjs",
      "canonical-json.mjs",
    ]) {
      copyFileSync(`scripts/lib/${name}`, path.join(lib, name));
    }
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: candidateVersion }));
    writeExecutable(path.join(bin, "npm"), ["#!/bin/sh", `echo '"2026.11.5"'`]);
    const result = runWorkflowShellScript(driver.run, {
      cwd: root,
      env: {
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
        SystemRoot: process.env.SystemRoot,
        BASH_ENV: "",
        ENV: "",
        TARGET_CONTEXT_REF: targetContextRef,
        QUALIFICATION_BASELINES_JSON: JSON.stringify({
          upgradeBaseline: "openclaw@2026.9.37",
          upgradeSurvivorBaselines: ["openclaw@2026.10.10", "openclaw@2026.9.37"],
        }),
        DRIVER_CACHE_MODE: "restore",
        GITHUB_OUTPUT: output,
      },
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(readWorkflowOutputs(output)).toEqual({
      version: driverVersion,
      "cache-mode": "restore",
      postgres,
    });
  },
);
