import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { buildFrozenTargetWorkflowRequest } from "../../scripts/lib/frozen-target-workflow-request.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { readWorkflow, requiredWorkflowStep } from "./ci-workflow.test-support.js";
import { readFixtureJson } from "./z0632-fixtures.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const workflow = readWorkflow(".github/workflows/full-release-validation.yml");
const targetSha = "a".repeat(40);

it.each([
  { kind: "ci", reuseStatus: 3, workflowStatus: 91, dispatched: "ci.yml" },
  { kind: "ci", reuseStatus: 1, workflowStatus: 1, dispatched: "" },
  { kind: "ci", reuseStatus: 4, workflowStatus: 4, dispatched: "" },
  {
    kind: "plugin-npm-preflight",
    reuseStatus: 1,
    workflowStatus: 91,
    dispatched: "plugin-npm-release.yml",
  },
])(
  "only starts fresh $kind dispatch on a reuse miss (exit $reuseStatus)",
  ({ kind, reuseStatus, workflowStatus, dispatched }) => {
    const root = tempDirs.make("waived-normal-ci-reuse-");
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "node"),
      `#!/bin/sh\ncase "$*" in *--waiver-only*) exit 3;; esac\nexit ${reuseStatus}\n`,
      { mode: 0o755 },
    );
    const calls = join(root, "calls");
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh
case "$1:$2" in
  api:*/commits/*) echo "$PARENT_WORKFLOW_SHA" ;;
  api:*/actions/workflows/*) echo 11 ;;
  workflow:run) printf '%s\n' "$3" > "$CALLS"; exit 91 ;;
  *) exit 92 ;;
esac
`,
      { mode: 0o755 },
    );
    const run = String(step("normal_ci", "Dispatch CI").run)
      .replaceAll(
        "${{ fromJSON(needs.resolve_target.outputs.source_admission_json || '{}').qualificationAdmission != null }}",
        "false",
      )
      .replaceAll("${{ needs.resolve_target.outputs.target_version }}", "2026.9.23");
    const result = spawnSync("bash", ["-e", "-c", run], {
      cwd: root,
      encoding: "utf8",
      timeout: 10_000,
      env: {
        ...workflowEnv(),
        PATH: bin + delimiter + process.env.PATH,
        CALLS: calls,
        GITHUB_WORKSPACE: root,
        GITHUB_STEP_SUMMARY: join(root, "summary"),
        CHILD_EVIDENCE_REUSE: "true",
        CHILD_WORKFLOW_KIND: kind,
        NPM_DIST_TAG: "default",
        PLUGIN_PUBLISH_SCOPE: "all-publishable",
        PLUGINS: "",
        PUBLISHER_SHA: "c".repeat(40),
        PUBLICATION_ROUTE: "normal",
        CHILD_WORKFLOW_REF: "release-ci/fixture",
        PARENT_WORKFLOW_SHA: "b".repeat(40),
        GH_TRANSIENT_SERVER_OR_NETWORK_PATTERN: "HTTP 5[0-9][0-9]",
        TARGET_REF: targetSha,
      },
    });
    expect(result.status, result.stderr).toBe(workflowStatus);
    if (workflowStatus === 91) {
      expect(readFileSync(calls, "utf8").trim()).toBe(dispatched);
    } else {
      expect(result.stderr).toContain("refusing fresh dispatch");
      expect(() => readFileSync(calls)).toThrow(/ENOENT/u);
    }
  },
);
const contextRef = "release/2026.9.7";
// The workflow verifies this descriptor before the request and dispatch steps.
const qualificationAdmission = JSON.stringify({ runId: "55", runAttempt: 1 });
const qualificationBaselines = JSON.stringify({
  upgradeBaseline: "openclaw@2026.9.6",
  upgradeSurvivorBaselines: ["openclaw@2026.9.6"],
});
function workflowEnv() {
  return {
    ...process.env,
    GITHUB_REPOSITORY: "openclaw/openclaw",
    GITHUB_RUN_ID: "77",
    GITHUB_RUN_ATTEMPT: "1",
    TARGET_SHA: targetSha,
    TARGET_CONTEXT_REF: contextRef,
    RERUN_GROUP: "all",
    LIVE_SUITE_FILTER: "",
    RELEASE_PACKAGE_SPEC: "",
    PACKAGE_ACCEPTANCE_PACKAGE_SPEC: "",
  };
}

function emptyInputs(names: string) {
  return Object.fromEntries(names.split(" ").map((name) => [name, ""]));
}

function step(job: string, name: string) {
  return requiredWorkflowStep(workflow.jobs[job].steps, name);
}

it.each([
  { distinct: false, context: true, explicit: false, omissions: false },
  { distinct: true, context: true, explicit: false, omissions: true },
  { distinct: true, context: false, explicit: false, omissions: false },
  { distinct: false, context: true, explicit: true, omissions: true },
  { distinct: true, context: true, explicit: false, admitted: true, omissions: false },
  { distinct: true, context: true, explicit: true, admitted: true, omissions: false },
])("selects omission mode for %j", ({ distinct, context, explicit, admitted, omissions }) => {
  expect(
    step("resolve_target", "Plan frozen source admission").env?.QUALIFICATION_ADMISSION_JSON,
  ).toBe("${{ steps.publication_dispatch.outputs.qualification_admission_json }}");
  const result = buildFrozenTargetWorkflowRequest({
    ...workflowEnv(),
    QUALIFICATION_ADMISSION_JSON: admitted ? qualificationAdmission : "",
    ADMISSION_WORKFLOW: "parent",
    ADMISSION_WORKFLOW_REF: "refs/heads/release-ci/aaaaaaaaaaaa-1",
    ADMISSION_SELECTED_ROOT: ".",
    ADMISSION_SELECTED_SHA: targetSha,
    ADMISSION_TOOLING_ROOT: ".",
    ADMISSION_TOOLING_SHA: (distinct ? "b" : "a").repeat(40),
    ADMISSION_INPUTS: JSON.stringify({
      ref: targetSha,
      target_context_ref: context ? contextRef : "",
      allow_frozen_target_scenario_omissions: explicit,
    }),
  });
  expect(result.allowFrozenTargetScenarioOmissions).toBe(omissions);
});
function writeChildWaiverFixture(root: string, waivers: unknown[] = []) {
  const scripts = join(root, "workflow/scripts");
  mkdirSync(join(scripts, "lib"), { recursive: true });
  symlinkSync(
    resolve("scripts/find-reusable-release-child.mjs"),
    join(scripts, "find-reusable-release-child.mjs"),
  );
  const verifier = join(root, "qualification-verifier/scripts");
  mkdirSync(verifier, { recursive: true });
  symlinkSync(
    resolve("scripts/find-reusable-release-child.mjs"),
    join(verifier, "find-reusable-release-child.mjs"),
  );
  writeFileSync(
    join(scripts, "lib/release-validation-waivers.json"),
    JSON.stringify({ schema: "openclaw.release-validation-waivers/v1", waivers }),
  );
}

function canonicalRequest(root: string, distinct: boolean, admitted: boolean) {
  // The real CLI checks its physical entrypoint; a symlink would import it
  // without executing main and would not model an Actions checkout.
  for (const path of [
    "scripts/full-release-candidate-contract.mjs",
    "scripts/e2e/lib/upgrade-survivor/config-recipe.mts",
    "scripts/e2e/lib/upgrade-survivor/config-recipe",
    "scripts/windows-cmd-helpers.mjs",
    "scripts/lib/canonical-json.mjs",
    "scripts/lib/record-shared.mjs",
    "scripts/lib/upgrade-survivor-policy.mjs",
    "scripts/lib/upgrade-survivor-scenarios.json",
    "scripts/lib/release-version.mjs",
  ]) {
    const destination = join(root, "workflow", path);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(path, destination, { recursive: true });
  }
  execFileSync(
    "bash",
    ["-c", String(step("resolve_target", "Build canonical release candidate request").run)],
    {
      cwd: root,
      env: {
        ...workflowEnv(),
        RUNNER_TEMP: root,
        GITHUB_OUTPUT: join(root, "output"),
        GITHUB_SHA: (distinct ? "b" : "a").repeat(40),
        RELEASE_PROFILE: "beta",
        RELEASE_SOAK: "false",
        ...emptyInputs("UPGRADE_SURVIVOR_SCENARIOS"),
        QUALIFICATION_ADMISSION_JSON: admitted ? qualificationAdmission : "",
        QUALIFICATION_BASELINES_JSON: admitted ? qualificationBaselines : "",
        ALLOW_UNRELEASED_CHANGELOG: "true",
        PACKAGE_PUBLISHED: "false",
        // This is the original workflow expression's value for a nonempty release context.
        ALLOW_FROZEN_TARGET_SCENARIO_OMISSIONS: "true",
      },
    },
  );
  return readFixtureJson(root, "full-release-candidate-request.json");
}

it.each([
  { distinct: false, admitted: false },
  { distinct: true, admitted: false },
  { distinct: true, admitted: true },
])("seals canonical omission authorization for %j", ({ distinct, admitted }) => {
  const request = canonicalRequest(
    tempDirs.make("release-canonical-qualification-"),
    distinct,
    admitted,
  );
  expect(request.allowFrozenTargetScenarioOmissions).toBe(distinct && !admitted);
});

it.each([
  ["plugin-prerelease", false, false, "independent"],
  ["plugin-prerelease", true, false, "independent"],
  ["release-checks", false, false, "independent"],
  ["release-checks", true, false, "independent"],
  ["plugin-prerelease", true, true, "independent"],
  ["plugin-prerelease", true, true, "candidate"],
  ["release-checks", true, true, "independent"],
  ["release-checks", true, true, "candidate"],
] as const)(
  "keeps release context and sealed omission mode in %s (cross revision=%s, admitted=%s, phase=%s)",
  (kind, distinct, admitted, phase) => {
    const root = tempDirs.make("release-qualification-inputs-");
    const bin = join(root, "bin");
    mkdirSync(bin);
    const calls = join(root, "calls");
    const sha = (distinct ? "b" : "a").repeat(40);
    const ref = `release-ci/${sha.slice(0, 12)}-1`;
    const titlePrefix =
      kind === "plugin-prerelease" ? "Plugin Prerelease" : "OpenClaw Release Checks";
    const title = `${titlePrefix} full-release-validation-77-1-${kind}-${phase}`;
    const gh = join(bin, "gh");
    writeFileSync(
      gh,
      `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, JSON.stringify(args) + '\\n');
if (args[0] === 'workflow') console.log('https://github.com/openclaw/openclaw/actions/runs/202');
else if (args[1].includes('/commits/')) console.log(process.env.PARENT_WORKFLOW_SHA);
else if (args[1].includes('/actions/workflows/')) console.log('88');
else console.log(JSON.stringify({id:202,workflow_id:88,head_branch:process.env.CHILD_WORKFLOW_REF,
  event:'workflow_dispatch',display_title:process.env.TEST_TITLE,head_sha:process.env.PARENT_WORKFLOW_SHA,
  run_attempt:1,html_url:'https://github.com/openclaw/openclaw/actions/runs/202'}));
`,
    );
    chmodSync(gh, 0o755);
    const job = `${kind === "plugin-prerelease" ? "plugin_prerelease" : "release_checks"}_${phase}`;
    const dispatchStep = step(
      job,
      `Dispatch ${kind === "plugin-prerelease" ? "plugin prerelease" : "release checks"} ${phase} phase`,
    );
    expect(dispatchStep.env?.CANDIDATE_REQUEST_JSON).toBe(
      "${{ needs.resolve_target.outputs.candidate_request_json }}",
    );
    writeChildWaiverFixture(root);
    const run = String(dispatchStep.run)
      .replaceAll(
        "${{ fromJSON(needs.resolve_target.outputs.source_admission_json || '{}').qualificationAdmission != null }}",
        String(admitted),
      )
      .replaceAll("${{ needs.resolve_target.outputs.target_version }}", "2026.9.23");
    execFileSync("bash", ["-c", run], {
      cwd: root,
      timeout: 10_000,
      env: {
        ...workflowEnv(),
        PATH: bin + delimiter + dirname(process.execPath) + delimiter + process.env.PATH,
        GITHUB_WORKSPACE: root,
        CALLS: calls,
        GITHUB_OUTPUT: join(root, "output"),
        GITHUB_STEP_SUMMARY: join(root, "summary"),
        CHILD_EVIDENCE_REUSE: "false",
        CHILD_WORKFLOW_KIND: kind,
        CHILD_WORKFLOW_REF: ref,
        PARENT_WORKFLOW_SHA: sha,
        TARGET_REF: targetSha,
        PHASE: phase,
        CANDIDATE_REQUEST_JSON: JSON.stringify(canonicalRequest(root, distinct, admitted)),
        TEST_TITLE: title,
        PLUGIN_PRERELEASE_NODE_EXCLUDE_PATTERNS_JSON: "[]",
        EXTENSION_TEST_EXCLUDE_PATTERNS_JSON: "[]",
        ...emptyInputs("CANDIDATE_ARTIFACT_JSON CROSS_OS_SUITE_FILTER CODEX_PLUGIN_SPEC"),
        PROVIDER: "openai",
        MODE: "both",
        RELEASE_PROFILE: "stable",
        RUN_RELEASE_SOAK: "true",
        FAIL_FAST: "false",
        ALLOW_UNRELEASED_CHANGELOG: "false",
        SKIP_PACKAGE_TELEGRAM_E2E: "false",
      },
    });
    const dispatch = readFileSync(calls, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[])
      .find((args) => args[0] === "workflow")!;
    expect(dispatch).toContain("target_context_ref=release/2026.9.7");
    expect(dispatch).toContain(ref);
    expect(dispatch.includes("allow_frozen_target_scenario_omissions=true")).toBe(
      distinct && !admitted,
    );
  },
);

it.each([false, true])(
  "does not look up or dispatch a waived child (admitted P=%s)",
  (admitted) => {
    const root = tempDirs.make("release-waived-parent-");
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 91\n", { mode: 0o755 });
    writeChildWaiverFixture(root, [
      {
        targetVersion: "2026.9.23",
        targetSha,
        childRole: "normalCi",
        reason: "Synthetic whole-child waiver",
      },
    ]);
    const run = String(step("normal_ci", "Dispatch CI").run)
      .replaceAll(
        "${{ fromJSON(needs.resolve_target.outputs.source_admission_json || '{}').qualificationAdmission != null }}",
        String(admitted),
      )
      .replaceAll("${{ needs.resolve_target.outputs.target_version }}", "2026.9.23");
    const output = execFileSync("bash", ["-c", run], {
      cwd: root,
      timeout: 10_000,
      encoding: "utf8",
      env: {
        ...workflowEnv(),
        PATH: bin + delimiter + dirname(process.execPath) + delimiter + process.env.PATH,
        GITHUB_WORKSPACE: root,
        GITHUB_STEP_SUMMARY: join(root, "summary"),
        CHILD_EVIDENCE_REUSE: "false",
        CHILD_WORKFLOW_KIND: "ci",
        TARGET_REF: targetSha,
      },
    });
    expect(output).toContain("Waived ci.yml; no child run is required.");
  },
);

it.each([false, true])(
  "adopts child evidence with current policy without dispatch (admitted P=%s)",
  (admitted) => {
    const root = tempDirs.make("release-reuse-policy-");
    const bin = join(root, "bin");
    mkdirSync(bin);
    const calls = join(root, "calls");
    const node = join(bin, "node");
    writeFileSync(
      node,
      `#!` +
        process.execPath +
        `
const fs = require('node:fs');
if (process.argv.includes("--waiver-only")) process.exit(3);
fs.writeFileSync(process.env.CALLS, JSON.stringify({args: process.argv.slice(2), version: process.env.TARGET_VERSION, directory: process.env.CHILD_WORKFLOW_DIRECTORY}));
`,
    );
    chmodSync(node, 0o755);
    const gh = join(bin, "gh");
    writeFileSync(
      gh,
      `#!/bin/sh
exit 91
`,
    );
    chmodSync(gh, 0o755);
    const run = String(step("normal_ci", "Dispatch CI").run)
      .replaceAll(
        "${{ fromJSON(needs.resolve_target.outputs.source_admission_json || '{}').qualificationAdmission != null }}",
        String(admitted),
      )
      .replaceAll("${{ needs.resolve_target.outputs.target_version }}", "2026.9.23");
    execFileSync("bash", ["-c", run], {
      cwd: root,
      timeout: 10_000,
      env: {
        ...workflowEnv(),
        PATH: bin + delimiter + process.env.PATH,
        CALLS: calls,
        GITHUB_WORKSPACE: root,
        GITHUB_STEP_SUMMARY: join(root, "summary"),
        CHILD_EVIDENCE_REUSE: "true",
        CHILD_WORKFLOW_KIND: "ci",
        TARGET_REF: targetSha,
      },
    });
    const observed = JSON.parse(readFileSync(calls, "utf8"));
    expect(observed).toMatchObject({
      version: "2026.9.23",
      directory: join(root, "workflow/.github/workflows"),
    });
    expect(observed.args.slice(0, 2)).toEqual([
      (admitted ? "qualification-verifier" : "workflow") +
        "/scripts/find-reusable-release-child.mjs",
      "ci.yml",
    ]);
    expect(observed.args).toContain("target_ref=" + targetSha);
    for (const job of [
      "normal_ci",
      "plugin_prerelease_independent",
      "plugin_prerelease_candidate",
      "release_checks_independent",
      "release_checks_candidate",
      "npm_telegram",
      "performance",
    ]) {
      expect(step(job, "Checkout admitted qualification verifier").with).toMatchObject({
        path: "qualification-verifier",
      });
    }
  },
);
