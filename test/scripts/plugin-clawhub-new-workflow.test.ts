import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { requirePublishedBootstrap } from "../../scripts/recover-clawhub-bootstrap-readback.mjs";

type Step = {
  env?: Record<string, string>;
  if?: string;
  name?: string;
  run?: string;
  uses?: string;
  with?: Record<string, boolean | string>;
};

type Job = {
  environment?: string;
  if?: string;
  name?: string;
  outputs?: Record<string, string>;
  permissions?: Record<string, string>;
  steps?: Step[];
  "timeout-minutes"?: number;
};

type Workflow = {
  concurrency?: { group: string; "cancel-in-progress": boolean };
  jobs?: Record<string, Job>;
  on?: {
    workflow_dispatch?: {
      inputs?: Record<string, { required?: boolean }>;
    };
  };
};

const source = readFileSync(".github/workflows/plugin-clawhub-new.yml", "utf8");
const workflow = parse(source) as Workflow;
const jobs = workflow.jobs ?? {};
const materializerSource =
  readFileSync("scripts/materialize-clawhub-cli.sh", "utf8") +
  readFileSync("scripts/lib/materialize-pinned-cli.sh", "utf8");
const clawhubCliPackage = JSON.parse(
  readFileSync(".github/release/clawhub-cli/package.json", "utf8"),
) as { dependencies?: Record<string, string> };
const clawhubCliLockBytes = readFileSync(".github/release/clawhub-cli/package-lock.json");
const clawhubCliLock = JSON.parse(clawhubCliLockBytes.toString("utf8")) as {
  packages?: Record<string, { integrity?: string; version?: string }>;
};

function job(name: string): Job {
  const value = jobs[name];
  expect(value, `missing ${name}`).toBeDefined();
  return value ?? {};
}

function step(jobValue: Job, name: string): Step {
  const value = jobValue.steps?.find((entry) => entry.name === name);
  expect(value, `missing step ${name}`).toBeDefined();
  return value ?? {};
}

describe("Plugin ClawHub New workflow", () => {
  it("isolates validation runs while serializing publication of the same target", () => {
    expect(workflow.concurrency).toEqual({
      group:
        "plugin-clawhub-new-${{ inputs.dry_run && format('dry-run-{0}', github.run_id) || github.event_name == 'workflow_dispatch' && inputs.ref || github.sha }}",
      "cancel-in-progress": false,
    });
  });

  it("binds trusted-main workflow code to an exact release target SHA", () => {
    expect(workflow.on?.workflow_dispatch?.inputs?.ref?.required).toBe(true);
    for (const input of [
      "bootstrap_workflow_sha",
      "release_tag",
      "release_publish_run_id",
      "release_publish_run_attempt",
      "release_publish_branch",
      "pretag_validation",
    ]) {
      expect(workflow.on?.workflow_dispatch?.inputs?.[input]?.required, input).toBe(false);
    }
    const resolve = job("resolve_bootstrap_plan");
    const checkout = step(resolve, "Checkout");
    expect(checkout.with?.ref).toBe("${{ github.sha }}");
    const guard = step(resolve, "Require trusted workflow source").run ?? "";
    expect(guard).toContain('WORKFLOW_REF}" == "refs/heads/main"');
    expect(guard).toContain("refs/tags/release-publish/");
    expect(guard).toContain(
      "Plugin ClawHub New workflow SHA does not match the parent-approved trusted-main SHA.",
    );
    const target = step(resolve, "Resolve checked-out ref").run ?? "";
    expect(target).toContain('[[ "${TARGET_REF}" =~ ^[a-f0-9]{40}$ ]]');
    expect(target).toContain('git rev-parse "refs/tags/${RELEASE_TAG}^{commit}"');
    expect(target).toContain(
      "Plugin ClawHub bootstrap target ${TARGET_REF} does not match ${RELEASE_TAG} (${tag_sha}).",
    );
    expect(target).toContain('git fetch --depth=1 --no-tags origin "${TARGET_REF}"');
  });

  it("enforces trusted-main ancestry from a shallow workflow checkout", () => {
    const guard = step(job("resolve_bootstrap_plan"), "Require trusted workflow source").run ?? "";
    const fixture = mkdtempSync(path.join(tmpdir(), "plugin-clawhub-new-guard-"));
    const repo = path.join(fixture, "checkout");
    try {
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", fixture, ...args], {
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "t",
            GIT_AUTHOR_EMAIL: "t@example.com",
            GIT_COMMITTER_NAME: "t",
            GIT_COMMITTER_EMAIL: "t@example.com",
          },
        }).trim();
      git("init", "-q");
      const tree = git("mktree");
      const approved = git("commit-tree", "--no-gpg-sign", tree, "-m", "approved");
      const head = git("commit-tree", "--no-gpg-sign", tree, "-p", approved, "-m", "recovery");
      git("symbolic-ref", "HEAD", "refs/heads/main");
      git("update-ref", "HEAD", head);
      git("clone", "--depth=1", "--no-tags", pathToFileURL(fixture).href, repo);
      expect(git("-C", repo, "rev-parse", "--is-shallow-repository")).toBe("true");
      expect(spawnSync("git", ["-C", repo, "cat-file", "-e", approved]).status).not.toBe(0);
      mkdirSync(path.join(repo, "scripts"));
      copyFileSync(
        "scripts/plugin-release-branch-admission.py",
        path.join(repo, "scripts/plugin-release-branch-admission.py"),
      );
      writeFileSync(
        path.join(fixture, "gh"),
        `#!/bin/bash
case "\${!#}" in
  "repos/test/bootstrap/compare/${approved}...${head}?per_page=1&page=2") echo ahead ;;
  "repos/test/bootstrap/compare/${"f".repeat(40)}...${head}?per_page=1&page=2") echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
  *) echo 'unexpected compare request' >&2; exit 2 ;;
esac
`,
        { mode: 0o700 },
      );
      const runStep = (script: string, env: Record<string, string>) =>
        spawnSync("bash", ["-c", script], {
          cwd: repo,
          encoding: "utf8",
          env: {
            ...process.env,
            CI_GIT_OWNER: path.resolve(".github/actions/git-owner/owner.py"),
            GITHUB_REPOSITORY: "test/bootstrap",
            GITHUB_WORKSPACE: repo,
            PATH: `${fixture}:${process.env.PATH}`,
            ...env,
          },
        });
      const run = (actor: string, approvedSha: string, workflowRef = "refs/heads/main") =>
        runStep(guard, {
          APPROVED_WORKFLOW_SHA: approvedSha,
          GITHUB_ACTOR: actor,
          PRETAG_VALIDATION: "false",
          WORKFLOW_REF: workflowRef,
          WORKFLOW_SHA: head,
        });

      const recovery = run("steipete", approved);
      expect(recovery.status, recovery.stderr).toBe(0);
      const parentDispatch = run("github-actions[bot]", head);
      expect(parentDispatch.status, parentDispatch.stderr).toBe(0);
      expect(run("github-actions[bot]", approved).stderr).toContain(
        "does not match the parent-approved trusted-main SHA",
      );
      expect(run("steipete", "f".repeat(40)).stderr).toContain(
        "requires trusted main to contain the parent-approved SHA",
      );
      expect(run("steipete", approved, "refs/heads/release/2026.9.6").stderr).toContain(
        "requires trusted main or the protected SHA-pinned release-publish tag",
      );
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("plans the bootstrap without dependencies in the target checkout", () => {
    const planJob = job("resolve_bootstrap_plan");
    const root = mkdtempSync(path.join(tmpdir(), "plugin-clawhub-new-plan-"));
    const tooling = path.join(root, ".release-tooling");
    const outputPath = path.join(root, "output");
    const candidate = {
      channel: "beta",
      packageDir: "extensions/example",
      packageName: "@openclaw/example",
      publishTag: "beta",
      version: "2026.12.21-beta.2",
    };
    const plan = {
      all: [candidate],
      bootstrapCandidates: [candidate],
      candidates: [],
      missingTrustedPublisher: [],
      warnings: [],
    };
    try {
      mkdirSync(path.join(tooling, "scripts"), { recursive: true });
      symlinkSync(path.resolve("scripts/tsx.mjs"), path.join(tooling, "scripts/tsx.mjs"));
      writeFileSync(path.join(tooling, "tsconfig.json"), "{}");
      writeFileSync(
        path.join(tooling, "scripts/plugin-clawhub-release-check.ts"),
        'enum Result { Ok = "metadata ok" }\nconsole.log(Result.Ok);\n',
      );
      writeFileSync(
        path.join(tooling, "scripts/plugin-clawhub-release-plan.ts"),
        `enum Result { Plan = ${JSON.stringify(JSON.stringify(plan))} }\nconsole.log(Result.Plan);\n`,
      );
      const run = (name: string) =>
        spawnSync("bash", ["-c", step(planJob, name).run ?? ""], {
          cwd: root,
          encoding: "utf8",
          env: {
            ...process.env,
            GITHUB_OUTPUT: outputPath,
            GITHUB_STEP_SUMMARY: path.join(root, "summary"),
            GITHUB_WORKSPACE: root,
            RELEASE_PLUGINS: candidate.packageName,
            TSX_TSCONFIG_PATH: path.join(tooling, "tsconfig.json"),
          },
        });

      const check = run("Validate publishable plugin metadata");
      expect(check.status, check.stderr).toBe(0);
      expect(check.stdout).toContain("metadata ok");
      const resolved = run("Resolve plugin bootstrap plan");
      expect(resolved.status, resolved.stderr).toBe(0);
      expect(readFileSync(outputPath, "utf8")).toContain("has_bootstrap_candidates=true");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("supports a secretless pre-tag validation mode without tag or parent approval", () => {
    const resolveRun = step(job("resolve_bootstrap_plan"), "Resolve checked-out ref").run ?? "";
    expect(resolveRun).toContain('[[ "${PRETAG_VALIDATION}" == "true" ]]');
    expect(resolveRun).toContain(
      "Plugin ClawHub pre-tag validation must not include a release tag or parent approval tuple.",
    );
    expect(resolveRun).toContain(
      "Plugin ClawHub pre-tag validation target must be reachable from main or release/*.",
    );
    expect(resolveRun).toContain("Plugin ClawHub pre-tag validation requires dry_run=true.");

    const approval = job("validate_release_publish_approval");
    expect(approval.if).toContain("inputs.pretag_validation != true");
    for (const jobName of ["validate_bootstrap_trusted_publisher_cli", "pack_bootstrap_plugins"]) {
      const validationJob = job(jobName);
      expect(validationJob.if).toContain("inputs.pretag_validation == true");
      expect(validationJob.environment).toBeUndefined();
      expect(JSON.stringify(validationJob)).not.toContain("secrets.");
      expect(JSON.stringify(validationJob)).not.toContain("--publish-packed");
    }
    const protectedValidation = job("validate_bootstrap_artifact");
    expect(protectedValidation.if).toContain("inputs.pretag_validation == true");
    expect(JSON.stringify(protectedValidation)).not.toContain("--publish-packed");
    expect(JSON.stringify(protectedValidation)).not.toContain("trusted-publisher set");

    const publish = job("publish_bootstrap_plugins");
    expect(publish.if).toContain("inputs.pretag_validation != true");
    expect(publish.if).toContain("inputs.dry_run != true");
  });

  it("only recovers a proven publication followed by a failed readback", () => {
    const recovery = job("recover_bootstrap_readback");
    expect(recovery.permissions).toEqual({ actions: "read", contents: "read" });
    expect(recovery.environment).toBe("clawhub-plugin-bootstrap");
    expect(job("publish_bootstrap_plugins").if).toContain("inputs.readback_run_id == ''");
    for (const planningStep of [
      "Setup Node environment",
      "Checkout trusted planning tooling",
      "Install trusted plugin tooling dependencies",
      "Validate publishable plugin metadata",
      "Resolve plugin bootstrap plan",
    ]) {
      expect(step(job("resolve_bootstrap_plan"), planningStep).if).toBe(
        "inputs.readback_run_id == ''",
      );
    }
    const env = { READBACK_RUN_ID: "32", RELEASE_TAG: "v2026.7.1-beta.3", RELEASE_PARENT: "31/1" };
    const run = {
      id: 32,
      run_attempt: 1,
      head_sha: "a".repeat(40),
      status: "completed",
      conclusion: "failure",
      display_title: "plugin-clawhub-new.yml [v2026.7.1-beta.3] publish parent=31/1",
      repository: { full_name: "openclaw/openclaw" },
      head_branch: "main",
      path: ".github/workflows/plugin-clawhub-new.yml",
      event: "workflow_dispatch",
    };
    const publication = {
      name: "Publish exact ClawHub bootstrap artifacts",
      conclusion: "success",
    };
    const binding = { run_id: 32, run_attempt: 1, head_sha: run.head_sha, status: "completed" };
    const sourceJobs = {
      total_count: 3,
      jobs: [
        { ...binding, name: "Validate release publish approval", conclusion: "success" },
        { ...binding, name: "Validate immutable bootstrap handoff", conclusion: "success" },
        {
          ...binding,
          name: "publish_bootstrap_plugins",
          conclusion: "failure",
          steps: [
            publication,
            { name: "Verify exact ClawHub registry artifact bytes", conclusion: "failure" },
            { name: "Upload ClawHub bootstrap readback evidence", conclusion: "skipped" },
          ],
        },
      ],
    };
    expect(requirePublishedBootstrap(run, sourceJobs, env)).toBe("refs/heads/main");
    const tagged = { ...run, head_branch: "release-publish/aaaaaaaaaaaa-123" };
    const approved = { ...env, APPROVED_WORKFLOW_SHA: run.head_sha };
    expect(requirePublishedBootstrap(tagged, sourceJobs, approved)).toBe(
      `refs/tags/${tagged.head_branch}`,
    );
    expect(() => requirePublishedBootstrap(tagged, sourceJobs, env)).toThrow("approved SHA-pinned");
    expect(() =>
      requirePublishedBootstrap(
        { ...tagged, head_branch: "release-publish/bbbbbbbbbbbb-123" },
        sourceJobs,
        approved,
      ),
    ).toThrow("approved SHA-pinned");
    expect(() =>
      requirePublishedBootstrap(run, sourceJobs, { ...env, RELEASE_PARENT: "31/2" }),
    ).toThrow("original failed");
    const wait = "Wait for ClawHub publication checks";
    const waitJobs = {
      ...sourceJobs,
      jobs: sourceJobs.jobs.map((sourceJob) =>
        "steps" in sourceJob
          ? {
              ...sourceJob,
              id: 45,
              steps: [
                publication,
                {
                  name: wait,
                  conclusion: "failure",
                  started_at: "2026-12-23T12:49:09Z",
                  completed_at: "2026-12-23T13:19:09Z",
                },
                { name: "Verify exact ClawHub registry artifact bytes", conclusion: "skipped" },
                { name: "Upload ClawHub bootstrap readback evidence", conclusion: "skipped" },
              ],
            }
          : sourceJob,
      ),
    };
    const command = `##[group]Run ${step(job("publish_bootstrap_plugins"), wait).run?.trim()}`;
    const readWait = (output: string, label = wait, marker = command, time = "13:19:09") =>
      requirePublishedBootstrap(run, waitJobs, { ...env, RELEASE_PLUGINS: "@openclaw/meta" }, () =>
        [
          "##[group]Run another step",
          "##[endgroup]",
          marker,
          "##[endgroup]",
          ...output.split("\n"),
          "##[error]Process completed with exit code 1.",
          "##[group]Post job cleanup.",
        ]
          .map((line) => `publish_bootstrap_plugins\t${label}\t2026-12-23T${time}.3016240Z ${line}`)
          .join("\n"),
      );
    const pending =
      "ClawHub publication of @openclaw/meta@2026.7.1-beta.3 is still pending (last read: pending, attempt a123). Retry readback, not publication.";
    expect(readWait(pending)).toBe("refs/heads/main");
    expect(readWait(pending, "UNKNOWN STEP")).toBe("refs/heads/main");
    expect(() => readWait(pending, "UNKNOWN STEP", command, "13:19:10")).toThrow("ambiguous");
    expect(() => readWait(pending, "UNKNOWN STEP", "##[group]Run other")).toThrow("ambiguous");
    expect(() => readWait(`${pending}\n${command}`, "UNKNOWN STEP")).toThrow("ambiguous");
    expect(readWait(pending.replace("last read: pending", "last confirmed: pending"))).toBe(
      "refs/heads/main",
    );
    expect(() => readWait(pending.replace("last read: pending", "last read: HTTP 503"))).toThrow(
      "Unrecognized",
    );
    expect(() => readWait("ClawHub published @openclaw/meta@2026.7.1-beta.3.")).toThrow(
      "Missing pending",
    );
    expect(() => readWait(`${pending}\nClawHub publication failed for @openclaw/other.`)).toThrow(
      "Unrecognized",
    );
    expect(() => readWait(pending.replace("meta", "other"))).toThrow("Unrecognized");
    expect(() => readWait("ClawHub publication failed for @openclaw/meta.")).toThrow(
      "Unrecognized",
    );
    publication.conclusion = "failure";
    expect(() => requirePublishedBootstrap(run, sourceJobs, env)).toThrow("Publish exact");
  });

  it("requires an exact attested parent tuple for approved dry-run validation", () => {
    const approval = job("validate_release_publish_approval");
    expect(approval.if).not.toContain("inputs.dry_run != true");
    expect(approval.if).toContain("inputs.pretag_validation != true");
    expect(approval.permissions).toEqual({
      actions: "read",
      attestations: "read",
      contents: "read",
    });
    expect(step(approval, "Download parent ClawHub bootstrap approval").with).toMatchObject({
      name: "clawhub-bootstrap-approval-${{ inputs.release_publish_run_id }}-${{ inputs.release_publish_run_attempt }}",
      "run-id": "${{ inputs.release_publish_run_id }}",
    });
    const validation = step(approval, "Validate release publish approval run");
    expect(validation.env).toMatchObject({
      RELEASE_APPROVAL_KIND: "clawhub-bootstrap",
      CHILD_WORKFLOW_SHA: "${{ inputs.bootstrap_workflow_sha }}",
      RELEASE_PACKAGES: "${{ inputs.plugins }}",
      RELEASE_TAG: "${{ inputs.release_tag }}",
      RELEASE_TARGET_SHA: "${{ needs.resolve_bootstrap_plan.outputs.ref_revision }}",
    });
    expect(validation.run).toContain("gh attestation verify");
    expect(validation.run).toContain(
      "actions/runs/${RELEASE_PUBLISH_RUN_ID}/attempts/${EXPECTED_RUN_ATTEMPT}",
    );
    expect(validation.run).toContain("repository: .repository.full_name");
    const projection = validation.run?.match(/jq '(\{[\s\S]*?\})'/u)?.[1];
    expect(projection).toMatch(/\bpath\s*,/u);
    expect(validation.run).toContain(
      'EXPECTED_WORKFLOW_REF="refs/tags/${EXPECTED_WORKFLOW_BRANCH}"',
    );
    expect(validation.run).toContain('--source-ref "${EXPECTED_WORKFLOW_REF}"');
    expect(validation.run).toContain('--source-digest "${EXPECTED_WORKFLOW_SHA}"');
  });

  it("packs target code only in the secretless producer", () => {
    const pack = job("pack_bootstrap_plugins");
    expect(pack.name).toBe("Pack immutable ClawHub bootstrap artifacts");
    expect(pack.environment).toBeUndefined();
    expect(pack.permissions).toEqual({ actions: "read", contents: "read" });
    expect(step(pack, "Checkout").with).toMatchObject({
      ref: "${{ github.sha }}",
      "fetch-depth": 1,
    });
    expect(step(pack, "Setup Node environment").with).toMatchObject({
      "cache-mode": "off",
      "install-deps": "false",
    });
    expect(pack.steps?.map(({ name }) => name).join("\n")).toContain(
      "Setup Node environment\nInstall trusted plugin tooling dependencies\nCheckout target revision\nInstall target dependencies",
    );
    const serialized = JSON.stringify(pack);
    expect(serialized).not.toContain("secrets.");
    expect(pack.outputs).toMatchObject({
      artifact_digest: "${{ steps.upload.outputs.artifact-digest }}",
      artifact_id: "${{ steps.upload.outputs.artifact-id }}",
      artifact_name: "${{ steps.artifact.outputs.name }}",
      artifact_run_attempt: "${{ github.run_attempt }}",
      artifact_run_id: "${{ github.run_id }}",
      artifact_size: "${{ steps.upload_binding.outputs.size }}",
      clawhub_toolchain_sha256: "${{ steps.clawhub_cli.outputs.lock_sha256 }}",
    });
    expect(step(pack, "Upload immutable ClawHub bootstrap artifact").with).toMatchObject({
      archive: true,
      name: "${{ steps.artifact.outputs.name }}",
      path: "${{ runner.temp }}/clawhub-bootstrap-artifact",
    });
    const packRun = step(pack, "Pack immutable ClawHub bootstrap artifacts").run ?? "";
    expect(packRun).not.toContain('mode}" == "configure-only"');
    expect(packRun).toContain("bash .release-harness/scripts/plugin-clawhub-publish.sh --pack");
    expect(packRun).not.toContain("bash scripts/plugin-clawhub-publish.sh --pack");
    expect(packRun).not.toContain("check-plugin-npm-runtime-builds.mts");
    expect(packRun).toContain("--validate-packed");
    expect(packRun).toContain("--clawhub-toolchain-integrity");
    expect(packRun).toContain("--clawhub-toolchain-sha256");
    expect(packRun).toContain("--clawhub-toolchain-version");
  });

  it("always validates the immutable handoff without credentials, including dry runs", () => {
    const validate = job("validate_bootstrap_artifact");
    expect(validate.environment).toBe("clawhub-plugin-bootstrap");
    expect(validate.permissions).toEqual({ actions: "read", contents: "read" });
    expect(validate.if).not.toContain("inputs.dry_run != true");
    expect(JSON.stringify(validate)).not.toContain("secrets.");
    expect(validate["timeout-minutes"]).toBe(45);
    const binding =
      step(validate, "Download and verify immutable ClawHub bootstrap artifact").run ?? "";
    expect(binding).toContain("clawhub-bootstrap-artifact.mjs download");
    expect(binding).toContain('--artifact-size "${ARTIFACT_SIZE}"');
    expect(binding).toContain('--run-attempt "${ARTIFACT_RUN_ATTEMPT}"');
    expect(binding).toContain('--consumer-run-attempt "${GITHUB_RUN_ATTEMPT}"');
    expect(binding).toContain('--producer-job-name "Pack immutable ClawHub bootstrap artifacts"');
    expect(binding).toContain("--clawhub-toolchain-integrity");
    expect(binding).toContain("--clawhub-toolchain-sha256");
    expect(binding).toContain("--clawhub-toolchain-version");
    expect(step(validate, "Validate packed ClawHub package identities").run).toContain(
      "--validate-packed",
    );
    expect(step(validate, "Require configure-only registry bytes to match target").run).toContain(
      "--mode configure-only-preflight",
    );
    expect(step(validate, "Require configure-only registry bytes to match target").run).toContain(
      '--terminal-run-attempt "${GITHUB_RUN_ATTEMPT}"',
    );
    expect(step(validate, "Upload immutable bootstrap validation evidence").with?.name).toBe(
      "clawhub-bootstrap-validation-${{ github.run_id }}-${{ github.run_attempt }}",
    );
  });

  it("uses a fresh trusted-main credential job after immutable validation", () => {
    const publish = job("publish_bootstrap_plugins");
    expect(publish.environment).toBe("clawhub-plugin-bootstrap");
    expect(publish.permissions).toEqual({ actions: "read", contents: "read" });
    expect(publish.if).toContain("inputs.dry_run != true");
    expect(publish.if).toContain("inputs.pretag_validation != true");
    expect(publish.if).toContain("needs.validate_bootstrap_artifact.result == 'success'");
    expect(publish["timeout-minutes"]).toBe(120);

    const checkout = step(publish, "Checkout trusted workflow tooling");
    expect(checkout.with).toMatchObject({
      ref: "${{ github.sha }}",
      path: ".release-harness",
      "persist-credentials": false,
    });
    const uses = (publish.steps ?? []).flatMap((entry) => (entry.uses ? [entry.uses] : []));
    expect(uses).toEqual([
      "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
      "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1",
      "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
    ]);

    const binding =
      step(publish, "Download and verify immutable ClawHub bootstrap artifact").run ?? "";
    expect(binding).toContain("clawhub-bootstrap-artifact.mjs download");
    expect(binding).toContain('--artifact-size "${ARTIFACT_SIZE}"');
    expect(binding).toContain('--run-attempt "${ARTIFACT_RUN_ATTEMPT}"');
    expect(binding).toContain('--consumer-run-attempt "${GITHUB_RUN_ATTEMPT}"');
    expect(binding).toContain('--producer-job-name "Pack immutable ClawHub bootstrap artifacts"');
    expect(binding).toContain("--clawhub-toolchain-integrity");
    expect(binding).toContain("--clawhub-toolchain-sha256");
    expect(binding).toContain("--clawhub-toolchain-version");
    expect(binding).toContain('--workflow-head-branch "${WORKFLOW_HEAD_BRANCH}"');
    expect(binding).toContain('--workflow-ref "${WORKFLOW_REF}"');
  });

  it("rehashes and validates tgz identity before exposing the token", () => {
    const publish = job("publish_bootstrap_plugins");
    const names = (publish.steps ?? []).map((entry) => entry.name);
    expect(names.indexOf("Rehash immutable ClawHub bootstrap artifacts")).toBeLessThan(
      names.indexOf("Write ClawHub token config"),
    );
    expect(
      names.indexOf("Validate packed ClawHub package identities before credentials"),
    ).toBeLessThan(names.indexOf("Write ClawHub token config"));
    expect(names.indexOf("Materialize locked ClawHub CLI")).toBeLessThan(
      names.indexOf("Write ClawHub token config"),
    );
    expect(
      names.indexOf("Reconfirm configure-only registry bytes before credentials"),
    ).toBeLessThan(names.indexOf("Write ClawHub token config"));
    expect(names.indexOf("Reconfirm release tag before credentials")).toBeLessThan(
      names.indexOf("Write ClawHub token config"),
    );
    expect(step(publish, "Rehash immutable ClawHub bootstrap artifacts").run).toContain(
      ".release-harness/scripts/lib/clawhub-bootstrap-artifact.mjs verify",
    );
    expect(
      step(publish, "Validate packed ClawHub package identities before credentials").run,
    ).toContain("--validate-packed");
    expect(step(publish, "Publish exact ClawHub bootstrap artifacts").run).toContain(
      "--publish-packed",
    );
    expect(step(publish, "Publish exact ClawHub bootstrap artifacts").run).toContain(
      "verify_release_tag_target",
    );
    expect(step(publish, "Publish exact ClawHub bootstrap artifacts").run).toContain(
      "OPENCLAW_CLAWHUB_RELEASE_GIT_DIR",
    );
    expect(step(publish, "Publish exact ClawHub bootstrap artifacts").run).toContain(
      "OPENCLAW_CLAWHUB_RELEASE_TAG",
    );
    expect(step(publish, "Publish exact ClawHub bootstrap artifacts").run).toContain(
      "OPENCLAW_CLAWHUB_TARGET_SHA",
    );
    expect(step(publish, "Publish exact ClawHub bootstrap artifacts").run).toContain(
      "OPENCLAW_CLAWHUB_PACKAGE_FAMILY",
    );
  });

  it("waits for publication checks between publishing and the public readback", () => {
    const publish = job("publish_bootstrap_plugins");
    const names = (publish.steps ?? []).map((entry) => entry.name);
    const waitIndex = names.indexOf("Wait for ClawHub publication checks");
    expect(names[waitIndex - 1]).toBe("Publish exact ClawHub bootstrap artifacts");
    expect(names[waitIndex + 1]).toBe("Verify exact ClawHub registry artifact bytes");
    expect(step(publish, "Publish exact ClawHub bootstrap artifacts").run).toContain(
      'OPENCLAW_CLAWHUB_PUBLISH_RECEIPT="${receipts_dir}/',
    );
    expect(step(publish, "Wait for ClawHub publication checks").run).toContain(
      '"${RUNNER_TEMP}/clawhub-bootstrap-receipts"',
    );
  });

  it("uses one lockfile-only ClawHub CLI graph and absolute binary path", () => {
    expect(clawhubCliPackage.dependencies).toEqual({ clawhub: "0.27.0" });
    expect(clawhubCliLock.packages?.["node_modules/clawhub"]).toMatchObject({
      integrity:
        "sha512-C8iIFtKZ2s2b8lS8LL70aDkYAzZ0Q1W4P816shyFz80gm4FJe2J3Df+Y7NqooryR7N6nuL5V7uPf+3QXorKsbQ==",
      version: "0.27.0",
    });
    expect(materializerSource).toContain("npm ci");
    expect(materializerSource).toContain('cd "${destination}"');
    expect(materializerSource).not.toContain('--prefix "${destination}"');
    expect(materializerSource).toContain("--ignore-scripts");
    expect(materializerSource).toContain("--omit=dev");
    const lockSha256 = createHash("sha256").update(clawhubCliLockBytes).digest("hex");
    expect(materializerSource).toContain(`expected_lock_sha256="${lockSha256}"`);
    expect(materializerSource).toContain("lock_sha256=");
    expect(materializerSource).toContain("integrity=${cli_integrity}");
    expect(materializerSource).toContain("cli=${cli}");
    expect(source).not.toContain("npm exec");
    expect(source).not.toMatch(/\bnpm\s+install\b/u);
    expect(source).not.toContain("CLAWHUB_CLI_PACKAGE");
    expect(source).toContain("OPENCLAW_CLAWHUB_CLI: ${{ steps.clawhub_cli.outputs.cli }}");
    expect(source).toContain('"${OPENCLAW_CLAWHUB_CLI}" package trusted-publisher set');
  });
});
