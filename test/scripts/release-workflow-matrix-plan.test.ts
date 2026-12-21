import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it } from "vitest";
import { dockerLaneName, readQaScenarioPack } from "../../extensions/qa-lab/test-api.js";
import { collectBundledPluginBuildEntries } from "../../scripts/lib/bundled-plugin-build-entries.mjs";
import { resolveDockerSeedLanes } from "../../scripts/lib/ci-docker-seed-plan.mts";
import { resolveDockerE2ePlan } from "../../scripts/lib/docker-e2e-plan.mts";
import {
  DOCKER_E2E_CAMPAIGNS,
  allReleasePathLanes,
  releasePathChunkLanes,
} from "../../scripts/lib/docker-e2e-scenarios.mts";
import { createLiveSuitePlan } from "../../scripts/plan-live-suites.mts";
import {
  createReleaseCheckSelection,
  createReleaseSourceSelection,
  createReleaseWorkflowMatrixPlan,
} from "../../scripts/plan-release-workflow-matrix.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { resolveWorkflowBash } from "../helpers/workflow-bash.js";
import { readWorkflow, requiredWorkflowStep as requiredStep } from "./ci-workflow.test-support.js";
import { liveSuiteOptions } from "./live-suite-options.test-support.ts";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function workflow(name = "openclaw-qa-docker-suites"): WorkflowDocument {
  return readWorkflow(`.github/workflows/${name}.yml`) as WorkflowDocument;
}

type WorkflowStep = Partial<Record<"id" | "if" | "name" | "run", string>> & {
  "continue-on-error"?: boolean;
  env?: Record<string, string>;
};

type MatrixEntry = {
  advisory?: boolean;
  label?: string;
  profiles?: string;
  docker_lanes?: string;
  published_upgrade_survivor_baselines?: string;
  providers?: string;
  suite_group?: string;
  suite_id?: string;
};

type WorkflowJob = {
  "timeout-minutes"?: string | number;
  env: Record<string, string>;
  if?: string;
  steps: WorkflowStep[];
};

type WorkflowDocument = {
  env: Record<string, string>;
  jobs: Record<string, WorkflowJob>;
  on: Record<"workflow_call" | "workflow_dispatch", { inputs: Record<string, unknown> }>;
};

function requiredJob(definition: WorkflowDocument, name: string): WorkflowJob {
  return expectDefined(definition.jobs[name], `release workflow job ${name}`);
}

function bashRun(command: string, env: NodeJS.ProcessEnv, cwd?: string) {
  return spawnSync("bash", ["--noprofile", "--norc", "-c", command], {
    encoding: "utf8",
    env,
    cwd,
  });
}

function runFixture(command: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
  const result = spawnSync(command, args, { encoding: "utf8", env, cwd });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

function parseOutputs(text: string) {
  return Object.fromEntries(
    text
      .trim()
      .split("\n")
      .map((line) => {
        const separator = line.indexOf("=");
        return [line.slice(0, separator), line.slice(separator + 1)];
      }),
  );
}

const WORKFLOW_CALL_ONLY_INPUTS = new Set(
  `runner_group candidate_artifact_json enable_prepublish_plugin_registry published_upgrade_survivor_baseline_scope`.split(
    /\s+/u,
  ),
);

const PACKAGE_UPDATE_CHUNKS = [
  "package-update-openai",
  "package-update-onboarding",
  "package-update-migrations",
];

const FULL_DOCKER_CHUNKS = [
  "core",
  ...PACKAGE_UPDATE_CHUNKS,
  "plugins-runtime-plugins",
  "plugins-runtime-services",
  ..."abcdefgh".split("").map((shard) => `plugins-runtime-install-${shard}`),
];

describe("Windows node release-check selection", () => {
  it.each([
    ["all", "all", true],
    ["all", "candidate", true],
    ["all", "independent", false],
    ["windows-node", "all", true],
    ["windows-node", "candidate", true],
    ["windows-node", "independent", false],
    ["cross-os", "candidate", false],
  ])("schedules %s/%s only with candidate execution", (rerunGroup, phase, scheduled) => {
    const selected = createReleaseCheckSelection({ rerunGroup, phase });
    expect(selected.windows_node_scheduled).toBe(scheduled);
    if (scheduled) {
      expect(selected.package_required).toBe(true);
      expect(JSON.parse(selected.release_check_groups_json)).toContain("windows-node");
    }
    if (rerunGroup === "windows-node") {
      expect(selected).toMatchObject({
        package_required: scheduled,
        cross_os_scheduled: false,
        package_acceptance_scheduled: false,
        docker_required: false,
        install_smoke_scheduled: false,
        qa_suites_scheduled: false,
        qa_parity_scheduled: false,
        qa_live_scheduled: false,
      });
    }
  });
});

describe("scripts/plan-release-workflow-matrix.mjs", () => {
  it("backs every campaign Docker lane with a QA Lab scenario", () => {
    const scenarioLanes = new Set(readQaScenarioPack().scenarios.map(dockerLaneName));
    const selected = new Set([
      ...Object.values(DOCKER_E2E_CAMPAIGNS).flat(),
      ...resolveDockerSeedLanes({ includeReleaseOnly: true }),
      "release-update-survivor",
      "update-migration",
      ...allReleasePathLanes({ includeOpenWebUI: true, releaseProfile: "full" }).map(
        ({ name }) => name,
      ),
    ]);
    const missing = [...selected].filter(
      (lane) =>
        !scenarioLanes.has(lane) &&
        !scenarioLanes.has(lane.replace(/^(bundled-plugin-install-uninstall)-\d+$/u, "$1")) &&
        !scenarioLanes.has(lane.replace(/^(update-first-hop-compat)-.+$/u, "$1")),
    );
    expect(missing).toEqual([]);
  });

  it("normalizes an empty CLI profile to stable matrices", () => {
    const stdout = runFixture(process.execPath, ["scripts/plan-release-workflow-matrix.mjs"], {
      ...process.env,
      RELEASE_TEST_PROFILE: "",
      INCLUDE_RELEASE_PATH_SUITES: "true",
      GITHUB_STEP_SUMMARY: "",
    });
    const outputs = parseOutputs(stdout);
    expect(
      JSON.parse(expectDefined(outputs.docker_e2e_groups, "Docker E2E groups output")).map(
        (row: MatrixEntry) => row.label,
      ),
    ).toEqual(FULL_DOCKER_CHUNKS);
    expect(Object.keys(outputs)).toEqual(["docker_e2e_groups"]);
  });

  it("keeps the API strict for an empty CLI profile value", () => {
    expect(() => createReleaseWorkflowMatrixPlan({ releaseProfile: "" })).toThrow(
      "unknown release profile",
    );
  });

  it("keeps prepare-only asset union separate from every execution job", () => {
    const selected = createReleaseSourceSelection({
      releaseProfile: "full",
      prepareOnly: true,
      includeReleasePathSuites: true,
      includeLiveSuites: true,
      includeOpenWebUI: true,
    });
    expect(selected).toMatchObject({ docker: [], consumers: [], codexSuites: [] });
    expect(selected.preparationLanes).toEqual([
      ...new Set([
        ...allReleasePathLanes({ releaseProfile: "full", includeOpenWebUI: true }).map(
          ({ name }) => name,
        ),
        ...DOCKER_E2E_CAMPAIGNS.plugin,
      ]),
    ]);
    expect(
      runInNewContext(
        requiredJob(workflow("prepare-docker-candidate"), "prepare_docker_e2e_image").if ?? "",
        { inputs: { emit_candidate_evidence: true } },
      ),
    ).toBe(true);
  });

  it.each([
    ["beta", "", 0],
    ["stable", "onboard", 1],
  ])(
    "does not admit an unscheduled OpenWebUI job for %s / %s",
    (releaseProfile, dockerLanes, count) => {
      const selected = createReleaseSourceSelection({
        releaseProfile,
        dockerLanes,
        includeOpenWebUI: true,
      });
      expect(selected.docker).toHaveLength(count);
      expect(
        selected.docker.flatMap((group: { lanes?: string[] }) => group.lanes ?? []),
      ).not.toContain("openwebui");
    },
  );

  it("drains diagnostics after credential failure", () => {
    const job = requiredJob(workflow(), "validate_docker_lanes");
    const credentials = requiredStep(job.steps, "Validate Docker E2E credentials");
    const run = requiredStep(job.steps, "Run Docker E2E lanes");
    expect(job.steps.indexOf(run)).toBe(job.steps.indexOf(credentials) + 1);
    expect(credentials["continue-on-error"]).not.toBe(true);
    expect(credentials.if ?? "").not.toMatch(/\b(?:always|cancelled|failure|success)\s*\(/u);

    const preflight = expectDefined(credentials.run, "credential validation command");
    for (const { credential, key, label, alternatives } of [
      { credential: "openai", key: "OPENAI_API_KEY", label: "OpenAI", alternatives: {} },
      { credential: "anthropic", key: "ANTHROPIC_API_TOKEN", label: "Anthropic", alternatives: {} },
      {
        credential: "anthropic-api-key",
        key: "ANTHROPIC_API_KEY",
        label: "Anthropic API key",
        alternatives: {
          ANTHROPIC_API_TOKEN: "synthetic-oauth-token",
          OPENCLAW_CLAUDE_CREDENTIALS_JSON: "synthetic-claude-credentials",
          OPENCLAW_CLAUDE_JSON: "synthetic-claude-config",
        },
      },
    ]) {
      for (const authenticated of [false, true]) {
        const result = bashRun(preflight, {
          PATH: process.env.PATH,
          CREDENTIALS: credential,
          ...alternatives,
          ...(authenticated ? { [key]: "synthetic-api-key" } : {}),
        });
        expect(result.status, result.stderr).toBe(authenticated ? 0 : 1);
        if (!authenticated) {
          expect(result.stderr).toContain(`Missing credential for ${label}`);
        }
        expect(result.stdout + result.stderr).not.toContain("synthetic-");
      }
    }

    for (const [label, success, cancelled, outcome] of [
      ["success", true, false, "success"],
      ["credential failure", false, false, "failure"],
      ["setup failure", false, false, "skipped"],
      ["cancelled", false, true, "failure"],
    ] as const) {
      const evaluate = (step: WorkflowStep) => {
        const expression = (step.if ?? "success()").replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/u, "$1");
        const implicitSuccess = /\b(?:always|cancelled|failure|success)\s*\(/u.test(expression)
          ? true
          : success;
        return (
          implicitSuccess &&
          runInNewContext(expression, {
            always: () => true,
            cancelled: () => cancelled,
            failure: () => !success && !cancelled,
            success: () => success,
            steps: { [credentials.id ?? ""]: { outcome } },
          })
        );
      };
      expect(evaluate(credentials), `${label}: preflight`).toBe(success);
      expect(evaluate(run), `${label}: diagnostics`).toBe(
        !cancelled && (success || outcome === "failure"),
      );
    }
  });

  it("builds provider owners used by every direct and Gateway Docker live lane", () => {
    const definition = workflow("openclaw-qa-live-suites");
    const bash = process.platform === "darwin" ? resolveWorkflowBash() : "bash";
    const outputDir = tempDirs.make("openclaw-live-image-selection-");
    const outputPath = path.join(outputDir, "outputs");
    mkdirSync(path.join(outputDir, ".release-harness"));
    symlinkSync(path.resolve("scripts"), path.join(outputDir, ".release-harness/scripts"), "dir");
    mkdirSync(path.join(outputDir, ".release-target"));
    symlinkSync(
      path.resolve("extensions"),
      path.join(outputDir, ".release-target/extensions"),
      "dir",
    );
    const env = {
      PATH: process.env.PATH,
      GITHUB_REPOSITORY: "openclaw/openclaw",
      GITHUB_OUTPUT: outputPath,
      GITHUB_STEP_SUMMARY: path.join(outputDir, "summary"),
      SELECTED_SHA: "a".repeat(40),
    };
    const { steps } = requiredJob(definition, "plan");
    const planner = requiredStep(steps, "Plan shared live image plugins");
    expect(steps.indexOf(requiredStep(steps, "Setup trusted release harness"))).toBeLessThan(
      steps.indexOf(planner),
    );
    runFixture(bash, ["-c", expectDefined(planner.run, "planner command")], env, outputDir);
    const selected = readFileSync(outputPath, "utf8").trim().split("=")[1];
    const step = requiredStep(
      requiredJob(definition, "prepare_live_test_image").steps,
      "Resolve shared live-test image tag",
    );
    runFixture(bash, ["-c", expectDefined(step.run, "selection command")], {
      ...env,
      LIVE_IMAGE_EXTENSIONS: selected,
    });
    const outputs = parseOutputs(readFileSync(outputPath, "utf8"));
    expect(outputs.live_image?.split(":")[1]?.length).toBeLessThanOrEqual(128);
    const builtIds = new Set(
      collectBundledPluginBuildEntries({
        env: { OPENCLAW_INTERNAL_DOCKER_BUILD_PLUGIN_IDS: outputs.live_image_extensions },
      }).map((entry: { id: string }) => entry.id),
    );
    const providers = new Set<string>();
    for (const { suite_id: id } of createLiveSuitePlan({ releaseProfile: "full", scenarios: "" })
      .docker) {
      const settings = liveSuiteOptions(id).env;
      for (const provider of [
        settings.OPENCLAW_LIVE_PROVIDERS,
        settings.OPENCLAW_LIVE_GATEWAY_PROVIDERS,
      ]
        .filter((value) => value !== undefined)
        .flatMap((value) => value.split(","))) {
        providers.add(provider);
      }
    }
    expect(providers.size).toBeGreaterThanOrEqual(10);
    const manifests = readdirSync("extensions").flatMap((id) => {
      const manifestPath = path.join("extensions", id, "openclaw.plugin.json");
      return existsSync(manifestPath)
        ? [{ id, manifest: JSON.parse(readFileSync(manifestPath, "utf8")) }]
        : [];
    });
    for (const provider of providers) {
      const owners = manifests.filter(({ manifest }) => manifest.providers?.includes(provider));
      expect(
        owners.some(({ id }) => builtIds.has(id)),
        `compiled owner for ${provider}`,
      ).toBe(true);
    }
  });

  it("declares shared inputs for both entry points and keeps producer evidence internal", () => {
    const definition = workflow();
    const referencedInputs = new Set<string>();
    for (const match of JSON.stringify(definition.jobs).matchAll(/\binputs\.([a-zA-Z0-9_]+)/gu)) {
      if (match[1]) {
        referencedInputs.add(match[1]);
      }
    }

    expect(Object.keys(definition.on.workflow_call.inputs)).toEqual(
      expect.arrayContaining([...referencedInputs]),
    );
    expect(Object.keys(definition.on.workflow_dispatch.inputs)).toEqual(
      expect.arrayContaining(
        [...referencedInputs].filter((input) => !WORKFLOW_CALL_ONLY_INPUTS.has(input)),
      ),
    );
    expect(Object.keys(definition.on.workflow_dispatch.inputs).length).toBeLessThanOrEqual(25);
    for (const input of WORKFLOW_CALL_ONLY_INPUTS) {
      expect(definition.on.workflow_call.inputs).toHaveProperty(input);
      expect(definition.on.workflow_dispatch.inputs).not.toHaveProperty(input);
    }
    expect(definition.on.workflow_dispatch.inputs.allow_unreleased_changelog).toEqual(
      definition.on.workflow_call.inputs.allow_unreleased_changelog,
    );
    expect(definition.on.workflow_call.inputs.allow_unreleased_changelog).toMatchObject({
      default: false,
      required: false,
      type: "boolean",
    });
    expect(definition.env.OPENCLAW_DOCKER_E2E_ALLOW_UNRELEASED_CHANGELOG).toBe(
      "${{ inputs.allow_unreleased_changelog }}",
    );
    const requiredPackageStep = requiredStep(
      requiredJob(workflow("prepare-docker-candidate"), "prepare_docker_e2e_image").steps,
      "Pack OpenClaw package for Docker E2E",
    );
    expect(requiredPackageStep.env?.ALLOW_UNRELEASED_CHANGELOG).toBe(
      "${{ inputs.allow_unreleased_changelog }}",
    );
    expect(requiredPackageStep.run).toContain("package_args+=(--allow-unreleased-changelog)");
    expect(requiredPackageStep.run).toContain("grep -Fq");
  });

  it("keeps stable release jobs to enabled Docker chunks", () => {
    const options = {
      includeLiveSuites: true,
      includeReleasePathSuites: true,
      releaseProfile: "stable",
    };
    const plan = createReleaseWorkflowMatrixPlan(options);
    expect(
      plan.dockerE2e.matrix.include.find(
        (entry: MatrixEntry) => entry.label === "package-update-openai",
      ),
    ).toMatchObject({ timeout_minutes: 60 });
    const admission = createReleaseSourceSelection(options);
    expect(admission.docker.map((entry) => entry.lanes)).toEqual(
      FULL_DOCKER_CHUNKS.map((chunk) =>
        releasePathChunkLanes(chunk, { releaseProfile: "stable" }).map(({ name }) => name),
      ),
    );
  });

  it.each([
    ["stable", "", true, ["openwebui"]],
    ["beta", "", true, []],
    ["stable", "onboard", true, []],
    ["stable", "", false, []],
  ])(
    "plans Open WebUI for %s lanes=%j included=%s",
    (releaseProfile, dockerLanes, include, labels) => {
      const { dockerE2e } = createReleaseWorkflowMatrixPlan({
        releaseProfile,
        dockerLanes,
        includeOpenWebUI: include,
      });
      expect(dockerE2e.matrix.include.map((row: MatrixEntry) => row.label)).toEqual(labels);
      expect(dockerE2e.count).toBe(labels.length);
    },
  );

  it("keeps package acceptance checks out of release-path chunks except survivor variants", () => {
    const acceptance = new Set<string>(DOCKER_E2E_CAMPAIGNS.release);
    expect(
      allReleasePathLanes()
        .filter(({ name }) => acceptance.has(name))
        .map(({ name }) => name),
    ).toEqual(["published-upgrade-survivor", "upgrade-survivor"]);
  });

  it("isolates migration baselines without duplicating or dropping upgrade coverage", () => {
    const options = {
      includeReleasePathSuites: true,
      releaseProfile: "beta",
      upgradeSurvivorBaselines: "2026.6.34 2026.8.35 2026.9.7 2026.9.8 2026.9.8",
    };
    const rows: MatrixEntry[] = createReleaseWorkflowMatrixPlan(
      options,
    ).dockerE2e.matrix.include.filter((row: MatrixEntry) =>
      row.label?.startsWith("package-update-migrations"),
    );
    expect(rows).toHaveLength(4);
    expect(new Set(rows.map((row) => row.label)).size).toBe(4);
    const selection = createReleaseSourceSelection(options).docker.filter((entry) =>
      entry.lanes.includes("published-upgrade-survivor"),
    );
    const plans = selection.map(
      (entry) =>
        resolveDockerE2ePlan({
          includeOpenWebUI: false,
          liveMode: "all",
          orderLanes: (lanes) => lanes,
          planReleaseAll: false,
          profile: "release-path",
          releaseChunk: "package-update-migrations",
          releaseProfile: "beta",
          selectedLaneNames: entry.lanes ?? [],
          upgradeSurvivorBaselines: entry.baselines,
        }).plan,
    );
    expect(plans.map((plan) => plan.lanes.length)).toEqual([1, 1, 1, 1]);
    expect(plans.flatMap((plan) => plan.lanes.map((lane) => lane.name)).toSorted()).toEqual([
      "published-upgrade-survivor-2026.6.34",
      "published-upgrade-survivor-2026.8.35",
      "published-upgrade-survivor-2026.9.7",
      "published-upgrade-survivor-2026.9.8",
    ]);
    expect(plans.every((plan) => plan.lanes.every((lane) => lane.weight === 3))).toBe(true);
    expect(rows.map((row) => row.docker_lanes)).toEqual(
      selection.map((entry) => expectDefined(entry.lanes, "migration lane selectors").join(" ")),
    );
    expect(rows.map((row) => row.published_upgrade_survivor_baselines)).toEqual(
      selection.map((entry) => entry.baselines),
    );
  });

  it("plans the live Anthropic cache proof from the stable release-core group", () => {
    const definition = workflow();
    const plan = requiredStep(
      requiredJob(definition, "validate_docker_lanes").steps,
      "Plan Docker E2E lanes",
    );
    const core = expectDefined(
      createReleaseWorkflowMatrixPlan({
        includeReleasePathSuites: true,
        releaseProfile: "stable",
      }).dockerE2e.matrix.include.find((row: MatrixEntry) => row.label === "core"),
      "stable core group",
    );
    const directory = tempDirs.make("openclaw-release-core-cache-");
    symlinkSync(process.cwd(), path.join(directory, ".release-harness"), "dir");
    runFixture(
      "bash",
      ["--noprofile", "--norc", "-c", expectDefined(plan.run, "plan command")],
      {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: path.join(directory, "outputs"),
        TSX_TSCONFIG_PATH: path.resolve("tsconfig.json"),
        OPENCLAW_DOCKER_E2E_REPO_ROOT: process.cwd(),
        LANES: core.docker_lanes,
        GROUP_LABEL: core.label,
        INCLUDE_OPENWEBUI: "false",
      },
      directory,
    );
    const planned = JSON.parse(
      readFileSync(path.join(directory, ".artifacts/docker-tests/targeted-plan.json"), "utf8"),
    );
    expect(planned.lanes).toContainEqual(
      expect.objectContaining({
        name: "live-anthropic-cache",
        live: true,
        imageKind: "functional",
      }),
    );
    expect(planned.credentials).toContain("anthropic-api-key");
  });
});

it.each([
  ["beta", "main", "all", "independent", "beta"],
  ["stable", "release/2026.12.21", "all", "independent", "stable"],
  ["beta", "refs/heads/extended-stable/2026.12.33", "all", "independent", "stable"],
  ["beta", "refs/tags/extended-stable/2026.12.33", "all", "independent", "beta"],
  ["stable", "main", "qa", "all", "stable"],
  ["stable", "main", "qa-parity", "independent", ""],
  ["stable", "main", "all", "candidate", ""],
  ["full", "main", "all", "independent", ""],
])(
  "routes %s at %s (%s, %s) to QA profile %s",
  (releaseProfile, targetContextRef, rerunGroup, phase, expected) => {
    expect(
      createReleaseCheckSelection({ releaseProfile, targetContextRef, rerunGroup, phase })
        .qa_profile,
    ).toBe(expected);
  },
);

it("requires exact passing evidence for a selected release QA profile", () => {
  const release = readWorkflow(".github/workflows/openclaw-release-checks.yml");
  const verify = requiredStep(release.jobs.summary.steps, "Verify release check results");
  const script = expectDefined(verify.run, "release verifier shell");
  const sha = "a".repeat(40);
  const env = {
    ...process.env,
    ...Object.fromEntries(Object.keys(verify.env ?? {}).map((key) => [key, "skipped"])),
    RESOLVE_ADVISORY_EVIDENCE_OUTCOME: "success",
    VALIDATE_ADVISORY_STATUSES_OUTCOME: "success",
    RESOLVE_TARGET_RESULT: "success",
    RELEASE_PHASE: "independent",
    RELEASE_CHECK_TARGET_SHA: sha,
    QA_PROFILE_EXPECTED: "stable",
    QA_PROFILE_RESULT: "success",
    QA_PROFILE_ATTESTED: "stable",
    QA_PROFILE_TARGET_SHA: sha,
    QA_PROFILE_PASSED: "true",
    QA_PROFILE_EXIT_CODE: "0",
    QA_PROFILE_ARTIFACT: "qa-profile-evidence-stable-" + sha,
  };
  expect(bashRun(script, env).status).toBe(0);
  for (const patch of [
    { QA_PROFILE_RESULT: "skipped" },
    { QA_PROFILE_ATTESTED: "beta" },
    { QA_PROFILE_TARGET_SHA: "b".repeat(40) },
    { QA_PROFILE_PASSED: "false" },
    { QA_PROFILE_EXIT_CODE: "1" },
    { QA_PROFILE_ARTIFACT: "" },
  ]) {
    const failed = bashRun(script, { ...env, ...patch });
    expect(failed.status, failed.stderr).toBe(1);
    expect(failed.stdout).toContain(
      "Required QA Lab profile stable did not produce passing evidence",
    );
  }
});

it("admits only an exact and main-reachable frozen Release Checks bot workflow", async () => {
  const qa = readWorkflow(".github/workflows/qa-profile-evidence.yml");
  const script = expectDefined(
    requiredStep(qa.jobs.authorize_actor.steps, "Require maintainer-level repository access").with
      ?.script,
    "authorization script",
  );
  const sha = "a".repeat(40);
  const ref = "refs/heads/release-ci/" + sha.slice(0, 12) + "-123";
  const root = "openclaw/openclaw/.github/workflows/";
  async function authorize({
    caller = "openclaw-release-checks.yml",
    workflowSha = sha,
    mergeBase = sha,
  } = {}) {
    const outputs: Record<string, string> = {};
    await runInNewContext("(async () => {" + script + "})()", {
      process: {
        env: {
          CALLER_WORKFLOW_REF: root + caller + "@" + ref,
          CALLER_WORKFLOW_SHA: sha,
          JOB_CONTEXT: JSON.stringify({
            workflow_repository: "openclaw/openclaw",
            workflow_ref: root + "qa-profile-evidence.yml@" + ref,
            workflow_sha: workflowSha,
          }),
        },
      },
      context: {
        eventName: "workflow_dispatch",
        actor: "github-actions[bot]",
        repo: { owner: "openclaw", repo: "openclaw" },
      },
      github: {
        rest: {
          repos: {
            compareCommits: async () => ({
              data: { status: "ahead", merge_base_commit: { sha: mergeBase } },
            }),
          },
        },
      },
      core: {
        setOutput: (name: string, value: string) => {
          outputs[name] = value;
        },
      },
    });
    return outputs;
  }
  await expect(authorize()).resolves.toEqual({ authorized: "true" });
  await expect(authorize({ caller: "other.yml" })).rejects.toThrow("trusted Release Checks caller");
  await expect(authorize({ workflowSha: "b".repeat(40) })).rejects.toThrow(
    "trusted Release Checks caller",
  );
  await expect(authorize({ mergeBase: "b".repeat(40) })).rejects.toThrow("trusted main history");
});

it("routes the entire extended-stable plan, including candidate Docker, through stable", () => {
  for (const phase of ["independent", "candidate"]) {
    expect(
      createReleaseCheckSelection({
        phase,
        releaseProfile: "beta",
        targetContextRef: "refs/heads/extended-stable/2026.12.33",
      }),
    ).toEqual(createReleaseCheckSelection({ phase, releaseProfile: "stable" }));
  }
});
