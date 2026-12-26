import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it } from "vitest";
import { parse } from "yaml";
import {
  createOxlintShards,
  filterOxlintShards,
  parseShardRunnerArgs,
  resolveOxlintShardConcurrency,
} from "../../scripts/run-oxlint-shards.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const workflowPath = ".github/workflows/openclaw-npm-release.yml";
const publisherRef = "refs/tags/release-publish/bbbbbbbbbbbb-123";
const preflightWorkflowPath = ".github/workflows/openclaw-npm-preflight.yml";
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

type Step = {
  env?: Record<string, string>;
  if?: string;
  name?: string;
  run?: string;
  with?: Record<string, string>;
};
type Job = {
  name?: string;
  if?: string;
  needs?: string[];
  outputs?: Record<string, string>;
  strategy?: { "fail-fast"?: boolean; "max-parallel"?: number; matrix?: { stage?: string[] } };
  steps?: Step[];
  uses?: string;
  with?: Record<string, unknown>;
};
type AdmissionOptions = {
  candidate?: string;
  npmDistTag?: string;
  tag?: string;
  remoteSha?: string;
};
type Workflow = {
  on?: {
    workflow_dispatch?: {
      inputs?: Record<
        string,
        { default?: string | boolean; description?: string; required?: boolean; type?: string }
      >;
    };
  };
  jobs?: Record<string, Job>;
};

const workflow = (path = workflowPath) => parse(readFileSync(path, "utf8")) as Workflow;

const release = workflow();
const preflight = workflow(preflightWorkflowPath);
const publishJob = release.jobs?.publish_openclaw_npm;
const sourceStep = (name: string) => step(preflight.jobs?.check_openclaw_npm_stage, name);
const publishingStep = (name: string) => step(publishJob, name);

function step(job: Job | undefined, name: string): Step {
  const found = job?.steps?.find((item) => item.name === name);
  return expectDefined(found, name);
}

function expectText(source: string | undefined, included: string[], excluded: string[] = []) {
  included.forEach((text) => expect(source).toContain(text));
  excluded.forEach((text) => expect(source).not.toContain(text));
}
const inputRef = (name: string) => `\${{ inputs.${name} }}`;

function runPluginCompatibilityGate(options: { hasScript: boolean; relationship: string }) {
  const root = tempDirs.make("openclaw-npm-plugin-compat-");
  const binDir = join(root, "bin");
  const invocationPath = join(root, "pnpm-invocation.txt");
  const apiPath = join(root, "gh-invocation.txt");
  mkdirSync(binDir);
  const scripts = options.hasScript ? { "plugins:boundary-report:ci": "node check.mjs" } : {};
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts }));
  for (const [name, script] of [
    ["git", `printf '%040d\\n' 0\n`],
    ["gh", `printf '%s\\n' "$*" > ${JSON.stringify(apiPath)}\nprintf '%s\\n' "$RELATIONSHIP"\n`],
    ["pnpm", `printf '%s\\n' "$*" > ${JSON.stringify(invocationPath)}\n`],
  ] as const) {
    writeFileSync(join(binDir, name), `#!/usr/bin/env bash\n${script}`, { mode: 0o755 });
  }
  const gate = sourceStep("Enforce plugin compatibility release readiness");
  const result = spawnSync("bash", ["--noprofile", "--norc", "-c", gate.run ?? ""], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_REPOSITORY: "openclaw/openclaw",
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      RELATIONSHIP: options.relationship,
    },
  });
  const invocation = existsSync(invocationPath)
    ? readFileSync(invocationPath, "utf8").trim()
    : null;
  const apiInvocation = existsSync(apiPath) ? readFileSync(apiPath, "utf8").trim() : null;
  return { apiInvocation, invocation, result };
}

it.each([
  { RELEASE_TAG: "v2026.9.1-alpha.1", RELEASE_NPM_DIST_TAG: "alpha" },
  { RELEASE_NPM_DIST_TAG: "alpha" },
  { GITHUB_REF: "refs/heads/tideclaw/alpha/2026-09-25-1200Z" },
])("rejects retired alpha at npm publication and preflight boundaries: %j", (overrides) => {
  for (const [path, job, name] of [
    [workflowPath, "publish_openclaw_npm", "Validate tag input format"],
    [preflightWorkflowPath, "validate_npm_request", "Validate release ref input format"],
  ] as const) {
    const env = {
      ...process.env,
      RELEASE_TAG: "v2026.9.1",
      RELEASE_NPM_DIST_TAG: "latest",
      PREFLIGHT_ONLY: "true",
      ...overrides,
    };
    const result = spawnSync("bash", ["-c", step(workflow(path).jobs?.[job], name).run ?? ""], {
      encoding: "utf8",
      env: { ...env, RELEASE_REF: env.RELEASE_TAG },
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("Alpha releases are retired;");
  }
});

it("rejects a SHA-resolved alpha package before npm source preflight", () => {
  const root = tempDirs.make("npm-alpha-source-");
  const scripts = join(root, ".release-harness", "scripts");
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "2026.9.1-alpha.1" }));
  writeFileSync(join(scripts, "package-source-preflight.mjs"), "process.exit(0);\n");
  const run = sourceStep("Validate npm package source metadata").run;
  const result = spawnSync("bash", ["-c", run ?? ""], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, GITHUB_WORKSPACE: root, RELEASE_REF: "a".repeat(40) },
  });
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toContain("Alpha releases are retired;");
});

it("bounds every git fetch operation", () => {
  const source = [workflowPath, preflightWorkflowPath]
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
  const gitFetchLines = source
    .split("\n")
    .filter((line) => /\bgit(?: -C (?:"[^"]+"|\S+))? fetch\b/u.test(line));
  expect(gitFetchLines.length).toBeGreaterThan(0);
  expect(
    gitFetchLines.every((line) => line.includes("timeout --signal=TERM --kill-after=10s 120s")),
  ).toBe(true);
});

it("serializes source-check oxlint shards on the delivered 32-class host", () => {
  const env = { ...sourceStep("Check source, test types, and architecture").env, CI: "true" };
  expect(
    resolveOxlintShardConcurrency({
      env,
      platform: "linux",
      hostResources: { logicalCpuCount: 8, totalMemoryBytes: 31 * 1024 ** 3 },
    }),
  ).toBe(1);
});

it("routes source history through the trusted ancestry owner", () => {
  const sourceAncestry = sourceStep("Establish source ancestry with main");
  const sourceCheck = sourceStep("Check source, test types, and architecture");
  const pluginCompatibility = sourceStep("Enforce plugin compatibility release readiness");
  const trustedCheckout = sourceStep("Checkout trusted package source preflight");
  const metadata = step(preflight.jobs?.check_dependencies_npm, "Validate release metadata").run;

  expect(trustedCheckout.with?.["sparse-checkout"]).toContain(".github/actions/git-owner");
  expect(sourceAncestry.env).toMatchObject({
    RELEASE_ANCESTRY_MODE: "merge-base",
    RELEASE_ANCESTRY_SOURCE_REF:
      "${{ inputs.release_candidate_branch != '' && format('refs/heads/{0}', inputs.release_candidate_branch) || '' }}",
    RELEASE_ANCESTRY_TARGET_REF: "refs/heads/main",
  });
  expect(sourceAncestry.env).not.toHaveProperty("RELEASE_ANCESTRY_TOTAL_SECONDS");
  expectText(sourceAncestry.run, [
    "python3 -I -S .release-harness/.github/actions/git-owner/owner.py",
    "--policy .release-harness/.github/actions/git-owner/release-ancestry.py",
  ]);
  expectText(sourceCheck.run, [
    'mv .release-harness "$harness_root"',
    "trap restore_harness EXIT",
    "pnpm check --include-test-types --include-architecture",
    'mv "$harness_root" .release-harness',
  ]);
  expectText(pluginCompatibility.run, [
    '.scripts["plugins:boundary-report:ci"]',
    "38ba27834dd3f98c19d5833e0598dfef3abb7587",
    "Target is not proven to predate",
    "Frozen target predates",
    "pnpm plugins:boundary-report:ci",
  ]);
  expectText(metadata, [
    "--filter=tree:0 --unshallow origin",
    '"$RELEASE_SHA" "+refs/tags/v*:refs/tags/v*"',
  ]);
  const sourceSteps = preflight.jobs?.check_openclaw_npm_stage?.steps ?? [];
  expect(sourceSteps.indexOf(trustedCheckout)).toBeLessThan(sourceSteps.indexOf(sourceAncestry));
  const prefetch = sourceStep("Prefetch historical sources for extended-stable guards");
  expect(prefetch.if).toBe(
    "${{ matrix.stage == 'guards' && inputs.npm_dist_tag == 'extended-stable' }}",
  );
  expect(sourceSteps.indexOf(sourceAncestry)).toBeLessThan(sourceSteps.indexOf(prefetch));
  expect(sourceSteps.indexOf(prefetch)).toBeLessThan(sourceSteps.indexOf(sourceCheck));
  expect(sourceSteps.indexOf(sourceCheck)).toBeLessThan(sourceSteps.indexOf(pluginCompatibility));
});

it("checks release-tool locks from the trusted tooling checkout", () => {
  const job = preflight.jobs?.check_dependencies_npm;
  const checkout = step(job, "Checkout trusted Plugin SDK API tooling");
  const evidence = step(job, "Generate dependency release evidence");

  expect(checkout.with?.ref).toBe("${{ github.workflow_sha }}");
  expect(checkout.with?.["sparse-checkout"]?.split(/\s+/u)).toContain(".github/release");
  expectText(evidence.run, [
    '"$tooling_dir/scripts/generate-dependency-release-evidence.mts"',
    '--root "$GITHUB_WORKSPACE"',
  ]);
});

it.each([
  [true, "ahead", 0, "plugins:boundary-report:ci"],
  [false, "behind", 0, null],
  [false, "ahead", 1, null],
] as const)(
  "enforces plugin compatibility: script=%s ancestry=%s",
  (hasScript, relationship, status, invocation) => {
    const run = runPluginCompatibilityGate({ hasScript, relationship });
    expect(run.result.status, run.result.stderr).toBe(status);
    expect(run.invocation).toBe(invocation);
    expect(run.apiInvocation !== null).toBe(!hasScript);
    if (relationship === "behind") {
      expect(run.result.stdout).toContain("Frozen target predates");
    }
    if (status === 1) {
      expect(run.result.stderr).toContain("not proven to predate");
    }
  },
);

it("binds intentional Plugin SDK release changes to the reported digest", () => {
  const qualification = preflight.jobs?.check_sdk_npm;
  const preflightDiff = step(qualification, "Verify Plugin SDK API changes");
  const publishProvenance = publishingStep("Verify prepared tarball provenance");
  const trustedToolingCheckout = step(qualification, "Checkout trusted Plugin SDK API tooling");
  const publishProvenanceRun = expectDefined(publishProvenance.run, "tarball provenance script");
  const mismatch = "Prepared Plugin SDK API evidence does not match its immutable artifact";
  const registryRead = 'npm view "openclaw@${RELEASE_NPM_DIST_TAG}" version';
  expect(preflightDiff.env?.PLUGIN_SDK_API_ACKNOWLEDGEMENT).toBeUndefined();
  expect(publishProvenance.env?.PLUGIN_SDK_API_ACKNOWLEDGEMENT).toBe(
    inputRef("plugin_sdk_api_acknowledgement"),
  );
  expect(trustedToolingCheckout.with?.ref).toBe("${{ github.workflow_sha }}");
  expectText(
    preflightDiff.run,
    [
      "['view', 'openclaw', 'dist-tags', '--json']",
      "resolveNpmPreflightSdkSelectors",
      '--bases-json "$bases_json"',
      '--evidence "${GITHUB_WORKSPACE}/.artifacts/npm-sdk-proof/plugin-sdk-api-release-evidence.json"',
      'git -C "$tooling_dir" status --porcelain',
      'cd "$tooling_dir"',
      "pnpm install --frozen-lockfile --ignore-scripts --filter openclaw",
      'pnpm run plugin-sdk:api:diff -- "${diff_args[@]}"',
    ],
    [
      "--require-acknowledgement",
      "--acknowledge",
      'pkg.scripts?.["plugin-sdk:api:diff"]',
      'pnpm --dir "$tooling_dir"',
    ],
  );
  expectText(
    publishProvenanceRun,
    [
      '--acknowledge "$PLUGIN_SDK_API_ACKNOWLEDGEMENT"',
      '--npm-dist-tag "$RELEASE_NPM_DIST_TAG"',
      registryRead,
      mismatch,
      'git -C trusted-workflow rev-parse --verify "refs/tags/${current_selector_ref}^{commit}"',
      '--current-selector-ref "$current_selector_ref"',
      '--current-selector-sha "$current_selector_sha"',
      '--workflow-sha "$PREFLIGHT_WORKFLOW_SHA"',
    ],
    ["git fetch"],
  );
  expect(publishingStep("Download prepared npm tarball").run).toContain(
    '"plugin-sdk-api-release-diff-${PREFLIGHT_RUN_ID}-${PREFLIGHT_RUN_ATTEMPT}"',
  );
  expect(publishProvenanceRun.indexOf(mismatch)).toBeLessThan(
    publishProvenanceRun.indexOf(registryRead),
  );
  expect(publishingStep("Verify preflight run metadata").run).toContain(
    '"$preflight_head_branch" == "$EXPECTED_EXTENDED_STABLE_BRANCH"',
  );
  expect(publishingStep("Verify preflight run metadata").run).toContain(
    '"$extended_stable_preflight" != "true"',
  );
});

it("threads an explicit, default-off extended-stable bypass through every policy gate", () => {
  const input = release.on?.workflow_dispatch?.inputs?.bypass_extended_stable_guard;
  expect(input).toMatchObject({ default: false, type: "boolean" });

  const policySteps = [
    sourceStep("Validate npm release request"),
    step(preflight.jobs?.prepare_openclaw_npm, "Validate npm release request"),
    step(release.jobs?.validate_publish_request, "Validate npm release request"),
    publishingStep("Recheck npm release request"),
    publishingStep("Publish"),
  ];
  for (const policyStep of policySteps) {
    expect(policyStep.env?.BYPASS_EXTENDED_STABLE_GUARD).toBe(
      inputRef("bypass_extended_stable_guard"),
    );
  }
  const trustedRef = step(
    release.jobs?.validate_publish_request,
    "Require trusted workflow ref for publish",
  );
  expect(trustedRef.env?.BYPASS_EXTENDED_STABLE_GUARD).toBeUndefined();
  expect(trustedRef.run).not.toContain("BYPASS_EXTENDED_STABLE_GUARD");
});

it.each<[string, string, AdmissionOptions, number]>([
  ["main recovery", "refs/heads/main", {}, 1],
  ["protected publisher", publisherRef, {}, 0],
  ["feature branch", "refs/heads/feature/recovery", {}, 1],
  ["release branch with candidate override", "refs/heads/release/2026.8.1", {}, 1],
  ["Tideclaw branch", "refs/heads/tideclaw/alpha/2026-09-25-1200Z", {}, 1],
  ["extended-stable branch", "refs/heads/extended-stable/2026.8.33", {}, 1],
  ["ordinary tag", "refs/tags/v2026.8.34", {}, 1],
  ["wrong candidate month", publisherRef, { candidate: "extended-stable/2026.7.33" }, 1],
  ["noncanonical candidate branch", publisherRef, { candidate: "extended-stable/2026.8.34" }, 1],
  ["latest selector", publisherRef, { npmDistTag: "latest" }, 1],
  ["beta selector", publisherRef, { npmDistTag: "beta" }, 1],
  ["correction suffix", publisherRef, { tag: "v2026.8.34-1" }, 1],
  ["non-tag candidate", publisherRef, { tag: "a".repeat(40) }, 1],
  ["wrong protected SHA prefix", "refs/tags/release-publish/aaaaaaaaaaaa-123", {}, 1],
  ["moved protected tag", publisherRef, { remoteSha: "c".repeat(40) }, 1],
])(
  "checks the actual publication admission shell for %s",
  (_label, workflowRef, { candidate, npmDistTag, tag, remoteSha }, status) => {
    const guard = step(
      release.jobs?.validate_publish_request,
      "Require trusted workflow ref for publish",
    );
    const result = spawnSync(
      "bash",
      [
        "--noprofile",
        "--norc",
        "-c",
        `gh() { printf '%s\\n' "$REMOTE_WORKFLOW_SHA"; }\n${guard.run}`,
      ],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GITHUB_REPOSITORY: "openclaw/openclaw",
          RELEASE_TAG: tag ?? "v2026.8.34",
          RELEASE_NPM_DIST_TAG: npmDistTag ?? "extended-stable",
          RELEASE_CANDIDATE_BRANCH: candidate ?? "extended-stable/2026.8.33",
          WORKFLOW_REF: workflowRef,
          WORKFLOW_SHA: "b".repeat(40),
          REMOTE_WORKFLOW_SHA: remoteSha ?? "b".repeat(40),
        },
      },
    );
    expect(result.status, result.stderr).toBe(status);
  },
);

it("uses the trusted Full Validation evidence verifier", () => {
  const verifier = publishingStep("Checkout trusted validation verifier");
  expect(verifier.with).toMatchObject({
    ref: "${{ github.workflow_sha }}",
    path: "trusted-workflow",
  });

  const fullValidation = publishingStep("Verify full release validation evidence");
  expect(fullValidation.env).toMatchObject({
    TRUSTED_WORKFLOW_FULL_REF: "${{ github.ref }}",
    FULL_RELEASE_VALIDATION_RUN_ATTEMPT: inputRef("full_release_validation_run_attempt"),
  });
  expectText(fullValidation.run, [
    "actions/runs/${FULL_RELEASE_VALIDATION_RUN_ID}/attempts/${FULL_RELEASE_VALIDATION_RUN_ATTEMPT}",
    "trusted-workflow/scripts/validate-full-release-validation-evidence.mjs",
  ]);
});

it("requires and authenticates the plugin npm run before an extended-stable core publish", () => {
  const required = step(
    release.jobs?.validate_publish_request,
    "Require preflight artifact promotion on real publish",
  );
  expect(required.env?.PLUGIN_NPM_RUN_ID).toBe(inputRef("plugin_npm_run_id"));
  expect(required.run).toContain("Extended-stable publish requires plugin_npm_run_id");

  const verify = publishingStep("Verify plugin npm release run metadata");
  expect(verify.env).toMatchObject({
    RUN_KIND: "plugin",
    EXPECTED_ORCHESTRATOR_BRANCH:
      "${{ inputs.release_candidate_branch != '' && startsWith(github.ref, 'refs/tags/release-publish/') && github.ref_name || '' }}",
    EXPECTED_ORCHESTRATOR_SHA:
      "${{ inputs.release_candidate_branch != '' && startsWith(github.ref, 'refs/tags/release-publish/') && github.workflow_sha || '' }}",
  });
  expect(verify.run).toContain(
    "node trusted-workflow/scripts/openclaw-npm-extended-stable-release.mjs verify-run",
  );
});

it("reads stable carry notes from the pinned publisher with the frozen candidate as fallback", () => {
  const provenance = publishingStep("Verify prepared tarball provenance");
  expect(provenance.run).toContain("scripts/check-release-stable-carry.mts --fetch-history");
  expect(provenance.run).toContain(
    '"$current_selector_ref" trusted-workflow trusted-workflow "$GITHUB_WORKSPACE"',
  );
});

it("publishes only the tarball path verified from the preflight manifest", () => {
  const provenance = publishingStep("Verify prepared tarball provenance");
  const publishStep = publishingStep("Publish");
  expectText(provenance.run, [
    'ARTIFACT_TARBALL_PATH="preflight-tarball/$ARTIFACT_TARBALL_NAME"',
    'has("corePackageTarballs")',
    "CORE_PACKAGE_TARBALL_COUNT=0",
    'echo "tarball_path=$ARTIFACT_TARBALL_PATH"',
  ]);
  expect(publishStep.env).toMatchObject({
    PUBLISH_TARBALL_PATH: "${{ steps.preflight_provenance.outputs.tarball_path }}",
    PREFLIGHT_WORKFLOW_SHA: "${{ steps.preflight_run.outputs.head_sha }}",
    PREFLIGHT_RUN_ID: "${{ steps.preflight_run.outputs.run_id }}",
    PREFLIGHT_RUN_ATTEMPT: "${{ steps.preflight_run.outputs.run_attempt }}",
    FULL_RELEASE_VALIDATION_RUN_ID: inputRef("full_release_validation_run_id"),
    FULL_RELEASE_VALIDATION_RUN_ATTEMPT: inputRef("full_release_validation_run_attempt"),
  });
  expect(readFileSync(workflowPath, "utf8")).not.toContain(
    "find preflight-tarball -type f -name '*.tgz'",
  );
});

const sourceStages = ["guards", "types", "lint-core", "lint-extensions", "lintformat"];

function runSourceWorker(
  stage: string,
  help: string,
  probeStatus = 0,
  checkStatus = 0,
  selectors = true,
  legacyHost?: "roomy" | "constrained" | "tuned",
) {
  const root = tempDirs.make("npm-source-stage-");
  const bin = join(root, "bin");
  const trace = join(root, "trace");
  mkdirSync(bin);
  mkdirSync(join(root, ".release-harness"));
  mkdirSync(join(root, "temp"));
  mkdirSync(join(root, "scripts"));
  if (selectors) {
    writeFileSync(
      join(root, "scripts/run-oxlint-shards.mts"),
      readFileSync("scripts/run-oxlint-shards.mts"),
    );
  }
  if (legacyHost) {
    mkdirSync(join(root, "scripts/lib"));
    writeFileSync(
      join(root, "scripts/lib/local-check-runtime.mts"),
      `export function isConstrainedCiCheckHost(host) { return host.memoryCapacityBytes < 24 * 1024 ** 3; }`,
    );
    writeFileSync(
      join(root, "scripts/lib/process-memory.mts"),
      `export function readProcessMemoryCapacity() { return { capacityBytes: ${legacyHost === "constrained" ? 15 : 31} * 1024 ** 3 }; }`,
    );
  }
  writeFileSync(join(root, "help"), help);
  writeFileSync(
    join(bin, "pnpm"),
    `#!/usr/bin/env bash
set -euo pipefail
[[ ! -e .release-harness ]]
printf '%s\\n' "$*" >> "$TRACE"
if [[ "$*" == 'check --help' ]]; then
  cat help
  exit "$PROBE_STATUS"
fi
exit "$CHECK_STATUS"
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, "node"),
    `#!/usr/bin/env bash
set -euo pipefail
[[ ! -e .release-harness ]]
if [[ "$1" == --input-type=module ]]; then exec "$REAL_NODE" "$@"; fi
printf '%s\\n' "node $*" >> "$TRACE"
printf '%s\\n' "\${OPENCLAW_OXLINT_NPM_PREFLIGHT_CORE:-} \${GOMAXPROCS:-} \${GOMEMLIMIT:-}" > "$TRACE.limits"
exit "$CHECK_STATUS"
`,
    { mode: 0o755 },
  );
  const result = spawnSync(
    "bash",
    ["-c", sourceStep("Check source, test types, and architecture").run ?? ""],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        RUNNER_TEMP: join(root, "temp"),
        SOURCE_STAGE: stage,
        TRACE: trace,
        OPENCLAW_OXLINT_NPM_PREFLIGHT_CORE: "",
        REAL_NODE: process.execPath,
        GOMAXPROCS: !legacyHost || legacyHost === "tuned" ? "1" : "",
        GOMEMLIMIT: !legacyHost || legacyHost === "tuned" ? "2GiB" : "",
        PROBE_STATUS: String(probeStatus),
        CHECK_STATUS: String(checkStatus),
      },
    },
  );
  expect(existsSync(join(root, ".release-harness"))).toBe(true);
  const limits = `${trace}.limits`;
  return {
    result,
    calls: existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n") : [],
    limits: existsSync(limits) ? readFileSync(limits, "utf8").trim() : undefined,
  };
}

it("bounds only legacy roomy npm core lint without changing its selection or masking failures", () => {
  const run = (host: "roomy" | "constrained" | "tuned") =>
    runSourceWorker("lint-core", "  --stage <name>\n", 0, 7, true, host);
  const core = "node --import tsx scripts/run-oxlint-shards.mts --only=core";
  const roomy = run("roomy");
  expect(roomy.result.status, roomy.result.stderr).toBe(7);
  expect(roomy.calls).toEqual(["check --help", `${core} --threads=2`]);
  expect(roomy.limits).toBe("1 4 8GiB");
  const constrained = run("constrained");
  expect(constrained.calls).toEqual(["check --help", core]);
  expect(constrained.limits).toBe("1");
  expect(run("tuned").limits).toBe("1 1 2GiB");
});

it("partitions the complete source inventory across five isolated workers", () => {
  const expected = [
    ["check --include-test-types --include-architecture --stage preflight --stage policy"],
    ["check --include-test-types --include-architecture --stage typecheck"],
    ["node --import tsx scripts/run-oxlint-shards.mts --only=core"],
    ["node --import tsx scripts/run-oxlint-shards.mts --only=extensions"],
    ["lint --only=scripts", "format:check"],
  ];
  const selections: Set<string>[] = [];
  sourceStages.forEach((stage, index) => {
    const run = runSourceWorker(stage, "  --stage <name>\n");
    expect(run.result.status, run.result.stderr).toBe(0);
    if (stage.startsWith("lint-")) {
      expect(run.limits).toBe(stage === "lint-core" ? "1 1 2GiB" : "1 2GiB");
    }
    expect(run.calls).toEqual(["check --help", ...expected[index]!]);
    for (const command of run.calls.filter((call) => call.includes("--only="))) {
      selections.push(parseShardRunnerArgs(command.split(" ")).only);
    }
  });
  for (const memoryGiB of [15, 31]) {
    const shards = createOxlintShards({
      env: { CI: "true", OPENCLAW_OXLINT_SHARD_CONCURRENCY: "1" },
      platform: "linux",
      hostResources: { logicalCpuCount: 8, totalMemoryBytes: memoryGiB * 1024 ** 3 },
    });
    const partitions = selections.flatMap((only) => filterOxlintShards(shards, only));
    expect(partitions).toEqual(shards);
    expect(partitions.some((shard) => shard.name === "scripts:resource-safety")).toBe(true);
  }
});

it.each([
  { help: "  --include-test-types  Typecheck production and test sources.\n", selectors: true },
  { help: "  --stage <name>\n", selectors: false },
])(
  "runs the full frozen check once when a partition interface is absent: %j",
  ({ help, selectors }) => {
    const runs = sourceStages.map((stage) => runSourceWorker(stage, help, 0, 0, selectors));
    runs.forEach(({ result }) => expect(result.status, result.stderr).toBe(0));
    expect(runs.flatMap(({ calls }) => calls.filter((call) => call !== "check --help"))).toEqual([
      "check --include-test-types --include-architecture",
    ]);
    expect(runs[1]!.result.stdout).toContain("guards owns the full check");
  },
);

it.each(["guards"])("does not turn a %s probe error into legacy fallback", (stage) => {
  const run = runSourceWorker(stage, "  --stage <name>\n", 9);
  expect(run.result.status).toBe(9);
  expect(run.calls).toEqual(["check --help"]);
});

it("enforces Doctor deprecation deadlines as of the source's main merge base", () => {
  const root = tempDirs.make("npm-source-deprecation-clock-");
  const bin = join(root, "bin");
  const trace = join(root, "trace");
  for (const dir of [bin, ".release-harness", "temp", "scripts"]) {
    mkdirSync(join(root, dir === bin ? "bin" : dir), { recursive: true });
  }
  writeFileSync(
    join(root, "scripts/check-doctor-deprecation-registry.ts"),
    "// [--as-of YYYY-MM-DD]\n",
  );
  writeFileSync(
    join(root, "scripts/run-oxlint-shards.mts"),
    readFileSync("scripts/run-oxlint-shards.mts"),
  );
  const git = (args: string[], date?: string) => {
    const result = spawnSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
        ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}),
      },
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  git(["init", "-q"]);
  git(["commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "base"], "2026-11-16T23:30:00Z");
  git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  git(["commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "release"], "2026-11-30T01:00:00Z");
  writeFileSync(join(root, "help"), "  --stage <name>\n");
  writeFileSync(
    join(bin, "pnpm"),
    `#!/usr/bin/env bash
set -euo pipefail
[[ ! -e .release-harness ]]
printf '%s|%s|%s\\n' "$*" "\${OPENCLAW_RELEASE_DOCTOR_DEPRECATION_AS_OF:-}" "\${NODE_OPTIONS:-}" >> "$TRACE"
case "$*" in
  'check --help') cat help ;;
  check:doctor-deprecation-registry) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  const result = spawnSync(
    "bash",
    ["-c", sourceStep("Check source, test types, and architecture").run ?? ""],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_OPTIONS: "--max-old-space-size=4096",
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        RUNNER_TEMP: join(root, "temp"),
        SOURCE_STAGE: "guards",
        TRACE: trace,
      },
    },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("enforced as of 2026-11-16");
  expect(result.stdout).toContain("::warning title=Doctor deprecation deadlines::");
  const preload = `--import=file://${join(root, "temp/npm-preflight-release-harness")}/scripts/lib/release-doctor-deprecation-clock.mjs`;
  expect(readFileSync(trace, "utf8").trim().split("\n")).toEqual([
    "check:doctor-deprecation-registry||--max-old-space-size=4096",
    `check --help|2026-11-16|--max-old-space-size=4096 ${preload}`,
    `check --include-test-types --include-architecture --stage preflight --stage policy|2026-11-16|--max-old-space-size=4096 ${preload}`,
  ]);
});

it.each(["lintformat"])("fails the %s row without retrying the complete check", (stage) => {
  const run = runSourceWorker(stage, "  --stage <name>\n", 0, 7);
  expect(run.result.status).toBe(7);
  expect(run.calls).toHaveLength(2);
  expect(run.calls).not.toContain("check --include-test-types --include-architecture");
});

it.each([
  ["success", "clean", true],
  ["failure", "clean", false],
  ["cancelled", "clean", false],
  ["skipped", "clean", false],
  ["success", "dirty", false],
  ["success", "wrong-sha", false],
] as const)(
  "seals source evidence only after successful workers and an exact clean harness: %s/%s",
  (outcome, harness, accepted) => {
    const root = tempDirs.make("npm-source-reducer-");
    const seal = step(preflight.jobs?.check_openclaw_npm, "Seal source-check evidence");
    const run = spawnSync(
      "bash",
      [
        "-c",
        `
      git() {
        case "$*" in
          "rev-parse HEAD") printf '%s\\n' "$SOURCE_SHA" ;;
          "-C .release-harness rev-parse HEAD") printf '%s\\n' "$HARNESS_SHA" ;;
          "-C .release-harness status --porcelain") printf '%s' "$HARNESS_DIRTY" ;;
          *) return 1 ;;
        esac
      }
      node() { printf '%s\\n' "$*" > sealed; }
      ${seal.run}
    `,
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          SOURCE_STAGE_RESULT: outcome,
          SOURCE_SHA: "a".repeat(40),
          PREFLIGHT_WORKFLOW_SHA: "b".repeat(40),
          HARNESS_SHA: (harness === "wrong-sha" ? "c" : "b").repeat(40),
          HARNESS_DIRTY: harness === "dirty" ? " M scripts/npm-prepared-bundle.mjs" : "",
        },
      },
    );
    expect(run.status, run.stderr).toBe(accepted ? 0 : 1);
    expect(existsSync(join(root, "sealed"))).toBe(accepted);
    if (accepted) {
      expect(readFileSync(join(root, "sealed"), "utf8")).toBe(
        `.release-harness/scripts/npm-prepared-bundle.mjs source-evidence --source-sha ${"a".repeat(40)}\n`,
      );
    }
  },
);

it("keeps one aggregate receipt producer and requires every isolated worker", () => {
  const workers = preflight.jobs?.check_openclaw_npm_stage;
  const aggregate = preflight.jobs?.check_openclaw_npm;
  expect(workers?.strategy).toEqual({
    "fail-fast": false,
    "max-parallel": 5,
    matrix: { stage: sourceStages },
  });
  expect(workers?.outputs).toBeUndefined();
  expect(step(aggregate, "Checkout").with).toEqual({
    ref: "${{ inputs.tag }}",
    "fetch-depth": 1,
    filter: "blob:none",
    "sparse-checkout": "package.json",
    "sparse-checkout-cone-mode": false,
    "persist-credentials": false,
  });
  for (const job of [
    workers,
    preflight.jobs?.prepare_openclaw_npm,
    preflight.jobs?.check_sdk_npm,
    preflight.jobs?.check_dependencies_npm,
    preflight.jobs?.check_contents_npm,
  ]) {
    expect(step(job, "Checkout").with).toEqual({
      ref: "${{ inputs.tag }}",
      "fetch-depth": 1,
      filter: "blob:none",
    });
  }
  expect(sourceStep("Enforce plugin compatibility release readiness").if).toBe(
    "${{ matrix.stage == 'guards' }}",
  );
  expect(aggregate?.name).toBe("Check npm release source");
  expect(aggregate?.needs).toEqual(["validate_npm_request", "check_openclaw_npm_stage"]);
  expect(aggregate?.if).toContain("always() && !cancelled()");
  expect(aggregate?.outputs).toEqual({
    source_check_json: "${{ steps.source_evidence.outputs.bundle_json }}",
  });
  expect(
    Object.values(preflight.jobs ?? {})
      .flatMap((job) => job.steps ?? [])
      .filter((item) => item.run?.includes("npm-prepared-bundle.mjs source-evidence")),
  ).toHaveLength(1);
});
