import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it } from "vitest";
import { parse } from "yaml";
import { PLUGIN_NPM_RELEASE_AUTHORITY_PATHS } from "../../scripts/lib/plugin-publication-candidates.ts";
import { validateActiveExtendedStableLine } from "../../scripts/openclaw-npm-extended-stable-release.mjs";
import { resolveNpmCommandInvocation } from "../../scripts/openclaw-npm-release-check.ts";
import { createStablePluginNpmBootstrapApproval } from "../../scripts/plugin-npm-bootstrap-approval.mjs";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { requireNodeTool } from "../helpers/node-toolchain.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { evaluateWorkflowRunner } from "./ci-workflow.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const workflowPath = ".github/workflows/plugin-npm-release.yml";
const publicationRecoveryPath =
  ".agents/skills/release-openclaw-maintainer/references/publication-recovery.md";
const testNodeExecPath = resolveTestNodeExecPath();

type Step = {
  id?: string;
  env?: Record<string, string>;
  if?: string;
  name?: string;
  run?: string;
  uses?: string;
  with?: Record<string, string | number>;
  "working-directory"?: string;
};
type Job = {
  outputs?: Record<string, string>;
  env?: Record<string, string>;
  name?: string;
  environment?: string;
  if?: string;
  needs?: string[] | string;
  permissions?: Record<string, string>;
  "runs-on"?: string;
  steps?: Step[];
  strategy?: { "fail-fast"?: boolean; matrix?: { plugin?: string } };
};
type WorkflowInput = {
  default?: boolean | string;
  description?: string;
  options?: string[];
  required?: boolean;
  type?: string;
};
type Workflow = {
  on?: {
    push?: { paths?: string[] };
    workflow_dispatch?: {
      inputs?: Record<string, WorkflowInput>;
    };
  };
  jobs?: Record<string, Job>;
};

it("bootstraps the complete publication verifier before consuming immutable packages", () => {
  const publish = workflow().jobs!.publish_plugins_npm;
  const checkout = step(publish, "Checkout trusted publication tooling");
  const setup = step(publish, "Setup trusted plugin tooling package manager");
  const install = step(publish, "Install trusted plugin tooling dependencies");
  expect(checkout.with?.ref).toBe("${{ github.workflow_sha }}");
  expect(checkout.with).not.toHaveProperty("sparse-checkout");
  expect(setup.uses).toBe("./.github/actions/setup-pnpm-store-cache");
  expect(setup.if).toBeUndefined();
  expect(install.if).toBeUndefined();
  expect(install.run).toBe("pnpm install --frozen-lockfile --prefer-offline --ignore-scripts");
  const steps = publish!.steps!;
  expect(steps.indexOf(setup)).toBeGreaterThan(steps.indexOf(checkout));
  expect(steps.indexOf(install)).toBeGreaterThan(steps.indexOf(setup));
  const consumers = steps.filter((entry) => entry.run?.includes("plugin-npm-prepared-release.mjs"));
  expect(consumers.length).toBeGreaterThan(0);
  for (const consumer of consumers) {
    expect(steps.indexOf(consumer)).toBeGreaterThan(steps.indexOf(install));
  }
});

it("uses live evidence when a failed-job rerun retains an earlier preview", () => {
  const jobs = workflow().jobs!;
  expect(jobs.preview_plugins_npm?.outputs?.evidence_attempt).toBe(
    "${{ steps.prepared_plan.outputs.evidence_attempt }}",
  );
  expect(step(jobs.preview_plugins_npm, "Read qualified npm preparation").run).toContain(
    '--evidence-output "$RUNNER_TEMP/plugin-npm-evidence.json"',
  );
  expect(step(jobs.preview_plugins_npm, "Upload immutable publication evidence").if).toBe(
    "steps.prepared_plan.outputs.evidence_attempt != ''",
  );
  for (const [previewAttempt, currentAttempt, expectedId] of [
    ["", "1", ""],
    ["1", "1", "900"],
    ["1", "2", ""],
    ["2", "2", "900"],
  ]) {
    for (const [key, value] of Object.entries({
      PREPARED_NPM_EVIDENCE_ID: "900",
      PREPARED_NPM_EVIDENCE_DIGEST: "digest",
    })) {
      const expression = jobs.publish_plugins_npm!.env![key]!;
      expect(
        runInNewContext(expression.slice(3, -2), {
          github: { run_attempt: currentAttempt },
          needs: {
            preview_plugins_npm: {
              outputs: {
                evidence_attempt: previewAttempt,
                evidence_id: "900",
                evidence_digest: "digest",
              },
            },
          },
        }),
      ).toBe(expectedId ? value : "");
    }
  }
});

function workflow(): Workflow {
  return parse(readFileSync(workflowPath, "utf8")) as Workflow;
}

function step(job: Job | undefined, name: string): Step {
  const found = job?.steps?.find((candidate) => candidate.name === name);
  if (!found) {
    throw new Error(`Missing workflow step: ${name}`);
  }
  return found;
}

function runPublishBranchPolicy(prelude: string, env: Record<string, string>, cwd = process.cwd()) {
  const policy = readFileSync("scripts/plugin-npm-release-admission.py", "utf8");
  return spawnSync("python3", ["-c", `${prelude}${policy}`], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GITHUB_WORKSPACE: cwd,
      WORKFLOW_SHA: "b".repeat(40),
      TRUSTED_PUBLISHER_PREFLIGHT: "false",
      PREPARED_ARTIFACT: "",
      RELEASE_PUBLISH_RUN_ID: "",
      RELEASE_PUBLISH_RUN_ATTEMPT: "",
      RELEASE_CANDIDATE_BRANCH: "",
      SOURCE_REF: "a".repeat(40),
      NPM_DIST_TAG: "default",
      PUBLISH_SCOPE: "selected",
      RELEASE_PLUGINS: "@openclaw/example",
      ...env,
    },
  });
}

function runTrustedPublisherPreflightPolicy({
  branchTip = "a".repeat(40),
  npmDistTag = "default",
  plugins = "@openclaw/example",
  publishScope = "selected",
  toolingReachable = true,
  workflowRef = `refs/tags/release-publish/${"b".repeat(12)}-123`,
}: {
  branchTip?: string;
  npmDistTag?: "default" | "extended-stable";
  plugins?: string;
  publishScope?: "all-publishable" | "selected";
  toolingReachable?: boolean;
  workflowRef?: string;
}) {
  const root = tempDirs.make("plugin-trusted-publisher-preflight-");
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "2026.8.33" }));
  return runPublishBranchPolicy(
    `
import os, sys, types
class GitFailure(Exception):
    def __init__(self, code=1):
        self.code = code
target = os.environ["SOURCE_REF"]
def git_output(_workspace, *args):
    if args[0] == "rev-parse":
        if args[1] == "refs/remotes/origin/extended-stable/2026.8.33":
            return os.environ["BRANCH_TIP"]
        return target
    raise RuntimeError(f"unexpected git_output call: {args!r}")
def run_git(_workspace, *args, **_kwargs):
    if args[0] == "fetch":
        return None
    if args == ("merge-base", "--is-ancestor", os.environ["WORKFLOW_SHA"], "origin/main"):
        if os.environ["TOOLING_REACHABLE"] != "true":
            raise GitFailure(1)
        return None
    if args == ("merge-base", "--is-ancestor", "HEAD", "origin/main"):
        return None
    raise RuntimeError(f"unexpected run_git call: {args!r}")
sys.modules["ci_git_owner"] = types.SimpleNamespace(
    GitFailure=GitFailure,
    git_output=git_output,
    run_git=run_git,
)
`,
    {
      BRANCH_TIP: branchTip,
      NPM_DIST_TAG: npmDistTag,
      PREFLIGHT_ONLY: "true",
      PUBLISH_SCOPE: publishScope,
      RELEASE_PLUGINS: plugins,
      REQUIRE_NPM_PUBLISH_ENVIRONMENT: "true",
      TOOLING_REACHABLE: String(toolingReachable),
      TRUSTED_PUBLISHER_PREFLIGHT: "true",
      WORKFLOW_REF: workflowRef,
    },
    root,
  );
}

function runStableBootstrapAdmission(
  overrides: {
    input?: Record<string, unknown>;
    approval?: Record<string, unknown>;
    env?: Record<string, string>;
    run?: Record<string, unknown>;
    attestationExit?: number;
    tagSha?: string;
  } = {},
) {
  const root = tempDirs.make("npm-bootstrap-approval-");

  const toolingSha = "b".repeat(40);
  const targetSha = "a".repeat(40);
  const branch = `release-publish/${toolingSha.slice(0, 12)}-123`;
  const approval = createStablePluginNpmBootstrapApproval({
    repository: "openclaw/openclaw",
    parentRunId: "123",
    parentRunAttempt: 2,
    workflowBranch: branch,
    workflowFullRef: `refs/tags/${branch}`,
    parentWorkflowSha: toolingSha,
    targetSha,
    releaseTag: "v2026.9.3",
    publishTag: "latest",
    releaseProfile: "stable",
    validationRunId: "456",
    validationRunAttempt: 3,
    packages: ["@openclaw/team-reports"],
    ...overrides.input,
  });
  const approvalDir = join(root, "npm-stable-bootstrap-approval");
  mkdirSync(approvalDir);
  writeFileSync(
    join(approvalDir, "approval.json"),
    JSON.stringify({ ...approval, ...overrides.approval }),
  );
  const run = {
    workflowName: "OpenClaw Release Publish",
    headBranch: branch,
    headSha: toolingSha,
    event: "workflow_dispatch",
    status: "in_progress",
    conclusion: null,
    runAttempt: 2,
    repository: "openclaw/openclaw",
    path: `.github/workflows/openclaw-release-publish.yml@refs/tags/${branch}`,
    ...overrides.run,
  };
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "gh"),
    `#!${testNodeExecPath}\nif(process.argv[2] === "attestation") process.exit(${overrides.attestationExit ?? 0}); process.stdout.write(${JSON.stringify(JSON.stringify(run))});\n`,
    { mode: 0o755 },
  );
  const refs = `${overrides.tagSha ?? targetSha}\trefs/tags/v2026.9.3^{}\n`;
  writeFileSync(
    join(bin, "git"),
    `#!${testNodeExecPath}\nprocess.stdout.write(${JSON.stringify(refs)});\n`,
    { mode: 0o755 },
  );
  return spawnSync(
    "/bin/bash",
    [
      "--noprofile",
      "--norc",
      "-c",
      step(workflow().jobs?.publish_plugins_npm, "Authorize bootstrap release").run!,
    ],
    {
      encoding: "utf8",
      timeout: 15_000,
      env: {
        PATH: `${bin}:${dirname(testNodeExecPath)}:/usr/bin:/bin`,
        RUNNER_TEMP: root,
        GITHUB_REPOSITORY: "openclaw/openclaw",
        GITHUB_ACTOR: "github-actions[bot]",
        PACKAGE_NAME: "@openclaw/team-reports",
        PACKAGE_VERSION: "2026.9.3",
        PUBLISH_TAG: "latest",
        RELEASE_TARGET_SHA: targetSha,
        RELEASE_PUBLISH_RUN_ID: "123",
        EXPECTED_RUN_ATTEMPT: "2",
        EXPECTED_WORKFLOW_BRANCH: branch,
        EXPECTED_WORKFLOW_FULL_REF: `refs/tags/${branch}`,
        EXPECTED_WORKFLOW_SHA: toolingSha,
        ...overrides.env,
      },
    },
  );
}

it("records the resolved candidate and already-published dispositions without producer-local data", () => {
  const root = tempDirs.make("npm-publication-plan-");

  const identity = (packageName: string) => ({
    packageName,
    packageDir: `extensions/${packageName}`,
    version: "2026.9.5",
  });
  const all = [identity("new"), identity("existing")];
  const planStep = step(
    workflow().jobs?.preview_plugins_npm,
    "Record resolved npm publication plan",
  );
  const result = spawnSync("bash", ["-c", planStep.run ?? "exit 99"], {
    encoding: "utf8",
    env: {
      ...process.env,
      RUNNER_TEMP: root,
      SOURCE_SHA: "a".repeat(40),
      ALL_PACKAGES: JSON.stringify(
        all.map((entry) => ({ ...entry, localPath: "/producer/private" })),
      ),
      CANDIDATES: JSON.stringify([all[0]]),
      CORE_DEFERRALS: "[]",
    },
  });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(readFileSync(join(root, "npm-publication-plan.json"), "utf8"))).toEqual({
    sourceSha: "a".repeat(40),
    all,
    candidates: [all[0]],
    coreDeferrals: [],
    skippedPublished: [all[1]],
  });
});
it.each([
  ["selected existing-package repair", "", "latest", "full-release-validation", false],
  ["qualified stable publication", "stable", "latest", "full-release-validation", true],
  ["qualified full publication", "full", "latest", "full-release-validation", true],
  ["beta publication", "beta", "beta", "full-release-validation", false],
  ["focused beta evidence", "beta", "latest", "authorized-beta-focused-v1", false],
])(
  "creates bootstrap approval only with qualified evidence: %s",
  (_name, profile, distTag, evidenceMode, expected) => {
    const parent = parse(
      readFileSync(".github/workflows/openclaw-release-publish.yml", "utf8"),
    ) as Workflow;
    for (const name of [
      "Prepare stable npm bootstrap approval",
      "Attest stable npm bootstrap approval",
      "Upload stable npm bootstrap approval",
    ]) {
      const condition = step(parent.jobs?.publish, name).if!;
      expect(
        runInNewContext(condition.slice(3, -2), {
          contains: (value: string, search: string) => value.includes(search),
          fromJSON: JSON.parse,
          inputs: {
            tag: "v2026.9.3",
            npm_dist_tag: distTag,
            release_evidence_mode: evidenceMode,
            publish_openclaw_npm: false,
            plugin_publish_scope: "selected",
          },
          needs: {
            resolve_release_target: {
              outputs: { release_profile: profile },
            },
          },
        }),
        name,
      ).toBe(expected);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "round-trips attested stable/full bootstrap approvals and retains beta publication",
  () => {
    for (const input of [{ releaseProfile: "stable" }, { releaseProfile: "full" }]) {
      const result = runStableBootstrapAdmission({ input });
      expect(result.status, result.stderr).toBe(0);
    }
    const beta = runStableBootstrapAdmission({
      env: { PACKAGE_VERSION: "2026.9.3-beta.1", PUBLISH_TAG: "beta" },
      attestationExit: 1,
    });
    expect(beta.status, beta.stderr).toBe(0);
  },
);

it.skipIf(process.platform === "win32").each([
  ["package scope", { env: { PACKAGE_NAME: "@openclaw/unselected" } }],
  ["version", { env: { PACKAGE_VERSION: "2026.9.4" } }],
  ["selector", { env: { PUBLISH_TAG: "beta" } }],
  ["alpha", { env: { PACKAGE_VERSION: "2026.9.3-alpha.1", PUBLISH_TAG: "alpha" } }],
  [
    "extended-stable",
    { approval: { releaseTag: "v2026.9.33" }, env: { PACKAGE_VERSION: "2026.9.33" } },
  ],
  ["profile", { approval: { releaseProfile: "beta" } }],
  ["attestation", { attestationExit: 1 }],
  ["tag moved", { tagSha: "c".repeat(40) }],
  ["target", { approval: { targetSha: "c".repeat(40) } }],
  ["parent attempt", { run: { runAttempt: 3 } }],
  ["cancelled parent", { run: { status: "completed", conclusion: "cancelled" } }],
  ["tooling", { run: { headSha: "c".repeat(40) } }],
  [
    "direct main",
    { env: { EXPECTED_WORKFLOW_BRANCH: "main", EXPECTED_WORKFLOW_FULL_REF: "refs/heads/main" } },
  ],
] as const)("rejects changed stable bootstrap %s", (_name, overrides) => {
  const result = runStableBootstrapAdmission(overrides);
  expect(result.status, result.stderr).not.toBe(0);
});

it("defers registry visibility only after a publish with a final parent verifier", () => {
  const parsed = workflow();
  const publish = parsed.jobs?.publish_plugins_npm;
  expect(parsed.on?.workflow_dispatch?.inputs?.defer_registry_verification?.default).toBe(false);
  const oidcPublish = step(publish, "Publish with trusted publisher");
  expect(oidcPublish.id).toBe("oidc_publish");
  expect(oidcPublish.env?.DEFER_AUTH_FOR_CORE).toBe(
    "${{ inputs.defer_registry_verification && needs.validate_release_publish_approval.outputs.parent_approval == 'receipt' }}",
  );
  expect(step(publish, "Publish approved bootstrap tarball").id).toBe("bootstrap_publish");
  expect(publish?.strategy?.["fail-fast"]).toBe(false);
  const deferredUpload = step(publish, "Upload deferred trusted-publisher checkpoint");
  expect(deferredUpload.if).toBe("steps.oidc_publish.outputs.deferred_auth == 'true'");
  expect(deferredUpload.with?.path).toContain("deferred_auth_path");
  const readback = step(publish, "Verify immutable npm registry readback");
  expect(readback.if).toBe("steps.oidc_publish.outputs.deferred_auth != 'true'");
  expect(readback.env?.DEFER_VISIBILITY).toBe(
    "${{ inputs.defer_registry_verification && inputs.release_publish_run_id != '' && ((steps.oidc_publish.outcome == 'success' && steps.oidc_publish.outputs.deferred_auth != 'true') || steps.bootstrap_publish.outcome == 'success') }}",
  );
  expect(readback.run).toContain('--defer-visibility "$DEFER_VISIBILITY"');
  const parent = parse(
    readFileSync(".github/workflows/openclaw-release-publish.yml", "utf8"),
  ) as Workflow;
  const dispatch = Object.values(parent.jobs ?? {})
    .flatMap((job) => job.steps ?? [])
    .find((candidate) => candidate.run?.includes("npm_args=("));
  expect(dispatch?.run).toContain(
    'npm_args+=(-f defer_registry_verification="${PUBLISH_OPENCLAW_NPM}")',
  );
});
it("keeps push triggers aligned with npm publication authorities", () => {
  const triggerPaths = (workflow().on?.push?.paths ?? []).filter(
    (path) => path !== "extensions/**",
  );
  expect(
    triggerPaths.map((path) => (path.endsWith("/**") ? path.slice(0, -3) : path)).toSorted(),
  ).toEqual([...PLUGIN_NPM_RELEASE_AUTHORITY_PATHS].toSorted());
});

it.each([
  { publishTag: "latest" },
  { publishTag: "beta" },
  { publishTag: "beta", npmErrorCode: "ENEEDAUTH", parentRunId: "42", expectedDeferred: true },
  { publishTag: "beta", npmErrorCode: "ENEEDAUTH", parentRunId: "42", deferAuthForCore: false },
  { publishTag: "beta", npmErrorCode: "ENEEDAUTH" },
  { publishTag: "beta", npmErrorCode: "E401", parentRunId: "42" },
  { publishTag: "extended-stable" },
  { publishTag: "extended-stable", npmErrorCode: "ENEEDAUTH", parentRunId: "42" },
  { publishTag: "extended-stable", candidateMoved: true },
  { mainVersion: "2026.9.1", expectedFailure: "only the trailing completed month" },
  { mainApiUnavailable: true, expectedFailure: "fixture main API unavailable" },
  { mainVersion: "invalid", expectedFailure: "Protected main package version" },
  { publishTag: "latest", toolingTrusted: false },
])(
  "publishes sealed bytes only with current authority: $publishTag / npm $npmErrorCode / deferred $expectedDeferred / trusted $toolingTrusted / moved $candidateMoved / main $mainVersion / unavailable $mainApiUnavailable",
  ({
    publishTag = "extended-stable",
    npmErrorCode,
    parentRunId = "",
    expectedDeferred = false,
    deferAuthForCore = parentRunId !== "",
    toolingTrusted = true,
    candidateMoved = false,
    mainVersion = "2026.8.1",
    mainApiUnavailable = false,
    expectedFailure,
  }) => {
    const nodeExecutable = requireNodeTool("node");
    const npmCli = realpathSync(requireNodeTool("npm"));
    const npmConfig = resolveNpmCommandInvocation({
      npmExecPath: npmCli,
      nodeExecPath: nodeExecutable,
      npmArgs: ["config", "get", "registry"],
    });
    const root = tempDirs.make("plugin-oidc-artifact-");

    const bin = join(root, "bin");
    mkdirSync(bin);
    mkdirSync(join(root, "scripts/lib"), { recursive: true });
    for (const script of [
      "release-tooling-identity.mjs",
      "lib/record-shared.mjs",
      "lib/plain-gh.mjs",
      "openclaw-npm-extended-stable-release.mjs",
      "plugin-sdk-api-release-evidence.mjs",
      "lib/release-version.mjs",
    ]) {
      writeFileSync(join(root, "scripts", script), readFileSync(join("scripts", script)));
    }
    writeFileSync(
      join(root, "scripts/plugin-npm-publish.sh"),
      '#!/bin/bash\necho "source rebuild requires an uninstalled candidate dependency tree" >&2\nexit 93\n',
    );
    const events = join(root, "events.jsonl");
    writeFileSync(events, "");
    const tarball = join(root, "verified artifact.tgz");
    writeFileSync(tarball, "sealed preflight bytes");
    const targetSha = "a".repeat(40);
    const toolingSha = "b".repeat(40);
    // Qualification succeeded while main was August. Publication must reread
    // main even when the qualified candidate and monthly branch remain unchanged.
    expect(() => validateActiveExtendedStableLine("2026.7.33", "2026.8.1")).not.toThrow();
    const candidateRef = "refs/heads/extended-stable/2026.7.33";
    // The artifact was admitted at targetSha; the approval wait may advance the branch.
    const currentRef = {
      ref: candidateRef,
      object: { type: "commit", sha: candidateMoved ? "c".repeat(40) : targetSha },
    };
    writeFileSync(join(bin, "node"), `#!/bin/sh\nexec "${nodeExecutable}" "$@"\n`, {
      mode: 0o755,
    });
    writeFileSync(
      join(bin, "gh"),
      `#!${nodeExecutable}
const fs = require("node:fs");
const endpoint = process.argv[3];
fs.appendFileSync(process.env.EVENTS, JSON.stringify({ command: "gh", endpoint }) + "\\n");
if (endpoint === "repos/openclaw/openclaw/compare/${toolingSha}...main") {
  process.stdout.write(${JSON.stringify(JSON.stringify({ status: toolingTrusted ? "ahead" : "diverged" }))});
} else if (endpoint === "repos/openclaw/openclaw/actions/runs/42") {
  process.stdout.write(JSON.stringify({ id: 42, event: "workflow_dispatch", head_branch: "release-publish/bbbbbbbbbbbb-123", head_sha: "${toolingSha}", repository: { full_name: "openclaw/openclaw" }, run_attempt: 1, path: ".github/workflows/openclaw-release-publish.yml@refs/tags/release-publish/bbbbbbbbbbbb-123", status: "in_progress", conclusion: null }));
} else if (endpoint === "repos/openclaw/openclaw/git/ref/heads/extended-stable/2026.7.33") {
  process.stdout.write(${JSON.stringify(JSON.stringify(currentRef))});
} else if (endpoint === "repos/openclaw/openclaw/contents/package.json?ref=refs/heads/main") {
  if (${mainApiUnavailable}) {
    process.stderr.write("fixture main API unavailable");
    process.exit(1);
  }
  process.stdout.write(${JSON.stringify(Buffer.from(JSON.stringify({ version: mainVersion })).toString("base64"))});
} else {
  process.stderr.write("Unexpected GitHub request: " + endpoint);
  process.exit(90);
}
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(bin, "npm"),
      `#!${nodeExecutable}
const fs = require("node:fs");
const args = process.argv.slice(2);
const npmConfig = ${JSON.stringify(npmConfig)};
const result = require("node:child_process").spawnSync(npmConfig.command, npmConfig.args, { env: process.env, encoding: "utf8", timeout: 10_000, windowsVerbatimArguments: npmConfig.windowsVerbatimArguments });
if (result.status !== 0) { process.stderr.write(result.stderr); process.exit(result.status ?? 1); }
if (process.env.NPM_ERROR_CODE) {
  process.stderr.write("npm error code " + process.env.NPM_ERROR_CODE + "\\n");
  process.exit(1);
}
fs.appendFileSync(process.env.EVENTS, JSON.stringify({ command: "npm", args, bytes: fs.readFileSync(args[1], "utf8"), token: Boolean(process.env.NPM_TOKEN || process.env.NODE_AUTH_TOKEN) }) + "\\n");
`,
      { mode: 0o755 },
    );
    writeFileSync(join(bin, "timeout"), '#!/bin/sh\nshift 3\nexec "$@"\n', {
      mode: 0o755,
    });
    const publish = step(workflow().jobs?.publish_plugins_npm, "Publish with trusted publisher");
    const githubOutput = join(root, "github-output");
    const stepSummary = join(root, "step-summary");
    const result = spawnSync(
      "/bin/bash",
      ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", publish.run!],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 15_000,
        env: {
          DEFER_AUTH_FOR_CORE: deferAuthForCore ? "true" : "false",
          EXTENSION_ID: "test-plugin",
          GITHUB_OUTPUT: githubOutput,
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_RUN_ID: "84",
          GITHUB_STEP_SUMMARY: stepSummary,
          NPM_ERROR_CODE: npmErrorCode ?? "",
          PACKAGE_NAME: "@openclaw/test-plugin",
          PATH: `${bin}:/usr/bin:/bin`,
          EVENTS: events,
          RUNNER_TEMP: root,
          TARBALL_PATH: tarball,
          PREPARED_NPM_ARTIFACT: "",
          PUBLISH_TAG: publishTag,
          PACKAGE_VERSION: "2026.7.33",
          GITHUB_REPOSITORY: "openclaw/openclaw",
          // No environment bypass may override the live pre-mutation guard.
          BYPASS_EXTENDED_STABLE_GUARD: "true",
          RELEASE_TARGET_SHA: targetSha,
          OPENCLAW_RELEASE_TOOLING_REPOSITORY: "openclaw/openclaw",
          OPENCLAW_RELEASE_TOOLING_FULL_REF: "refs/heads/main",
          OPENCLAW_RELEASE_TOOLING_REF: "main",
          OPENCLAW_RELEASE_TOOLING_SHA: toolingSha,
          OPENCLAW_RELEASE_PUBLISH_RUN_ID: parentRunId,
          OPENCLAW_RELEASE_PUBLISH_RUN_ATTEMPT: parentRunId ? "1" : "",
          OPENCLAW_RELEASE_PUBLISH_REF: parentRunId ? "release-publish/bbbbbbbbbbbb-123" : "",
          OPENCLAW_RELEASE_PUBLISH_FULL_REF: parentRunId
            ? "refs/tags/release-publish/bbbbbbbbbbbb-123"
            : "",
          OPENCLAW_RELEASE_PUBLISH_PARENT_STATE_POLICY: parentRunId ? "active" : "",
          NPM_TOKEN: "fixture-token-must-not-reach-npm",
          NODE_AUTH_TOKEN: "fixture-token-must-not-reach-npm",
        },
      },
    );
    const authorityAllowed = toolingTrusted && !candidateMoved && !expectedFailure;
    const deferred =
      authorityAllowed &&
      deferAuthForCore &&
      npmErrorCode === "ENEEDAUTH" &&
      parentRunId !== "" &&
      publishTag !== "extended-stable";
    const allowed = authorityAllowed && (!npmErrorCode || deferred);
    const combinedOutput = result.stdout + result.stderr;
    expect(deferred).toBe(expectedDeferred);
    expect(result.status, combinedOutput).toBe(allowed ? 0 : 1);
    expect(
      readdirSync(root).filter(
        (name) => name.startsWith("plugin-npm-oidc.") || name.startsWith("plugin-npm-publish."),
      ),
    ).toEqual([]);
    const calls = readFileSync(events, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const npmCalls = calls.filter((call) => call.command === "npm");
    const checkpoints = readdirSync(root).filter((name) =>
      name.endsWith("-npm-oidc-deferred.json"),
    );
    if (!authorityAllowed) {
      expect(result.stderr).toContain(
        expectedFailure ??
          (candidateMoved ? "branch is missing or moved" : "not reachable from current main"),
      );
      expect(npmCalls).toEqual([]);
      expect(checkpoints).toEqual([]);
      return;
    }
    if (npmErrorCode) {
      expect(combinedOutput).toContain("npm error code " + npmErrorCode);
      expect(npmCalls).toEqual([]);
      if (deferred) {
        expect(readFileSync(githubOutput, "utf8")).toContain("deferred_auth=true");
        expect(checkpoints).toEqual(["test-plugin-npm-oidc-deferred.json"]);
        expect(JSON.parse(readFileSync(join(root, checkpoints[0]!), "utf8"))).toMatchObject({
          kind: "openclaw-plugin-npm-deferred-auth",
          reason: "npm-oidc-eneedauth",
          workflow: { runId: 84, runAttempt: 1 },
          parent: { runId: 42, runAttempt: 1 },
          sourceSha: targetSha,
          package: { name: "@openclaw/test-plugin", publishTag },
          recovery: { publishScope: "selected", requiresParentPublication: false },
        });
        expect(readFileSync(stepSummary, "utf8")).toContain("Core publication may continue");
      } else {
        expect(checkpoints).toEqual([]);
      }
      return;
    }
    expect(readFileSync(githubOutput, "utf8")).toContain("deferred_auth=false");
    expect(checkpoints).toEqual([]);
    expect(npmCalls).toHaveLength(1);
    expect(npmCalls[0]).toMatchObject({
      args: [
        "publish",
        tarball,
        "--access",
        "public",
        "--ignore-scripts",
        "--provenance",
        "--tag",
        publishTag,
      ],
      bytes: "sealed preflight bytes",
      token: false,
    });
    if (publishTag === "extended-stable") {
      expect(calls.slice(-3).map((call) => call.endpoint ?? call.command)).toEqual([
        "repos/openclaw/openclaw/git/ref/heads/extended-stable/2026.7.33",
        "repos/openclaw/openclaw/contents/package.json?ref=refs/heads/main",
        "npm",
      ]);
    }
  },
);

it.each([
  ["main-pinned transport", `refs/heads/release-ci/${"b".repeat(12)}-123`, true, true, "a"],
  ["candidate-owned transport", `refs/heads/release-ci/${"b".repeat(12)}-123`, false, true, "b"],
  ["mismatched transport", `refs/heads/release-ci/${"c".repeat(12)}-123`, true, false, "a"],
  ["untrusted tooling", `refs/heads/release-ci/${"b".repeat(12)}-123`, false, false, "a"],
  [
    "waiver ledger only",
    `refs/heads/release-ci/${"b".repeat(12)}-123`,
    false,
    true,
    "a",
    true,
    "M|scripts/lib/release-validation-waivers.json|",
  ],
  [
    "waivers on unrelated history",
    `refs/heads/release-ci/${"b".repeat(12)}-123`,
    false,
    false,
    "a",
    false,
    "M|scripts/lib/release-validation-waivers.json|",
  ],
  [
    "waivers plus executable changes",
    `refs/heads/release-ci/${"b".repeat(12)}-123`,
    false,
    false,
    "a",
    true,
    "M|scripts/lib/release-validation-waivers.json|M|scripts/plugin-npm-release-admission.py|",
  ],
  [
    "deleted ledger",
    `refs/heads/release-ci/${"b".repeat(12)}-123`,
    false,
    false,
    "a",
    true,
    "D|scripts/lib/release-validation-waivers.json|",
  ],
  [
    "renamed ledger",
    `refs/heads/release-ci/${"b".repeat(12)}-123`,
    false,
    false,
    "a",
    true,
    "D|scripts/lib/release-validation-waivers.json|A|scripts/lib/renamed.json|",
  ],
])(
  "admits extended-stable FRV preflight through %s",
  (
    _label,
    workflowRef,
    toolingReachable,
    admitted,
    sourcePrefix,
    toolingDescends = false,
    diff = "",
  ) => {
    const root = tempDirs.make("plugin-extended-stable-preflight-");

    writeFileSync(join(root, "package.json"), JSON.stringify({ version: "2026.8.33" }));
    const result = runPublishBranchPolicy(
      `
import os, sys, types
class GitFailure(Exception):
    def __init__(self, code=1):
        self.code = code
target = os.environ["SOURCE_REF"]
workflow_sha = os.environ["WORKFLOW_SHA"]
def git_output(_workspace, *args):
    if args[0] == "rev-parse":
        return args[1] if args[1] == workflow_sha else target
    if args[0] == "diff":
        assert args[1:] == ("--name-status", "--no-renames", "-z", "HEAD", workflow_sha, "--"), args
        return os.environ["TOOLING_DIFF"].replace("|", chr(0))
    raise RuntimeError("unexpected git_output call")
def run_git(_workspace, *args, **kwargs):
    if args[0] == "merge-base":
        if args == ("merge-base", "--is-ancestor", workflow_sha, "origin/main"):
            reachability = "TOOLING_REACHABLE"
        elif args == ("merge-base", "--is-ancestor", "HEAD", workflow_sha):
            reachability = "TOOLING_DESCENDS"
        else:
            raise RuntimeError(f"unexpected merge-base arguments: {args!r}")
        if os.environ[reachability] != "true":
            raise GitFailure(1)
        return None
    if args[0] == "fetch":
        if args[-1] == workflow_sha:
            assert args == ("fetch", "--no-tags", "--filter=blob:none", "origin", workflow_sha), args
            assert kwargs == dict(timeout=120, reclaim_locks=True), kwargs
        return None
    raise RuntimeError("unexpected run_git call")
sys.modules["ci_git_owner"] = types.SimpleNamespace(
    GitFailure=GitFailure,
    git_output=git_output,
    run_git=run_git,
)
`,
      {
        REQUIRE_NPM_PUBLISH_ENVIRONMENT: "false",
        WORKFLOW_REF: workflowRef,
        SOURCE_REF: sourcePrefix.repeat(40),
        TOOLING_REACHABLE: String(toolingReachable),
        TOOLING_DESCENDS: String(toolingDescends),
        TOOLING_DIFF: diff,
        PREFLIGHT_ONLY: "true",
        NPM_DIST_TAG: "extended-stable",
        PUBLISH_SCOPE: "all-publishable",
        RELEASE_PLUGINS: "",
      },
      root,
    );
    expect(result.status, result.stderr).toBe(admitted ? 0 : 1);
    if (!admitted) {
      expect(result.stderr).toContain(
        toolingReachable
          ? "release-ci ref does not match the workflow SHA"
          : "release-ci workflow revision is not reachable from current main",
      );
    }
  },
);

it.each([
  ["canonical protected recovery", {}, true, ""],
  [
    "non-protected workflow ref",
    { workflowRef: "refs/heads/main" },
    false,
    "--ref release-publish/",
  ],
  [
    "tooling outside current main",
    { toolingReachable: false },
    false,
    "Trusted-publisher preflight tooling revision is not reachable from current main",
  ],
  [
    "source behind canonical branch tip",
    { branchTip: "c".repeat(40) },
    false,
    "source must equal the exact extended-stable/2026.8.33 branch tip",
  ],
  [
    "selected-package scope",
    { publishScope: "selected" as const },
    false,
    "requires publish_scope=all-publishable",
  ],
  [
    "explicit plugin list",
    { plugins: "@openclaw/example" },
    false,
    "without an explicit plugin list",
  ],
] as const)(
  "enforces extended-stable OIDC recovery boundary: %s",
  (_name, overrides, admitted, error) => {
    const result = runTrustedPublisherPreflightPolicy({
      npmDistTag: "extended-stable",
      plugins: "",
      publishScope: "all-publishable",
      ...overrides,
    });
    expect(result.status, result.stderr).toBe(admitted ? 0 : 1);
    if (!admitted) {
      expect(result.stderr).toContain(error);
    }
  },
);

it.each([
  ["selected package with trusted tooling", {}, true, ""],
  [
    "tooling outside current main",
    { toolingReachable: false },
    false,
    "Trusted-publisher preflight tooling revision is not reachable from current main",
  ],
  [
    "all-publishable scope",
    { publishScope: "all-publishable" as const },
    false,
    "requires publish_scope=selected with an explicit plugin list",
  ],
  [
    "empty plugin selection",
    { plugins: "" },
    false,
    "requires publish_scope=selected with an explicit plugin list",
  ],
] as const)("enforces regular OIDC recovery boundary: %s", (_name, overrides, admitted, error) => {
  const result = runTrustedPublisherPreflightPolicy(overrides);
  expect(result.status, result.stderr).toBe(admitted ? 0 : 1);
  if (!admitted) {
    expect(result.stderr).toContain(error);
  }
});

it("binds preflight to an exact source SHA without release-publish approval", () => {
  const preview = workflow().jobs?.preview_plugins_npm;
  const previewSteps = preview?.steps ?? [];
  const trusted = step(preview, "Validate ref is on a trusted publish branch");
  let prerequisiteIndex = -1;
  for (const prerequisite of [
    "Prepare Git owner",
    "Checkout",
    "Checkout trusted planning tooling",
    "Resolve checked-out ref",
    "Verify trusted preflight or recovery tooling identity",
    "Validate ref is on a trusted publish branch",
  ]) {
    const index = previewSteps.indexOf(step(preview, prerequisite));
    expect(index, prerequisite).toBeGreaterThan(prerequisiteIndex);
    prerequisiteIndex = index;
  }
  const trustedIndex = previewSteps.indexOf(trusted);
  for (const candidate of previewSteps.slice(0, trustedIndex)) {
    expect(candidate.uses?.startsWith("./"), candidate.name).not.toBe(true);
    expect(candidate.run ?? "", candidate.name).not.toMatch(/\b(?:bun|npm|pnpm)\b/u);
  }
  const toolingIdentity = step(preview, "Verify trusted preflight or recovery tooling identity");
  expect(toolingIdentity.env).toMatchObject({
    WORKFLOW_FULL_REF: "${{ github.ref }}",
    WORKFLOW_REF: "${{ github.ref_name }}",
    WORKFLOW_SHA: "${{ github.workflow_sha }}",
  });
  expect(toolingIdentity.run).toContain(
    "node .release-tooling/scripts/release-tooling-identity.mjs verify",
  );
  expect(toolingIdentity.run).toContain('--workflow-ref "$WORKFLOW_REF"');
  expect(toolingIdentity.run).toContain('--workflow-full-ref "$WORKFLOW_FULL_REF"');
  expect(toolingIdentity.run).toContain('--workflow-sha "$WORKFLOW_SHA"');
  for (const [preflight, distTag, ref, candidateBranch, expected] of [
    [true, "default", "refs/heads/main", "", true],
    [false, "extended-stable", "refs/heads/main", "", true],
    [false, "extended-stable", "refs/heads/extended-stable/2026.8.33", "", true],
    [false, "default", "refs/heads/main", "", true],
    [
      false,
      "extended-stable",
      `refs/tags/release-publish/${"d".repeat(12)}-12345`,
      "extended-stable/2026.8.33",
      true,
    ],
  ] as const) {
    expect(
      runInNewContext(toolingIdentity.if!, {
        github: { event_name: "workflow_dispatch", ref },
        inputs: {
          preflight_only: preflight,
          npm_dist_tag: distTag,
          release_candidate_branch: candidateBranch,
        },
      }),
    ).toBe(expected);
  }
  const sourceSetup = step(preview, "Setup Node environment");
  const preparedSetup = step(preview, "Setup trusted plugin tooling package manager");
  const preparedPlan = step(preview, "Read qualified npm preparation");
  const toolingInstall = step(preview, "Install trusted plugin tooling dependencies");
  const preparationSteps = previewSteps.filter((candidate) =>
    [sourceSetup, preparedSetup, preparedPlan, toolingInstall].includes(candidate),
  );
  for (const preparedArtifact of ["", "qualified-preparation"]) {
    const enabled = preparationSteps.filter(
      (candidate) =>
        !candidate.if ||
        runInNewContext(candidate.if, { inputs: { prepared_artifact: preparedArtifact } }),
    );
    expect(enabled.map((candidate) => candidate.name)).toEqual(
      preparedArtifact
        ? [
            "Setup trusted plugin tooling package manager",
            "Install trusted plugin tooling dependencies",
            "Read qualified npm preparation",
          ]
        : [
            "Setup Node environment",
            "Setup trusted plugin tooling package manager",
            "Install trusted plugin tooling dependencies",
          ],
    );
  }
  expect(sourceSetup.uses).toBe("./.github/actions/setup-node-env");
  expect(sourceSetup.if).toBe("inputs.prepared_artifact == ''");
  expect(preparedSetup.if).toBeUndefined();
  expect(toolingInstall.if).toBeUndefined();
  expect(preparedPlan.if).toBe("inputs.prepared_artifact != ''");
  expect(preparedSetup.uses).toBe("./.release-tooling/.github/actions/setup-pnpm-store-cache");
  expect(preparedSetup.with).toMatchObject({ "node-version": "${{ env.NODE_VERSION }}" });
  expect(previewSteps.indexOf(sourceSetup)).toBeGreaterThan(trustedIndex);
  expect(previewSteps.indexOf(preparedSetup)).toBeGreaterThan(trustedIndex);
  expect(previewSteps.indexOf(toolingInstall)).toBeGreaterThan(previewSteps.indexOf(preparedSetup));
  expect(previewSteps.indexOf(preparedPlan)).toBeGreaterThan(previewSteps.indexOf(toolingInstall));
  expect(preparedSetup.with).toMatchObject({
    "package-manager-file": ".release-tooling/package.json",
    "lockfile-path": ".release-tooling/pnpm-lock.yaml",
  });
  expect(toolingInstall["working-directory"]).toBe(".release-tooling");
  expect(toolingInstall.run).toBe(
    "pnpm install --frozen-lockfile --prefer-offline --ignore-scripts",
  );
  expect(trusted.env).toMatchObject({
    RELEASE_CANDIDATE_BRANCH:
      "${{ github.event_name == 'workflow_dispatch' && inputs.release_candidate_branch || '' }}",
    PREFLIGHT_ONLY:
      "${{ github.event_name == 'workflow_dispatch' && inputs.preflight_only || false }}",
    TRUSTED_PUBLISHER_PREFLIGHT:
      "${{ github.event_name == 'workflow_dispatch' && inputs.trusted_publisher_preflight || false }}",
    RELEASE_PUBLISH_RUN_ID:
      "${{ github.event_name == 'workflow_dispatch' && inputs.release_publish_run_id || '' }}",
    RELEASE_PUBLISH_RUN_ATTEMPT:
      "${{ github.event_name == 'workflow_dispatch' && inputs.release_publish_run_attempt || '' }}",
    SOURCE_REF: "${{ github.event_name == 'workflow_dispatch' && inputs.ref || github.sha }}",
    WORKFLOW_REF: "${{ github.ref }}",
    WORKFLOW_SHA: "${{ github.workflow_sha }}",
  });
  const requirement = trusted.env?.REQUIRE_NPM_PUBLISH_ENVIRONMENT;
  if (requirement === undefined) {
    throw new Error("npm-publish tag requirement is missing.");
  }
  for (const [preflight, oidc, required] of [
    [false, false, true],
    [true, true, true],
    [true, false, false],
  ]) {
    expect(
      runInNewContext(requirement.replace(/^\$\{\{|\}\}$/gu, ""), {
        github: { event_name: "workflow_dispatch" },
        inputs: { preflight_only: preflight, trusted_publisher_preflight: oidc },
      }),
    ).toBe(required);
  }
});

it.each([
  ["refs/heads/main", false, false, false],
  ["refs/heads/release/2026.9.1", false, false, false],
  ["refs/heads/tideclaw/alpha/2026-09-25-1200Z", false, false, false],
  ["refs/tags/release-publish/bbbbbbbbbbbb-123", false, false, true],
  ["refs/heads/main", true, false, true],
  ["refs/heads/main", true, true, false],
  ["refs/tags/release-publish/bbbbbbbbbbbb-123", true, true, true],
] as const)(
  "enforces npm-publish tag admission before planning: %s/%s/%s",
  (ref, preflight, oidc, admitted) => {
    const result = runPublishBranchPolicy(
      `
import sys, types
class GitFailure(Exception):
    pass
sys.modules["ci_git_owner"] = types.SimpleNamespace(
    GitFailure=GitFailure,
    git_output=lambda *args: "${"a".repeat(40)}",
    run_git=lambda *args, **kwargs: None,
)
`,
      {
        REQUIRE_NPM_PUBLISH_ENVIRONMENT: String(!preflight || oidc),
        WORKFLOW_REF: ref,
        PREFLIGHT_ONLY: String(preflight),
        TRUSTED_PUBLISHER_PREFLIGHT: String(oidc),
      },
    );
    expect(result.status, result.stderr).toBe(admitted ? 0 : 1);
    if (!admitted) {
      expect(result.stderr).toContain("--ref release-publish/");
      expect(result.stderr).toContain("ensureReleasePublishToolingTag");
    }
  },
);

it("prepares and independently reads back immutable package evidence", () => {
  const parsed = workflow();
  const raw = readFileSync(workflowPath, "utf8");
  expect(raw.match(/--npm-dist-tag "\$\{NPM_DIST_TAG\}"/gu)).toHaveLength(2);
  const expectedOverride =
    "${{ inputs.npm_dist_tag == 'extended-stable' && inputs.npm_dist_tag || '' }}";
  expect(
    step(parsed.jobs?.preview_plugin_pack, "Prepare immutable npm preflight artifact").env,
  ).toMatchObject({ OPENCLAW_PLUGIN_NPM_PUBLISH_TAG: expectedOverride });
  const preflightCheckout = step(
    parsed.jobs?.preview_plugin_pack,
    "Checkout trusted packaging tooling",
  );
  expect(preflightCheckout.with).toMatchObject({
    ref: "${{ github.workflow_sha }}",
    path: ".release-tooling",
    "persist-credentials": false,
  });
  expect(preflightCheckout.with).not.toHaveProperty("sparse-checkout");
  const preview = parsed.jobs?.preview_plugin_pack;
  expect(preview?.if).toContain("inputs.preflight_only");
  expect(preview?.if).toContain("!inputs.trusted_publisher_preflight");
  expect(preview?.strategy?.matrix?.plugin).toContain("all_matrix");

  const prepare = step(preview, "Prepare immutable npm preflight artifact");
  expect(prepare.env?.ARTIFACT_NAME).toBe(
    "plugin-npm-package-source-${{ needs.preview_plugins_npm.outputs.ref_revision }}-${{ matrix.plugin.extensionId }}",
  );
  expect(prepare.if).toBeUndefined();
  expect(
    preview?.steps?.filter((entry) => entry.run?.includes("plugin-npm-publish.sh")),
  ).toHaveLength(1);

  const upload = step(preview, "Upload immutable npm preflight artifact");
  expect(upload.uses).toBe("actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9");
  expect(upload.with).toMatchObject({
    "compression-level": 0,
    "if-no-files-found": "error",
    overwrite: true,
    "retention-days": 30,
  });

  const verify = parsed.jobs?.verify_plugin_npm_preflight;
  expect(verify?.needs).toEqual(["preview_plugins_npm", "preview_plugin_pack"]);
  expect(verify?.if).toContain("!inputs.trusted_publisher_preflight");
  expect(verify?.strategy?.matrix?.plugin).toContain("all_matrix");
  expect(verify?.name).toBe("Preflight plugin npm package (${{ matrix.plugin.packageName }})");
  const trustedCheckout = step(verify, "Checkout trusted npm preflight tooling");
  expect(trustedCheckout.with?.ref).toBe("${{ github.workflow_sha }}");
  const download = step(verify, "Download immutable npm preflight artifact");
  expect(download.uses).toBe("actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333");
  expect(download.with?.name).toBe(
    "plugin-npm-package-source-${{ needs.preview_plugins_npm.outputs.ref_revision }}-${{ matrix.plugin.extensionId }}",
  );

  const route = step(verify, "Verify npm publication route readiness");
  expect(route.env).toMatchObject({
    EXPECTED_NPM_INTEGRITY: "${{ steps.publication_artifact.outputs.npm_integrity }}",
    EXPECTED_NPM_SHASUM: "${{ steps.publication_artifact.outputs.npm_shasum }}",
  });

  const evidence = step(verify, "Create immutable plugin npm publication evidence");
  expect(evidence.env?.PUBLISH_ROUTE).toBe("${{ steps.publication_route.outputs.route }}");
  const evidenceUpload = step(verify, "Upload immutable plugin npm preflight evidence");
  expect(evidenceUpload.with?.name).toBe("${{ steps.preflight_evidence.outputs.artifact_name }}");
  expect(evidenceUpload.with?.path).toBe("${{ steps.preflight_evidence.outputs.artifact_path }}/*");
});

it("makes every publication capability unreachable in preflight mode", () => {
  const parsed = workflow();
  for (const jobName of [
    "validate_release_publish_approval",
    "publish_plugins_npm",
    "verify_plugins_npm",
  ]) {
    expect(parsed.jobs?.[jobName]?.if, jobName).toContain("!inputs.preflight_only");
    expect(parsed.jobs?.[jobName]?.if, jobName).not.toContain("trusted_publisher_preflight");
  }

  for (const jobName of [
    "preview_plugins_npm",
    "preview_plugin_pack",
    "verify_plugin_npm_preflight",
  ]) {
    const job = parsed.jobs?.[jobName];
    expect(job?.environment, jobName).toBeUndefined();
    expect(job?.permissions?.["id-token"], jobName).not.toBe("write");
    const serialized = JSON.stringify(job);
    expect(serialized, jobName).not.toContain("secrets.");
    expect(serialized, jobName).not.toContain("plugin-npm-publish.sh --publish");
    expect(serialized, jobName).not.toMatch(/\bnpm publish\b/u);
    expect(serialized, jobName).not.toMatch(/\bnpm dist-tag\b/u);
    expect(serialized.replaceAll("clawHub: false", ""), jobName).not.toMatch(/\bclawhub\b/iu);
    expect(serialized, jobName).not.toMatch(/\b(?:android|macos|windows)\b/iu);
  }
});

it("runs one trusted-publisher exchange job directly after selected-package planning", () => {
  const parsed = workflow();
  expect(parsed.on?.push?.paths).not.toContain("scripts/npm-trusted-publisher-preflight.mjs");
  expect(readFileSync(workflowPath, "utf8")).toContain(
    "inputs.preflight_only && inputs.trusted_publisher_preflight && format('Plugin NPM Trusted Publisher Preflight",
  );
  expect(readFileSync(workflowPath, "utf8")).toContain("Plugin NPM Artifact Preflight");
  const oidc = parsed.jobs?.trusted_publisher_preflight;
  expect(oidc?.name).toBe("Trusted publisher OIDC exchange");
  expect(oidc?.needs).toBe("preview_plugins_npm");
  expect(oidc?.if).toContain("inputs.preflight_only");
  expect(oidc?.if).toContain("inputs.trusted_publisher_preflight");
  expect(oidc?.if).toContain("has_selection == 'true'");
  expect(oidc?.environment).toBe("npm-publish");
  expect(evaluateWorkflowRunner(oidc?.["runs-on"])).toBe("ubuntu-latest");
  expect(oidc?.permissions).toEqual({ contents: "read", "id-token": "write" });
  expect(oidc?.strategy).toBeUndefined();
  expect(step(oidc, "Checkout trusted OIDC preflight tooling").with).toMatchObject({
    "persist-credentials": false,
    ref: "${{ github.workflow_sha }}",
  });
  expect(step(oidc, "Setup trusted Node").with?.["node-version"]).toBe("${{ env.NODE_VERSION }}");
  const exchange = step(oidc, "Verify npm trusted-publisher exchange");
  expect(oidc?.env?.PLUGIN_MATRIX).toBe("${{ needs.preview_plugins_npm.outputs.all_matrix }}");
  expect(exchange.run).toContain(
    'import { preflightNpmTrustedPublisher } from "./.release-tooling/scripts/npm-trusted-publisher-preflight.mjs"',
  );
  expect(exchange.run).toContain("await preflightNpmTrustedPublisher(entry?.packageName)");
  const serialized = JSON.stringify(oidc);
  expect(serialized).not.toContain("secrets.");
  expect(serialized).not.toContain("NPM_TOKEN");
  expect(serialized).not.toMatch(/\bnpm publish\b/u);
  expect(serialized).not.toMatch(/\bnpm dist-tag\b/u);
});

it("routes publication recovery through the read-only trusted-publisher preflight", () => {
  const guidance = readFileSync(publicationRecoveryPath, "utf8");
  const recoveryGuidance = guidance
    .split("Before resuming regular plugin npm publication", 2)[1]
    ?.split("Publication records distinguish", 1)[0];
  const recoveryCommand = recoveryGuidance?.split("```bash", 2)[1]?.split("```", 1)[0];
  expect(recoveryGuidance).toContain("npm-token-bootstrap");
  expect(recoveryGuidance).toContain("If no recovered package uses `npm-oidc`, skip this check.");
  expect(recoveryGuidance).toContain("For extended-stable recovery");
  expect(recoveryCommand).toBeDefined();
  expect(recoveryCommand).toContain("--ref release-publish/<tooling-sha12>-<epoch>");
  expect(recoveryCommand).toContain("-f preflight_only=true");
  expect(recoveryCommand).toContain("-f trusted_publisher_preflight=true");
  expect(recoveryCommand).toContain("-f publish_scope=selected");
  expect(recoveryCommand).toContain("-f plugins=<comma-separated-npm-oidc-package-names>");
  expect(recoveryCommand).not.toContain("publish_scope=all-publishable");
  expect(recoveryCommand).not.toContain("npm_dist_tag=extended-stable");
  expect(recoveryCommand).not.toContain("release_publish_run_id");
  const deferredCommand = recoveryGuidance
    ?.split("A regular release parent", 2)[1]
    ?.split("```bash", 2)[1]
    ?.split("```", 1)[0];
  expect(deferredCommand).toContain("-f preflight_only=false");
  expect(deferredCommand).toContain("-f publish_scope=selected");
  expect(deferredCommand).toContain("-f plugins=<comma-separated-deferred-package-names>");
  expect(deferredCommand).toContain("-f ref=<exact-40-character-release-sha>");
  expect(deferredCommand).not.toContain("release_publish_run_id");
  expect(recoveryGuidance).toContain("Reconcile every checkpoint independently");
  const extendedCommand = recoveryGuidance
    ?.split("For extended-stable recovery", 2)[1]
    ?.split("```bash", 2)[1]
    ?.split("```", 1)[0];
  expect(extendedCommand).toBeDefined();
  expect(extendedCommand).toContain(
    "--ref release-publish/<trusted-current-main-tooling-sha12>-<epoch>",
  );
  expect(extendedCommand).toContain("-f preflight_only=true");
  expect(extendedCommand).toContain("-f trusted_publisher_preflight=true");
  expect(extendedCommand).toContain("-f publish_scope=all-publishable");
  expect(extendedCommand).toContain("-f ref=<exact-canonical-extended-stable-branch-tip-sha>");
  expect(extendedCommand).toContain("-f npm_dist_tag=extended-stable");
  expect(extendedCommand).not.toContain("-f plugins=");
  expect(extendedCommand).not.toContain("release_candidate_branch");
  expect(extendedCommand).not.toContain("release_publish_run_id");
});

it("publishes extended-stable with OIDC only and verifies every package tag", () => {
  const parsed = workflow();
  const publishJob = parsed.jobs?.publish_plugins_npm;
  const publishStep = (name: string) => step(publishJob, name);
  const publish = publishStep("Publish with trusted publisher");
  expect(publish.env).toMatchObject({
    TARBALL_PATH: "${{ steps.publication_evidence.outputs.tarball_path }}",
    PUBLISH_TAG: "${{ steps.publication_evidence.outputs.publish_tag }}",
  });
  expect(publish["working-directory"]).toBeUndefined();
  expect(publish.env?.NODE_AUTH_TOKEN).toBeUndefined();
  expect(publish.env?.NPM_TOKEN).toBeUndefined();
  expect(publishStep("Authorize bootstrap release").if).toBe(
    "steps.publication_evidence.outputs.publish_route == 'npm-token-bootstrap'",
  );
  expect(publishStep("Verify immutable npm registry readback").run).toContain(
    '--publish-tag "$PUBLISH_TAG"',
  );
  expect(publishJob?.permissions?.attestations).toBe("read");
  const approval = publishStep("Download stable npm bootstrap approval");
  expect(approval.with?.name).toContain(
    "${{ inputs.release_publish_run_id }}-${{ inputs.release_publish_run_attempt }}",
  );
  for (const stepName of ["Publish with trusted publisher", "Publish approved bootstrap tarball"]) {
    expect(publishStep(stepName).run, stepName).toContain(
      'timeout --signal=TERM --kill-after=10s 300s npm publish "$TARBALL_PATH"',
    );
  }
  const bootstrapCheck = publishStep("Check immutable npm package version");
  expect(bootstrapCheck.run).toContain("plugin-npm-prepared-release.mjs registry");
  expect(bootstrapCheck.run).toContain('--tarball "$TARBALL_PATH"');
  expect(bootstrapCheck.run).toContain('--allow-missing true --github-output "$GITHUB_OUTPUT"');
  const bootstrap = publishStep("Publish approved bootstrap tarball");
  expect(bootstrap.if).toContain("npm-token-bootstrap");
  expect(bootstrap.if).toContain("steps.npm_package_version.outputs.already_published != 'true'");
  expect(bootstrap.env?.NPM_TOKEN).toBe("${{ secrets.NPM_TOKEN }}");
  expect(bootstrap.env?.PACKAGE_NAME).toContain("publication_evidence.outputs.package_name");
  expect(bootstrap.run).toContain("NPM_CONFIG_USERCONFIG");
  expect(bootstrap.run).toContain("unset NODE_AUTH_TOKEN NPM_TOKEN NODE_OPTIONS");
  expect(bootstrap.run).toContain("--ignore-scripts");
  expect(bootstrap.run).not.toContain("bash scripts/plugin-npm-publish.sh");

  expect(publishStep("Checkout trusted publication tooling").with?.ref).toBe(
    "${{ github.workflow_sha }}",
  );
  expect(
    publishJob?.steps?.some((entry) => entry.uses === "./.github/actions/setup-node-env"),
  ).toBe(false);
  expect(step(parsed.jobs?.preview_plugin_pack, "Qualify packed plugin runtime").run).toContain(
    "collectPluginNpmPublishedRuntimeErrors",
  );
  expect(publishStep("Verify immutable npm registry readback").run).toContain(
    "plugin-npm-prepared-release.mjs registry",
  );
  expect(publishJob?.steps?.some((entry) => entry.with?.path === ".publication-target")).toBe(
    false,
  );
  expect(parsed.jobs?.reconcile_plugins_npm).toBeUndefined();
  expect(readFileSync(workflowPath, "utf8")).not.toContain(
    'npm dist-tag add "${PACKAGE_NAME}@${PACKAGE_VERSION}" extended-stable',
  );

  const verify = parsed.jobs?.verify_plugins_npm;
  expect(verify?.needs).toEqual(["preview_plugins_npm", "publish_plugins_npm"]);
  expect(verify?.if).toContain("always()");
  expect(verify?.if).toContain("has_candidates == 'false'");
  expect(verify?.strategy?.matrix?.plugin).toContain("all_matrix");
});
