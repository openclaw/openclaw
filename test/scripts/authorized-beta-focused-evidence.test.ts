import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  assertAuthorizedEligibilityPlanDigest,
  assertAuthorizedBetaFocusedCandidate,
  digestAuthorizedBetaFocusedPolicy,
  digestAuthorizedPackageNames,
  readAuthorizedBetaFocusedPolicy,
  validateAuthorizedBetaFocusedArtifactShape,
  type AuthorizedBetaFocusedEvidence,
  type AuthorizedBetaFocusedPolicy,
  type AuthorizedBetaFocusedProducerIdentity,
} from "../../scripts/validate-authorized-beta-focused-evidence.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const seedDirs = useAutoCleanupTempDirTracker(afterAll);
let fixtureSeed: ReturnType<typeof buildFixturePolicy> | undefined;

type ParsedWorkflow = {
  jobs?: Record<
    string,
    {
      environment?: string;
      needs?: string | string[];
      outputs?: Record<string, string>;
      permissions?: Record<string, string>;
      steps?: Array<{
        env?: Record<string, string>;
        if?: string;
        name?: string;
        run?: string;
        uses?: string;
        with?: Record<string, unknown>;
      }>;
    }
  >;
  on: {
    workflow_dispatch: null | {
      inputs: Record<string, { options?: string[] }>;
    };
  };
  permissions?: Record<string, string>;
};

const REPO_ROOT = resolve(".");
const VALIDATOR_CLOSURE = [
  "scripts/authorized-beta-focused-policy.json",
  "scripts/lib/record-shared.mjs",
  "scripts/validate-authorized-beta-focused-evidence.mts",
  "scripts/verify-authorized-beta-focused-candidate.mjs",
] as const;

function stageValidatorClosure(root: string): string {
  for (const sourcePath of VALIDATOR_CLOSURE) {
    const relativePath = sourcePath.replace(/^scripts\//u, "");
    const targetPath = join(root, relativePath);
    mkdirSync(dirname(targetPath), { recursive: true });
    copyFileSync(join(REPO_ROOT, sourcePath), targetPath);
  }
  return join(root, "validate-authorized-beta-focused-evidence.mts");
}

function namedStep(workflow: ParsedWorkflow, jobName: string, stepName: string) {
  const step = workflow.jobs?.[jobName]?.steps?.find((entry) => entry.name === stepName);
  if (!step) {
    throw new Error(`workflow step missing: ${jobName}/${stepName}`);
  }
  return step;
}

function git(root: string, args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

function commit(root: string, message: string): string {
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-qm", message], { cwd: root });
  return git(root, ["rev-parse", "HEAD"]);
}

function fixturePolicy(): { policy: AuthorizedBetaFocusedPolicy; root: string } {
  const seed = (fixtureSeed ??= buildFixturePolicy(seedDirs.make("authorized-beta-focused-seed-")));
  const root = tempDirs.make("authorized-beta-focused-");
  // Copy the complete Git state so each case owns its refs, hooks, index, and objects.
  cpSync(seed.root, root, { recursive: true, mode: 0 });
  return { root, policy: structuredClone(seed.policy) };
}

function buildFixturePolicy(root: string): { policy: AuthorizedBetaFocusedPolicy; root: string } {
  execFileSync("git", ["init", "-q"], { cwd: root });
  // Detached maintenance can outlive a commit and race the next copy of the seed.
  git(root, ["config", "maintenance.auto", "false"]);
  git(root, ["config", "gc.auto", "0"]);
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  writeFileSync(join(root, "published.txt"), "published\n");
  const historicalToolingSha = commit(root, "historical tooling");
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  mkdirSync(join(root, "scripts"));
  writeFileSync(
    join(root, ".github", "workflows", "authorized-beta-focused-validation.yml"),
    "name: Authorized Beta Focused Validation\n",
  );
  writeFileSync(
    join(root, "scripts", "authorized-beta-focused-policy.json"),
    JSON.stringify({ historicalToolingSha }),
  );
  mkdirSync(join(root, "tests"));
  writeFileSync(join(root, "tests", "proof.test.ts"), "one\n");
  const baseCandidateSha = commit(root, "base");
  writeFileSync(join(root, "tests", "proof.test.ts"), "one\ntwo\n");
  const candidateSha = commit(root, "proof");
  const candidateTreeSha = git(root, ["rev-parse", `${candidateSha}^{tree}`]);
  const baseTreeSha = git(root, ["rev-parse", `${baseCandidateSha}^{tree}`]);
  const projection = git(root, ["ls-tree", "-r", candidateSha])
    .split("\n")
    .filter((line) => !line.endsWith("\ttests/proof.test.ts"))
    .join("\n");
  const packageProjectionSha256 = createHash("sha256").update(`${projection}\n`).digest("hex");
  return {
    root,
    policy: {
      ...readAuthorizedBetaFocusedPolicy(),
      baseCandidateSha,
      candidateSha,
      historicalToolingSha,
      reviewedHeadSha: candidateSha,
      candidateTreeSha,
      baseTreeSha,
      packageProjectionSha256,
      changedPaths: [
        {
          path: "tests/proof.test.ts",
          status: "M",
          added: 1,
          deleted: 0,
        },
      ],
    },
  };
}

function focusedEvidence(
  policy: AuthorizedBetaFocusedPolicy,
  producer: AuthorizedBetaFocusedProducerIdentity,
): AuthorizedBetaFocusedEvidence {
  return {
    schema: "openclaw.authorized-beta-focused-evidence.v1",
    mode: "authorized-beta-focused-v1",
    policySha256: digestAuthorizedBetaFocusedPolicy(policy),
    releaseTag: policy.releaseTag,
    candidate: {
      sha: policy.candidateSha,
      parentSha: policy.baseCandidateSha,
      treeSha: policy.candidateTreeSha,
      packageProjectionSha256: policy.packageProjectionSha256,
      changedPaths: policy.changedPaths,
    },
    producer,
    historical: {
      frvRunId: policy.historicalFrv.runId,
      frvRunAttempt: policy.historicalFrv.runAttempt,
      releaseChecksRunId: policy.historicalFrv.releaseChecksRunId,
      performanceRunId: policy.historicalFrv.performanceRunId,
    },
    focused: {
      ciRunId: policy.focusedProof.ciRunId,
      ciJobId: policy.focusedProof.ciSuccessJobId,
      pluginRunId: policy.focusedProof.pluginRunId,
      pluginJobId: policy.focusedProof.pluginSuccessJobId,
      reviewedHeadSha: policy.reviewedHeadSha,
    },
    inventory: { eligibilityPlanDigest: policy.eligibilityPlanDigest, ...policy.inventory },
  };
}

function runFocusedValidatorLogProbe(
  outcome: "flagged" | "legacy" | "unrelated",
  skippedHistoricalChild = false,
  command: "create" | "verify" = "verify",
) {
  const { policy, root } = fixturePolicy();
  const trustedRoot = join(tempDirs.make("authorized-beta-focused-job-log-"), "scripts");
  const validatorPath = stageValidatorClosure(trustedRoot);
  const candidateRoot =
    command === "create" ? stageShallowProducer(root, trustedRoot, policy) : root;
  const artifactPath = join(trustedRoot, "evidence.json");
  const callsPath = join(trustedRoot, "gh-log-calls.jsonl");
  const historical = policy.historicalFrv;
  const focused = policy.focusedProof;
  const producerSha = "a".repeat(40);
  const producerRef = "release-publish/aaaaaaaaaaaa-1";
  const producer: AuthorizedBetaFocusedProducerIdentity = {
    repository: "openclaw/openclaw",
    runId: "123",
    runAttempt: 1,
    workflowPath: ".github/workflows/authorized-beta-focused-validation.yml",
    workflowFullRef: `refs/tags/${producerRef}`,
    workflowRef: producerRef,
    workflowSha: producerSha,
  };
  const createRun = (
    id: string,
    name: string,
    path: string,
    headBranch: string,
    headSha: string,
    conclusion = "success",
  ) => ({
    id,
    run_attempt: 1,
    name,
    path,
    event: "workflow_dispatch",
    status: "completed",
    conclusion,
    head_branch: headBranch,
    head_sha: headSha,
  });
  const createJob = (id: string, runId: string, name: string, conclusion: string) => ({
    id,
    run_id: runId,
    name,
    status: "completed",
    conclusion,
    head_sha: policy.historicalToolingSha,
  });
  const historicalTitle = `full-release-validation-${historical.runId}-${historical.runAttempt}`;
  const historicalRun = (id: string, name: string, path: string, conclusion = "success") =>
    createRun(id, name, path, historical.workflowRef, policy.historicalToolingSha, conclusion);
  const focusedRun = (id: string, name: string, path: string, conclusion = "success") =>
    createRun(
      id,
      name,
      path,
      policy.historicalToolingRef.replace("refs/tags/", ""),
      policy.historicalToolingSha,
      conclusion,
    );
  const runs = [
    createRun(
      producer.runId,
      "Authorized Beta Focused Validation",
      producer.workflowPath,
      producerRef,
      producerSha,
    ),
    historicalRun(historical.runId, "Full Release Validation", historical.workflowPath, "failure"),
    historicalRun(
      historical.ciRunId,
      `CI ${historicalTitle}-ci`,
      ".github/workflows/ci.yml",
      "failure",
    ),
    historicalRun(
      historical.pluginRunId,
      `Plugin Prerelease ${historicalTitle}-plugin-prerelease`,
      ".github/workflows/plugin-prerelease.yml",
      "failure",
    ),
    historicalRun(
      historical.releaseChecksRunId,
      `OpenClaw Release Checks ${historicalTitle}-release-checks`,
      ".github/workflows/openclaw-release-checks.yml",
    ),
    historicalRun(
      historical.performanceRunId,
      `OpenClaw Performance ${historicalTitle}`,
      ".github/workflows/openclaw-performance.yml",
      "failure",
    ),
    focusedRun(focused.ciRunId, "CI beta3-slack-proof-e347223a", ".github/workflows/ci.yml"),
    focusedRun(
      focused.pluginRunId,
      "Plugin Prerelease beta3-slack-proof-e347223a",
      ".github/workflows/plugin-prerelease.yml",
      "failure",
    ),
  ];
  const jobs = [
    createJob(historical.ciFailedJobId, historical.ciRunId, "check-lint", "failure"),
    createJob(historical.ciAggregateJobId, historical.ciRunId, "openclaw/ci-gate", "failure"),
    createJob(
      historical.pluginFailedJobId,
      historical.pluginRunId,
      "checks-node-extensions-shard-7",
      "failure",
    ),
    createJob(
      historical.pluginAggregateJobId,
      historical.pluginRunId,
      "plugin-prerelease-suite",
      "failure",
    ),
    createJob(
      historical.releaseChecksVerifierJobId,
      historical.releaseChecksRunId,
      "Verify release checks",
      "success",
    ),
    createJob(
      historical.performanceFailedJobId,
      historical.performanceRunId,
      "OpenClaw source performance probes",
      "failure",
    ),
    createJob(focused.ciSuccessJobId, focused.ciRunId, "check-lint", "success"),
    createJob(focused.ciTargetLogJobId, focused.ciRunId, "preflight", "success"),
    createJob(
      focused.pluginSuccessJobId,
      focused.pluginRunId,
      "checks-node-extensions-shard-7",
      "success",
    ),
    createJob(
      focused.pluginTargetLogJobId,
      focused.pluginRunId,
      "Build plugin prerelease plan",
      "success",
    ),
  ];
  const plan = {
    parentRunId: historical.runId,
    parentRunAttempt: historical.runAttempt,
    workflowRef: historical.workflowRef,
    workflowSha: policy.historicalToolingSha,
    targetSha: historical.targetSha,
    releaseProfile: "beta",
    rerunGroup: "all",
    children: [
      { key: "normalCi", selected: true, runId: historical.ciRunId },
      { key: "pluginPrerelease", selected: true, runId: historical.pluginRunId },
      { key: "releaseChecks", selected: true, runId: historical.releaseChecksRunId },
      { key: "productPerformance", selected: true, runId: historical.performanceRunId },
      ...(skippedHistoricalChild ? [{ key: "npmTelegram", selected: false, runId: "" }] : []),
    ],
  };
  const evidence = focusedEvidence(policy, producer);
  writeFileSync(join(trustedRoot, "authorized-beta-focused-policy.json"), JSON.stringify(policy));
  if (command === "verify") {
    writeFileSync(artifactPath, JSON.stringify(evidence));
  }
  const apiResponses = [
    ...runs.map((run) => [`repos/openclaw/openclaw/actions/runs/${run.id}`, run] as const),
    ...jobs.map((job) => [`repos/openclaw/openclaw/actions/jobs/${job.id}`, job] as const),
    [
      `repos/openclaw/openclaw/git/ref/tags/${producerRef}`,
      { object: { type: "commit", sha: producerSha } },
    ] as const,
  ];
  writeFileSync(
    join(trustedRoot, "gh"),
    [
      "#!/bin/sh",
      'command="$1"; route="$2"; shift 2',
      'if [ "$command" = run ] && [ "$route" = download ]; then',
      '  while [ "$1" != --dir ]; do shift; done',
      `  printf '%s' '${JSON.stringify(plan)}' > "$2/full-release-execution-plan.json"`,
      "  exit 0",
      "fi",
      'if [ "$command" = api ] && [ "${route%/logs}" != "$route" ]; then',
      '  if [ "$1" = --allow-escape-sequences ]; then',
      `    printf '["api","%s","--allow-escape-sequences"]\\n' "$route" >> '${callsPath}'`,
      `    if [ "$route" = 'repos/openclaw/openclaw/actions/jobs/${focused.ciTargetLogJobId}/logs' ] && [ '${outcome}' != flagged ]; then`,
      `      if [ '${outcome}' = legacy ]; then`,
      "        printf 'unknown flag: --allow-escape-sequences\\r\\n\\r\\nUsage: gh api <endpoint> [flags]\\r\\n' >&2",
      "      else",
      "        printf 'error: unknown flag: --allow-escape-sequences\\n' >&2",
      "      fi",
      "      exit 1",
      "    fi",
      "  else",
      `    printf '["api","%s"]\\n' "$route" >> '${callsPath}'`,
      "  fi",
      `  printf '\\033[32m${policy.reviewedHeadSha}\\033[0m'`,
      "  exit 0",
      "fi",
      'if [ "$command" = api ]; then',
      '  case "$route" in',
      ...apiResponses.map(
        ([route, response]) => `    '${route}') printf '%s' '${JSON.stringify(response)}' ;;`,
      ),
      "    *) printf 'unexpected GitHub API route: %s\\n' \"$route\" >&2; exit 1 ;;",
      "  esac",
      "  exit 0",
      "fi",
      'printf \'unexpected gh invocation: %s %s\\n\' "$command" "$route" >&2',
      "exit 1",
    ].join("\n"),
    { mode: 0o755 },
  );

  const result = spawnSync(
    process.execPath,
    [
      validatorPath,
      command,
      "--candidate-root",
      candidateRoot,
      command === "create" ? "--output" : "--artifact",
      artifactPath,
      "--producer-run-id",
      producer.runId,
      "--producer-run-attempt",
      String(producer.runAttempt),
      "--producer-workflow-full-ref",
      producer.workflowFullRef,
      "--producer-workflow-sha",
      producer.workflowSha,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, PATH: `${trustedRoot}:${process.env.PATH ?? ""}` },
    },
  );
  const calls = readFileSync(callsPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  return { calls, policy, result, candidateRoot, artifactPath };
}

function stageShallowProducer(
  root: string,
  trustedRoot: string,
  policy: AuthorizedBetaFocusedPolicy,
) {
  const compatibilityLock = readFileSync(
    "test/fixtures/release-plan-lock-v1.compatibility.json",
    "utf8",
  );
  const { digest } = JSON.parse(compatibilityLock) as { digest: string };
  policy.eligibilityPlanDigest = digest;
  policy.inventory = {
    npmCount: 2,
    npmNamesSha256: digestAuthorizedPackageNames(["@openclaw/example", "openclaw"]),
    clawHubCount: 1,
    clawHubNamesSha256: digestAuthorizedPackageNames(["@openclaw/example"]),
    trustedPublisherCount: 0,
    trustedPublisherNamesSha256: digestAuthorizedPackageNames([]),
    bootstrapCount: 0,
    bootstrapNamesSha256: digestAuthorizedPackageNames([]),
    missingTrustedPublisherCount: 0,
  };
  symlinkSync(join(REPO_ROOT, "node_modules"), join(dirname(trustedRoot), "node_modules"), "dir");
  writeFileSync(
    join(trustedRoot, "release-plan-contract.mjs"),
    "export * from " +
      JSON.stringify(pathToFileURL(join(REPO_ROOT, "scripts/release-plan-contract.mjs")).href),
  );
  writeFileSync(
    join(trustedRoot, "lib/plugin-clawhub-release.ts"),
    "export const collectPluginClawHubReleasePlan = () => ({ candidates: [], bootstrapCandidates: [], missingTrustedPublisher: [] });",
  );
  git(root, ["branch", "frozen-candidate", policy.candidateSha]);
  writeFileSync(
    join(root, "scripts/release-plan-producer.mts"),
    [
      'import { execFileSync } from "node:child_process";',
      'import assert from "node:assert/strict";',
      'const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();',
      "const option = (key: string) => process.argv[process.argv.indexOf(key) + 1];",
      'assert.equal(git("rev-parse", "HEAD"), option("--tooling-sha"));',
      'assert.equal(git("rev-list", "--count", "HEAD"), "1");',
      'assert.ok(git("rev-parse", "--verify", option("--candidate-sha") + "^{commit}"));',
      "process.stdout.write(" + JSON.stringify(compatibilityLock) + ");",
    ].join("\n"),
  );
  policy.historicalToolingSha = commit(root, "historical plan producer on a different tip");
  const candidate = join(tempDirs.make("authorized-beta-shallow-producer-"), "candidate");
  git(root, [
    "clone",
    "--quiet",
    "--depth=1",
    "--branch",
    "frozen-candidate",
    pathToFileURL(root).href,
    candidate,
  ]);
  return candidate;
}

function stageCandidateVerifier(policy: AuthorizedBetaFocusedPolicy, shouldFail = false) {
  const trustedRoot = tempDirs.make("authorized-beta-focused-trusted-");
  const validatorPath = stageValidatorClosure(trustedRoot);
  const policyPath = join(trustedRoot, "authorized-beta-focused-policy.json");
  const markerPath = join(trustedRoot, "candidate-verifier.json");
  writeFileSync(policyPath, JSON.stringify(policy));
  const fixtureValidatorPath = join(trustedRoot, "candidate-verifier.mjs");
  writeFileSync(
    fixtureValidatorPath,
    [
      `import { readdirSync, writeFileSync } from "node:fs";`,
      `import { assertAuthorizedBetaFocusedCandidate, readAuthorizedBetaFocusedPolicy } from ${JSON.stringify(pathToFileURL(validatorPath).href)};`,
      `const args = process.argv.slice(2);`,
      `const candidateRoot = args[args.indexOf("--candidate-root") + 1];`,
      `assertAuthorizedBetaFocusedCandidate(readAuthorizedBetaFocusedPolicy(), candidateRoot);`,
      `writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify({ args, candidateRoot, entries: readdirSync(candidateRoot) }));`,
      shouldFail ? `throw new Error("trusted fixture verifier rejected evidence");` : "",
    ].join("\n"),
  );
  return {
    fixtureValidatorPath,
    helperPath: join(trustedRoot, "verify-authorized-beta-focused-candidate.mjs"),
    markerPath,
    policyPath,
    validatorPath,
  };
}

function runCandidateVerifier(params: {
  helperPath?: string;
  policyPath: string;
  repositoryRoot: string;
  validatorPath: string;
  verifierArgs?: string[];
}) {
  return spawnSync(
    process.execPath,
    [
      params.helperPath ?? join(REPO_ROOT, "scripts/verify-authorized-beta-focused-candidate.mjs"),
      "--repository-root",
      params.repositoryRoot,
      "--validator",
      params.validatorPath,
      "--policy",
      params.policyPath,
      ...(params.verifierArgs ?? []),
    ],
    { encoding: "utf8" },
  );
}

function resolveFocusedProducer(
  options: {
    annotatedTag?: boolean;
    boundary?: "docker" | "resolve";
    consumer?: "ancestor" | "current" | "diverged";
    missingTag?: boolean;
    producer?: "policy-drift" | "unanchored" | "workflow-drift";
    run?: Record<string, unknown>;
    tag?: Record<string, unknown>;
  } = {},
) {
  const { policy, root } = fixturePolicy();
  let producerSha = options.consumer === "current" ? policy.candidateSha : policy.baseCandidateSha;
  const consumerSha = policy.candidateSha;
  if (options.consumer === "diverged" || options.producer) {
    if (options.producer === "unanchored") {
      git(root, ["checkout", "--quiet", "--orphan", "unanchored-producer"]);
    } else {
      git(root, ["checkout", "--quiet", "--detach", policy.baseCandidateSha]);
    }
    if (options.producer === "policy-drift") {
      writeFileSync(
        join(root, "scripts", "authorized-beta-focused-policy.json"),
        JSON.stringify({ historicalToolingSha: "f".repeat(40) }),
      );
    } else if (options.producer === "workflow-drift") {
      writeFileSync(
        join(root, ".github", "workflows", "authorized-beta-focused-validation.yml"),
        "name: Untrusted Validation\n",
      );
    } else {
      writeFileSync(join(root, "published.txt"), "protected producer branch\n");
    }
    producerSha = commit(root, "protected producer");
    git(root, ["checkout", "--quiet", "--detach", consumerSha]);
  }
  const producerRef = `release-publish/${producerSha.slice(0, 12)}-123`;
  const outputPath = join(root, "github-output");
  git(root, ["config", "uploadpack.allowFilter", "true"]);
  git(root, ["tag", producerRef, producerSha]);
  git(root, ["branch", "consumer", consumerSha]);
  const shallow = tempDirs.make("authorized-focused-producer-verify-");
  git(root, [
    "clone",
    "--quiet",
    "--depth=1",
    "--branch=consumer",
    pathToFileURL(root).href,
    shallow,
  ]);
  const isDockerBoundary = options.boundary === "docker";
  const workflow = parse(
    readFileSync(
      isDockerBoundary
        ? ".github/workflows/docker-release.yml"
        : ".github/workflows/openclaw-release-publish.yml",
      "utf8",
    ),
  ) as ParsedWorkflow;
  const run = {
    id: 123,
    run_attempt: 2,
    name: "Authorized Beta Focused Validation",
    path: ".github/workflows/authorized-beta-focused-validation.yml",
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "success",
    head_branch: producerRef,
    head_sha: producerSha,
    ...options.run,
  };
  const tag = {
    ref: `refs/tags/${producerRef}`,
    object: { sha: producerSha, type: options.annotatedTag ? "tag" : "commit" },
    ...options.tag,
  };
  const result = spawnSync(
    "bash",
    [
      "-c",
      [
        "gh() {",
        '  if [[ "$2" == */actions/runs/* ]]; then',
        '    if [[ "${3:-}" == --jq ]]; then',
        '      printf "%s\\n" "$MOCK_RUN_JSON" | jq -r "$4"',
        "    else",
        '      printf "%s\\n" "$MOCK_RUN_JSON"',
        "    fi",
        '  elif [[ "$2" == */git/ref/tags/* && "$MOCK_TAG_MISSING" != true ]]; then',
        '    printf "%s\\n" "$MOCK_TAG_JSON" | jq -r "$4"',
        '  elif [[ "$2" == */compare/* ]]; then',
        '    printf "%s\\n" "$MOCK_COMPARE_JSON"',
        "  else",
        "    return 1",
        "  fi",
        "}",
        namedStep(
          workflow,
          isDockerBoundary ? "publish" : "resolve_release_target",
          isDockerBoundary
            ? "Revalidate focused evidence producer after Docker approval"
            : "Resolve focused release evidence run",
        ).run,
      ].join("\n"),
    ],
    {
      cwd: shallow,
      encoding: "utf8",
      env: {
        ...process.env,
        FOCUSED_RELEASE_EVIDENCE_RUN_ATTEMPT: "2",
        FOCUSED_RELEASE_EVIDENCE_RUN_ID: "123",
        GITHUB_OUTPUT: outputPath,
        GITHUB_REPOSITORY: "openclaw/openclaw",
        MOCK_RUN_JSON: JSON.stringify(run),
        MOCK_TAG_JSON: JSON.stringify(tag),
        MOCK_TAG_MISSING: String(options.missingTag ?? false),
        MOCK_COMPARE_JSON: JSON.stringify({
          status: options.producer === "unanchored" ? "diverged" : "ahead",
          merge_base_commit: { sha: policy.historicalToolingSha },
        }),
        PRODUCER_WORKFLOW_FULL_REF: `refs/tags/${producerRef}`,
        PRODUCER_WORKFLOW_SHA: producerSha,
        WORKFLOW_SHA: consumerSha,
      },
    },
  );
  return { consumerSha, outputPath, producerRef, producerSha, result };
}

describe("authorized beta focused evidence", () => {
  it.each(["diverged"] as const)(
    "accepts an exact protected focused producer from %s trusted tooling",
    (consumer) => {
      const { outputPath, producerRef, producerSha, result } = resolveFocusedProducer({ consumer });

      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(outputPath, "utf8")).toBe(
        `attempt=2\nworkflow_full_ref=refs/tags/${producerRef}\nworkflow_sha=${producerSha}\n`,
      );
    },
  );

  it.each([
    { name: "unanchored producer", options: { producer: "unanchored" as const } },
    { name: "producer policy drift", options: { producer: "policy-drift" as const } },
    {
      name: "moved producer tag",
      options: { tag: { object: { sha: "f".repeat(40), type: "commit" } } },
    },
    {
      name: "producer SHA prefix mismatch",
      options: { run: { head_branch: "release-publish/ffffffffffff-123" } },
    },
    {
      name: "malformed producer tag",
      options: { run: { head_branch: "release-publish/ffffffffffff-0" } },
    },
    {
      name: "wrong producer workflow path",
      options: { run: { path: ".github/workflows/openclaw-release-publish.yml" } },
    },
  ])("rejects $name before focused artifact download", ({ options }) => {
    expect(resolveFocusedProducer(options).result.status).not.toBe(0);
  });

  it.each([
    {
      name: "moved producer tag",
      options: { tag: { object: { sha: "f".repeat(40), type: "commit" } } },
    },
    { name: "rerun producer", options: { run: { run_attempt: 3 } } },
  ])("rejects $name after Docker approval before registry access", ({ options }) => {
    expect(resolveFocusedProducer({ ...options, boundary: "docker" }).result.status).not.toBe(0);
  });

  it("gates Docker registry access on post-approval focused evidence revalidation", () => {
    const docker = parse(
      readFileSync(".github/workflows/docker-release.yml", "utf8"),
    ) as ParsedWorkflow;
    const gate = docker.jobs?.publish;
    if (!gate) {
      throw new Error("Docker publication gate is missing");
    }

    expect(docker.jobs?.approve?.environment).toBe("docker-release");
    expect(gate.environment).toBeUndefined();
    expect(gate.needs).toContain("approve");
    expect(gate.permissions).toMatchObject({
      actions: "read",
      attestations: "read",
      contents: "read",
    });
    const names = (gate.steps ?? []).map((step) => step.name);
    const revalidation = names.indexOf(
      "Revalidate focused evidence producer after Docker approval",
    );
    const download = names.indexOf("Download focused release evidence after Docker approval");
    const verification = names.indexOf("Verify focused release evidence after Docker approval");
    const credentials = names.indexOf("Log in to GHCR");
    expect(revalidation).toBeGreaterThan(-1);
    expect(revalidation).toBeLessThan(download);
    expect(download).toBeLessThan(verification);
    expect(verification).toBeLessThan(credentials);
    const verifyStep = namedStep(
      docker,
      "publish",
      "Verify focused release evidence after Docker approval",
    );
    expect(verifyStep.run).toContain("verify-authorized-beta-focused-candidate.mjs");
    expect(verifyStep.run).not.toContain("--candidate-root .");
    expect(verifyStep.run?.indexOf("gh attestation verify")).toBeLessThan(
      verifyStep.run?.indexOf("verify-authorized-beta-focused-candidate.mjs") ?? -1,
    );
  });

  it("accepts skipped historical release-plan children without run identities", () => {
    const { result } = runFocusedValidatorLogProbe("flagged", true);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("authorized beta focused evidence verified");
  });

  it("creates evidence from a shallow checkout by executing the exact historical tooling", () => {
    const { artifactPath, candidateRoot, policy, result } = runFocusedValidatorLogProbe(
      "flagged",
      false,
      "create",
    );
    expect(result.status, result.stderr).toBe(0);
    const evidence = JSON.parse(
      readFileSync(artifactPath, "utf8"),
    ) as AuthorizedBetaFocusedEvidence;
    expect(evidence.candidate.sha).toBe(policy.candidateSha);
    expect(evidence.inventory.eligibilityPlanDigest).toBe(policy.eligibilityPlanDigest);
    expect(git(candidateRoot, ["worktree", "list", "--porcelain"])).not.toContain(
      "authorized-beta-focused-tooling-",
    );
  });

  it.each([
    { outcome: "legacy" as const, description: "retries once for the exact legacy gh flag error" },
    {
      outcome: "unrelated" as const,
      description: "propagates unrelated gh errors without retrying",
    },
  ])("$description", ({ outcome }) => {
    const { calls, policy, result } = runFocusedValidatorLogProbe(outcome);
    const ciLogArgs = [
      "api",
      `repos/openclaw/openclaw/actions/jobs/${policy.focusedProof.ciTargetLogJobId}/logs`,
    ];
    const pluginLogArgs = [
      "api",
      `repos/openclaw/openclaw/actions/jobs/${policy.focusedProof.pluginTargetLogJobId}/logs`,
    ];
    const flaggedCiLogArgs = [...ciLogArgs, "--allow-escape-sequences"];
    const flaggedPluginLogArgs = [...pluginLogArgs, "--allow-escape-sequences"];

    if (outcome === "unrelated") {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("error: unknown flag: --allow-escape-sequences");
      expect(calls).toEqual([flaggedCiLogArgs]);
      return;
    }

    expect(result.stderr).toBe(
      outcome === "legacy"
        ? "unknown flag: --allow-escape-sequences\r\n\r\nUsage: gh api <endpoint> [flags]\r\n"
        : "",
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(
      `authorized beta focused evidence verified for ${policy.releaseTag} at ${policy.candidateSha}\n`,
    );
    expect(calls).toEqual(
      outcome === "legacy"
        ? [flaggedCiLogArgs, ciLogArgs, flaggedPluginLogArgs]
        : [flaggedCiLogArgs, flaggedPluginLogArgs],
    );
  });

  it("binds the raw parent, reviewed tree, diff, and published projection in a shallow partial checkout", () => {
    const { policy, root } = fixturePolicy();
    git(root, ["config", "uploadpack.allowFilter", "true"]);
    const clone = join(tempDirs.make("authorized-beta-partial-"), "clone");
    git(root, ["clone", "--depth=1", "--filter=blob:none", pathToFileURL(root).href, clone]);
    expect(git(clone, ["rev-list", "--count", "HEAD"])).toBe("1");
    policy.reviewedHeadSha = git(root, [
      "commit-tree",
      policy.candidateTreeSha,
      "-p",
      policy.candidateSha,
      "-m",
      "reviewed",
    ]);
    git(root, ["update-ref", "refs/heads/reviewed", policy.reviewedHeadSha]);
    const packets = join(root, "packets");
    const traceBefore = process.env.GIT_TRACE_PACKET;
    process.env.GIT_TRACE_PACKET = packets;
    try {
      expect(() => assertAuthorizedBetaFocusedCandidate(policy, clone)).not.toThrow();
    } finally {
      if (traceBefore === undefined) {
        delete process.env.GIT_TRACE_PACKET;
      } else {
        process.env.GIT_TRACE_PACKET = traceBefore;
      }
    }
    expect(readFileSync(packets, "utf8")).toMatch(/fetch> have /u);
    expect(git(clone, ["rev-list", "--count", "HEAD"])).toBe("1");
    expect(git(clone, ["rev-list", "--count", policy.baseCandidateSha])).toBe("1");
    expect(git(clone, ["rev-list", "--count", policy.reviewedHeadSha])).toBe("1");
    expect(() =>
      assertAuthorizedBetaFocusedCandidate(
        { ...policy, baseCandidateSha: policy.reviewedHeadSha },
        clone,
      ),
    ).toThrow("candidate must be the direct child of the frozen base candidate");
    const changedPath = policy.changedPaths[0];
    if (!changedPath) {
      throw new Error("fixture policy must include one changed path");
    }
    expect(() => assertAuthorizedBetaFocusedCandidate(policy, root)).not.toThrow();
    expect(() =>
      assertAuthorizedBetaFocusedCandidate(
        {
          ...policy,
          changedPaths: [{ ...changedPath, added: 2 }],
        },
        root,
      ),
    ).toThrow("candidate diff does not match authorized path");
  });

  it("verifies the policy candidate when the release checkout has diverged", () => {
    const { policy, root } = fixturePolicy();
    git(root, ["checkout", "--quiet", "--detach", policy.baseCandidateSha]);
    writeFileSync(join(root, "published.txt"), "divergent release\n");
    const releaseSha = commit(root, "divergent release");
    const ancestry = spawnSync(
      "git",
      ["merge-base", "--is-ancestor", policy.candidateSha, releaseSha],
      { cwd: root },
    );
    expect(ancestry.status).toBe(1);

    const staged = stageCandidateVerifier(policy);
    const checkoutHookMarker = join(root, "checkout-hook-ran");
    writeFileSync(
      join(root, ".git", "hooks", "post-checkout"),
      `#!/bin/sh\n: > ${JSON.stringify(checkoutHookMarker)}\n`,
      { mode: 0o755 },
    );
    const producerSha = "a".repeat(40);
    const verifierArgs = [
      "--artifact",
      join(root, "evidence.json"),
      "--producer-run-id",
      "123",
      "--producer-run-attempt",
      "1",
      "--producer-workflow-full-ref",
      "refs/tags/release-publish/aaaaaaaaaaaa-1",
      "--producer-workflow-sha",
      producerSha,
    ];
    const direct = spawnSync(
      process.execPath,
      [staged.validatorPath, "verify", "--candidate-root", root, ...verifierArgs],
      { encoding: "utf8" },
    );
    expect(direct.status).toBe(1);
    expect(direct.stderr).toContain(
      `candidate checkout must be ${policy.candidateSha}, got ${releaseSha}`,
    );

    const originalWorktrees = git(root, ["worktree", "list", "--porcelain"]);
    const stagedResult = runCandidateVerifier({
      helperPath: staged.helperPath,
      policyPath: staged.policyPath,
      repositoryRoot: root,
      validatorPath: staged.fixtureValidatorPath,
      verifierArgs,
    });
    expect(stagedResult.status).toBe(0);
    const invocation = JSON.parse(readFileSync(staged.markerPath, "utf8")) as {
      args: string[];
      candidateRoot: string;
      entries: string[];
    };
    expect(invocation.args).toEqual([
      "verify",
      "--candidate-root",
      invocation.candidateRoot,
      ...verifierArgs,
    ]);
    expect(invocation.entries).toEqual([".git"]);
    expect(existsSync(checkoutHookMarker)).toBe(false);
    expect(existsSync(invocation.candidateRoot)).toBe(false);
    expect(git(root, ["worktree", "list", "--porcelain"])).toBe(originalWorktrees);
    expect(git(root, ["rev-parse", "HEAD"])).toBe(releaseSha);
  });

  it.each([
    {
      name: "short candidate",
      policy: {
        schema: "openclaw.authorized-beta-focused-policy.v1",
        mode: "authorized-beta-focused-v1",
        candidateSha: "abc",
      },
    },
  ])("rejects $name before touching the repository or verifier", ({ policy }) => {
    const trustedRoot = tempDirs.make("authorized-beta-focused-invalid-");
    const policyPath = join(trustedRoot, "authorized-beta-focused-policy.json");
    writeFileSync(policyPath, JSON.stringify(policy));
    const result = runCandidateVerifier({
      policyPath,
      repositoryRoot: join(trustedRoot, "missing-repository"),
      validatorPath: join(trustedRoot, "missing-verifier.mjs"),
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("invalid trusted focused evidence policy");
    expect(result.stderr).not.toContain("missing-repository");
  });

  it("rejects a policy that is not adjacent to the trusted verifier", () => {
    const { policy, root } = fixturePolicy();
    const staged = stageCandidateVerifier(policy);
    const otherRoot = tempDirs.make("authorized-beta-focused-other-policy-");
    const policyPath = join(otherRoot, "authorized-beta-focused-policy.json");
    writeFileSync(policyPath, JSON.stringify(policy));
    const result = runCandidateVerifier({
      policyPath,
      repositoryRoot: root,
      validatorPath: staged.fixtureValidatorPath,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("trusted validator's adjacent policy");
    expect(existsSync(staged.markerPath)).toBe(false);
  });

  it("rejects an unavailable policy candidate without invoking the verifier", () => {
    const { policy, root } = fixturePolicy();
    git(root, ["remote", "add", "origin", root]);
    const staged = stageCandidateVerifier({ ...policy, candidateSha: "f".repeat(40) });
    const originalWorktrees = git(root, ["worktree", "list", "--porcelain"]);
    const result = runCandidateVerifier({
      policyPath: staged.policyPath,
      repositoryRoot: root,
      validatorPath: staged.fixtureValidatorPath,
    });
    expect(result.status).toBe(1);
    expect(existsSync(staged.markerPath)).toBe(false);
    expect(git(root, ["worktree", "list", "--porcelain"])).toBe(originalWorktrees);
  });

  it("fetches only the exact policy candidate when the release clone does not contain it", () => {
    const { policy, root } = fixturePolicy();
    git(root, ["checkout", "--quiet", "--detach", policy.baseCandidateSha]);
    writeFileSync(join(root, "published.txt"), "divergent release\n");
    const releaseSha = commit(root, "divergent release");
    git(root, ["branch", "release-candidate", releaseSha]);
    const releaseRoot = tempDirs.make("authorized-beta-focused-release-clone-");
    execFileSync("git", [
      "clone",
      "--quiet",
      "--no-local",
      "--depth",
      "1",
      "--branch",
      "release-candidate",
      root,
      releaseRoot,
    ]);
    expect(
      spawnSync("git", ["cat-file", "-e", `${policy.candidateSha}^{commit}`], {
        cwd: releaseRoot,
      }).status,
    ).not.toBe(0);

    const staged = stageCandidateVerifier(policy);
    const originalWorktrees = git(releaseRoot, ["worktree", "list", "--porcelain"]);
    const result = runCandidateVerifier({
      policyPath: staged.policyPath,
      repositoryRoot: releaseRoot,
      validatorPath: staged.fixtureValidatorPath,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(staged.markerPath)).toBe(true);
    expect(git(releaseRoot, ["rev-list", "--count", policy.candidateSha])).toBe("1");
    expect(git(releaseRoot, ["rev-list", "--count", policy.baseCandidateSha])).toBe("1");
    expect(git(releaseRoot, ["rev-parse", "HEAD"])).toBe(releaseSha);
    expect(git(releaseRoot, ["worktree", "list", "--porcelain"])).toBe(originalWorktrees);
  });

  it("rejects candidate-root overrides before staging a trusted candidate", () => {
    const { policy, root } = fixturePolicy();
    const staged = stageCandidateVerifier(policy);
    const originalWorktrees = git(root, ["worktree", "list", "--porcelain"]);
    const result = runCandidateVerifier({
      policyPath: staged.policyPath,
      repositoryRoot: root,
      validatorPath: staged.fixtureValidatorPath,
      verifierArgs: ["--candidate-root", root],
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("invalid focused evidence verifier option: --candidate-root");
    expect(existsSync(staged.markerPath)).toBe(false);
    expect(git(root, ["worktree", "list", "--porcelain"])).toBe(originalWorktrees);
  });

  it("removes and prunes the candidate worktree when trusted verification fails", () => {
    const { policy, root } = fixturePolicy();
    const staged = stageCandidateVerifier(policy, true);
    const originalWorktrees = git(root, ["worktree", "list", "--porcelain"]);
    const result = runCandidateVerifier({
      policyPath: staged.policyPath,
      repositoryRoot: root,
      validatorPath: staged.fixtureValidatorPath,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("trusted fixture verifier rejected evidence");
    const invocation = JSON.parse(readFileSync(staged.markerPath, "utf8")) as {
      candidateRoot: string;
    };
    expect(existsSync(invocation.candidateRoot)).toBe(false);
    expect(git(root, ["worktree", "list", "--porcelain"])).toBe(originalWorktrees);
  });

  it("hashes sorted unique package inventories and rejects duplicates", () => {
    expect(digestAuthorizedPackageNames(["b", "a"])).toBe(
      createHash("sha256").update("a\nb\n").digest("hex"),
    );
    expect(() => digestAuthorizedPackageNames(["a", "a"])).toThrow(
      "package inventory contains duplicate names",
    );
  });

  it("derives the eligibility digest from the canonical full release plan", async () => {
    const plan = JSON.parse(
      readFileSync("test/fixtures/release-plan-v1.source.json", "utf8"),
    ) as unknown;
    const lock = JSON.parse(
      readFileSync("test/fixtures/release-plan-lock-v1.compatibility.json", "utf8"),
    ) as { digest: string };
    await expect(assertAuthorizedEligibilityPlanDigest(plan, lock.digest)).resolves.toBe(
      lock.digest,
    );
    await expect(
      assertAuthorizedEligibilityPlanDigest(plan, `sha256:${"0".repeat(64)}`),
    ).rejects.toThrow("authorized eligibility plan digest mismatch");
  });

  it("accepts the exact artifact shape and rejects inventory drift", () => {
    const policy = readAuthorizedBetaFocusedPolicy();
    const producer: AuthorizedBetaFocusedProducerIdentity = {
      repository: "openclaw/openclaw",
      runId: "123",
      runAttempt: 1,
      workflowPath: ".github/workflows/authorized-beta-focused-validation.yml",
      workflowFullRef: "refs/tags/release-publish/aaaaaaaaaaaa-1",
      workflowRef: "release-publish/aaaaaaaaaaaa-1",
      workflowSha: "a".repeat(40),
    };
    const expectedInventory = {
      eligibilityPlanDigest: policy.eligibilityPlanDigest,
      ...policy.inventory,
    };
    const evidence = focusedEvidence(policy, producer);
    expect(() =>
      validateAuthorizedBetaFocusedArtifactShape(evidence, policy, producer, expectedInventory),
    ).not.toThrow();
    expect(() =>
      validateAuthorizedBetaFocusedArtifactShape(
        {
          ...evidence,
          inventory: { ...evidence.inventory, npmCount: 92 },
        },
        policy,
        producer,
        expectedInventory,
      ),
    ).toThrow("focused evidence inventory");
  });

  it("wires a no-input attested producer and explicit parent/child evidence mode", () => {
    const producer = parse(
      readFileSync(".github/workflows/authorized-beta-focused-validation.yml", "utf8"),
    ) as ParsedWorkflow;
    expect(producer.on.workflow_dispatch).toBeNull();
    expect(producer.permissions).toMatchObject({
      actions: "read",
      attestations: "write",
      contents: "read",
      "id-token": "write",
    });
    const producerSource = readFileSync(
      ".github/workflows/authorized-beta-focused-validation.yml",
      "utf8",
    );
    expect(producerSource).toContain("3fbe94065c2b94f4c08acb6742a69938bf408d94");
    expect(producerSource).toContain("actions/attest@");
    for (const checkout of ["Checkout trusted tooling", "Checkout frozen candidate"]) {
      expect(namedStep(producer, "validate", checkout).with?.["fetch-depth"]).toBe(1);
    }

    const workflows = new Map<string, ParsedWorkflow>();
    for (const path of [
      ".github/workflows/openclaw-release-publish.yml",
      ".github/workflows/openclaw-npm-release.yml",
    ]) {
      const workflow = parse(readFileSync(path, "utf8")) as ParsedWorkflow;
      workflows.set(path, workflow);
      const inputs = workflow.on.workflow_dispatch?.inputs;
      expect(inputs).toBeDefined();
      if (!inputs) {
        throw new Error(`workflow inputs missing: ${path}`);
      }
      const evidenceMode = inputs.release_evidence_mode;
      if (!evidenceMode) {
        throw new Error(`release evidence mode input missing: ${path}`);
      }
      expect(evidenceMode.options).toEqual([
        "full-release-validation",
        "authorized-beta-focused-v1",
      ]);
      expect(inputs.focused_release_evidence_run_id).toBeDefined();
      expect(inputs.focused_release_evidence_run_attempt).toBeDefined();
      const source = readFileSync(path, "utf8");
      expect(source).toContain("Verify focused release evidence");
      expect(source).toContain("gh attestation verify");
      const signerSha = path.endsWith("openclaw-release-publish.yml")
        ? "PRODUCER_WORKFLOW_SHA"
        : "WORKFLOW_SHA";
      expect(source).toContain(`--signer-digest "\${${signerSha}}"`);
      expect(source).toContain(`--source-digest "\${${signerSha}}"`);
      expect(source).toContain("validate-authorized-beta-focused-evidence.mts");
      expect(source).toContain("inputs.release_evidence_mode == 'full-release-validation'");
      expect(source).toContain("validate-full-release-validation-evidence.mjs");
    }
    const parentSource = readFileSync("scripts/lib/release-publish-children.sh", "utf8");
    expect(parentSource).toContain('proof_label="authorized beta focused validation"');
    expect(parentSource).toContain('proof_run_id="${FOCUSED_RELEASE_EVIDENCE_RUN_ID}"');
    expect(parentSource).toContain(
      "${process.env.RELEASE_VALIDATION_LABEL}: https://github.com/${process.env.RELEASE_REPO}/actions/runs/${process.env.RELEASE_VALIDATION_RUN_ID}",
    );
    const parentWorkflow = workflows.get(".github/workflows/openclaw-release-publish.yml");
    const npmWorkflow = workflows.get(".github/workflows/openclaw-npm-release.yml");
    if (!parentWorkflow || !npmWorkflow) {
      throw new Error("release workflows missing");
    }
    const toolingCheckout = namedStep(
      parentWorkflow,
      "resolve_release_target",
      "Checkout trusted release validation tooling",
    );
    expect(toolingCheckout.with).toMatchObject({
      ref: "${{ github.workflow_sha }}",
      path: ".release-validation-tooling",
      "persist-credentials": false,
    });
    expect(toolingCheckout.with).not.toHaveProperty("sparse-checkout");
    const resolveSteps = parentWorkflow.jobs?.resolve_release_target?.steps ?? [];
    const resolveStepNames = resolveSteps.map((step) => step.name);
    expect(resolveStepNames).not.toContain("Install focused release verifier dependency");
    expect(parentWorkflow.jobs?.resolve_release_target?.outputs).toMatchObject({
      focused_release_evidence_workflow_full_ref:
        "${{ steps.focused_run.outputs.workflow_full_ref }}",
      focused_release_evidence_workflow_sha: "${{ steps.focused_run.outputs.workflow_sha }}",
    });
    for (const [jobName, stepName] of [
      ["resolve_release_target", "Verify focused release evidence"],
      ["publish", "Verify focused release evidence after approval"],
    ] as const) {
      const verifyStep = namedStep(parentWorkflow, jobName, stepName);
      const outputPrefix =
        jobName === "publish"
          ? "needs.resolve_release_target.outputs.focused_release_evidence_"
          : "steps.focused_run.outputs.";
      expect(verifyStep.env).toMatchObject({
        PRODUCER_WORKFLOW_FULL_REF: `\${{ ${outputPrefix}workflow_full_ref }}`,
        PRODUCER_WORKFLOW_SHA: `\${{ ${outputPrefix}workflow_sha }}`,
      });
      expect(verifyStep.run).toContain('--source-ref "${PRODUCER_WORKFLOW_FULL_REF}"');
      expect(verifyStep.run).toContain(
        '--producer-workflow-full-ref "${PRODUCER_WORKFLOW_FULL_REF}"',
      );
      expect(verifyStep.run).toContain('--producer-workflow-sha "${PRODUCER_WORKFLOW_SHA}"');
      expect(verifyStep.run).toContain("verify-authorized-beta-focused-candidate.mjs");
      expect(verifyStep.run).toContain("--repository-root .");
      expect(verifyStep.run).not.toContain("--candidate-root .");
      expect(verifyStep.run?.indexOf("gh attestation verify")).toBeLessThan(
        verifyStep.run?.indexOf("verify-authorized-beta-focused-candidate.mjs") ?? -1,
      );
    }
    const publishSteps = parentWorkflow.jobs?.publish?.steps ?? [];
    const publishStepNames = publishSteps.map((step) => step.name);
    expect(publishStepNames.indexOf("Verify focused release evidence after approval")).toBeLessThan(
      publishStepNames.indexOf("Setup Node environment"),
    );
    const npmSteps = npmWorkflow.jobs?.publish_openclaw_npm?.steps ?? [];
    const npmStepNames = npmSteps.map((step) => step.name);
    expect(npmStepNames.indexOf("Setup Node environment")).toBeLessThan(
      npmStepNames.indexOf("Verify focused release evidence"),
    );
    const validatorSource = readFileSync(
      "scripts/validate-authorized-beta-focused-evidence.mts",
      "utf8",
    );
    expect(validatorSource).toContain('"--intent",');
    expect(validatorSource).toContain('"--tooling-sha",');
    expect(validatorSource).toContain("policy.historicalToolingSha");
    expect(validatorSource).toContain("policy.historicalToolingRef");
    expect(validatorSource).toContain("assertAuthorizedEligibilityPlanDigest(");
  });
});
