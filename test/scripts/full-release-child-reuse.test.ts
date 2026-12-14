import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import JSZip from "jszip";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  compareReleaseJobsByName,
  releaseChildSpec,
} from "../../scripts/full-release-validation-policy.mjs";
import { canonicalizeJsonValue } from "../../scripts/lib/canonical-json.mjs";
import { releaseChildDispatchInputs } from "../../scripts/lib/full-release-child-request.mjs";
import {
  discoverReusableReleaseChild,
  validateReusableReleaseChild,
} from "../../scripts/lib/full-release-child-reuse.mjs";
import { createReleaseEvidenceReplay } from "../../scripts/lib/release-evidence-replay.mjs";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

// Keep promise-based retry sleeps on the same clock as the deadline assertions.
vi.mock("node:timers/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:timers/promises")>()),
  setTimeout: (delay: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, delay);
    }),
}));

const REPOSITORY = "openclaw/openclaw";
const TOOLING = "a".repeat(40);
const TARGET = "b".repeat(40);
const PUBLISHER = "Seal full release child evidence / Seal child receipt";
const NOW = Date.parse("2026-09-23T12:00:00Z");
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const testNodeExecPath = resolveTestNodeExecPath();
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function digest(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}

function jsonDigest(value: unknown) {
  return digest(JSON.stringify(canonicalizeJsonValue(value)));
}

async function fixture(
  role = "normalCi",
  dispatchInputs?: Record<string, string>,
  workflowSha = TOOLING,
  workloadJobCount = 2,
) {
  const { workflow, suffix, displayName } = releaseChildSpec(role);
  const workflowRef = workflowSha === TARGET ? `release-ci/${TARGET.slice(0, 12)}-123` : "main";
  const dispatchId = `full-release-validation-77-1${suffix}`;
  const inputs: Record<string, string> =
    dispatchInputs ??
    (role === "pluginPrereleaseCandidate"
      ? { target_ref: TARGET, phase: "candidate", candidate_artifact_json: '{"id":"801"}' }
      : { target_ref: TARGET, release_scope: "full" });
  const request = {
    repository: REPOSITORY,
    targetSha: TARGET,
    workflowSha,
    role,
    inputs,
  };
  const run = {
    id: 101,
    run_attempt: 1,
    event: "workflow_dispatch",
    path: `.github/workflows/${workflow}@refs/heads/${workflowRef}`,
    display_title: `${displayName} ${dispatchId}`,
    head_branch: workflowRef,
    head_sha: workflowSha,
    status: "completed",
    conclusion: "success",
    repository: { full_name: REPOSITORY, id: 1 },
    head_repository: { full_name: REPOSITORY, id: 1 },
    actor: { login: "github-actions[bot]" },
    triggering_actor: { login: "github-actions[bot]" },
  };
  const parent = {
    ...run,
    id: 77,
    run_attempt: 1,
    path: ".github/workflows/full-release-validation.yml",
    status: "completed",
    conclusion: "failure" as string | null,
  };
  const rawJob = (id: number, name: string) => ({
    id,
    name,
    run_id: 101,
    run_attempt: 1,
    head_sha: workflowSha,
    status: "completed",
    conclusion: "success",
    started_at: "2026-09-23T00:00:00Z",
    completed_at: "2026-09-23T00:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/actions/runs/101/job/${id}`,
    steps: [] as { name: string; status: string; conclusion: string }[],
  });
  const jobs = [
    ...Array.from({ length: workloadJobCount }, (_, index) =>
      rawJob(index + 1, ["node tests", "resolve target"][index] ?? `workload ${index + 1}`),
    ),
    rawJob(workloadJobCount + 1, PUBLISHER),
  ];
  jobs.at(-1)!.steps = [
    "Checkout trusted child evidence tooling",
    "Seal exact child attempt evidence",
    "Upload sealed child evidence",
  ].map((name) => ({ name, status: "completed", conclusion: "success" }));
  const composite = {
    effectiveRunAttempt: 1,
    plannedRunAttempt: 1,
    jobs: jobs
      .slice(0, -1)
      .toSorted(compareReleaseJobsByName)
      .map((job) => ({
        acceptedRunAttempt: 1,
        completedAt: job.completed_at,
        conclusion: job.conclusion,
        name: job.name,
        startedAt: job.started_at,
        status: job.status,
        url: job.html_url,
      })),
  };
  const receipt = {
    schema: "openclaw.full-release-child-evidence/v1",
    repository: REPOSITORY,
    role,
    targetSha: TARGET,
    workflowSha,
    workflowRef,
    workflowPath: `.github/workflows/${workflow}`,
    displayTitle: run.display_title,
    dispatchId,
    sourceParentRunId: "77",
    sourceParentAttempt: 1,
    workloadConclusion: "success",
    inputs: { ...request.inputs },
    publisher: { jobId: String(workloadJobCount + 1), jobName: PUBLISHER },
    ...composite,
    compositeJobsSha256: jsonDigest(composite),
    dispatchActor: "github-actions[bot]",
    triggeringActor: "github-actions[bot]",
    observedRunAttempts: [1],
    runId: "101",
    sha256: "",
  };
  const artifact = {
    id: 301,
    name: `full-release-child-evidence-${TARGET}-${role}-101-1`,
    digest: "",
    expired: false,
    expires_at: "2026-10-01T00:00:00Z",
    size_in_bytes: 0,
    workflow_run: { id: 101, head_sha: workflowSha, repository_id: 1, head_repository_id: 1 },
  };
  let archiveBytes: Buffer;
  async function seal() {
    const { sha256: _oldDigest, ...payload } = receipt;
    receipt.sha256 = jsonDigest(payload);
    const zip = new JSZip();
    zip.file("full-release-child-evidence.json", JSON.stringify(receipt), {
      date: new Date("2026-09-23T00:00:00Z"),
    });
    archiveBytes = await zip.generateAsync({ type: "nodebuffer", compression: "STORE" });
    artifact.digest = `sha256:${digest(archiveBytes)}`;
    artifact.size_in_bytes = archiveBytes.length;
  }
  await seal();
  const lineage = { status: "ahead", merge_base_commit: { sha: TOOLING } };
  const runInventory = [run];
  const attempts = [jobs];
  const reads: string[] = [];
  const responses: Record<string, () => unknown> = {
    "actions/runs/101": () => run,
    [`compare/${TOOLING}...main?per_page=1`]: () => lineage,
    "actions/artifacts/301": () => artifact,
    "actions/runs/77/attempts/1": () => parent,
  };
  const deps = {
    now: NOW,
    report: vi.fn<(message: string) => void>(),
    async github(this: void, endpoint: string): Promise<unknown> {
      reads.push(endpoint);
      if (
        /^actions\/workflows\/[^/]+\/runs\?event=workflow_dispatch&per_page=(30|100)$/u.test(
          endpoint,
        )
      ) {
        return { workflow_runs: runInventory };
      }
      const response = responses[endpoint];
      if (response) {
        return response();
      }
      if (endpoint.startsWith("contents/scripts/lib/release-validation-waivers.json?ref=")) {
        const bytes = readFileSync("scripts/lib/release-validation-waivers.json");
        return {
          type: "file",
          path: "scripts/lib/release-validation-waivers.json",
          encoding: "base64",
          size: bytes.length,
          content: bytes.toString("base64"),
          sha: createHash("sha1")
            .update("blob " + bytes.length + "\0")
            .update(bytes)
            .digest("hex"),
        };
      }
      if (endpoint.startsWith("actions/runs/101/artifacts?")) {
        return { total_count: 1, artifacts: [artifact] };
      }
      if (/^actions\/runs\/[0-9]+\/artifacts\?/u.test(endpoint)) {
        return { total_count: 0, artifacts: [] };
      }
      const attempt =
        /^actions\/runs\/101\/attempts\/([1-9][0-9]*)\/jobs\?per_page=(100|50|30)&page=([1-9][0-9]*)$/u.exec(
          endpoint,
        );
      if (attempt) {
        const attemptJobs = attempts[Number(attempt[1]) - 1]!;
        const perPage = Number(attempt[2]);
        const start = (Number(attempt[3]) - 1) * perPage;
        return { total_count: attemptJobs.length, jobs: attemptJobs.slice(start, start + perPage) };
      }
      throw new Error(`Unexpected evidence read: ${endpoint}`);
    },
    async downloadArchive(this: void) {
      return { artifactMetadata: artifact, archiveBytes };
    },
  };
  return {
    request,
    run,
    parent,
    jobs,
    receipt,
    artifact,
    seal,
    deps,
    reads,
    lineage,
    runInventory,
    attempts,
  };
}

describe("independent release child reuse", () => {
  it.each([
    ["stable", "all", undefined, false],
    ["stable", "all", "main-qualification", false],
    ["stable", "all", "publish", true],
    ["beta", "all", undefined, true],
    ["beta", "qa-parity", "main-qualification", true],
    ["beta", "qa-live", undefined, false],
  ])(
    "reads exact Q additions for %s/%s/%s only when selected",
    (profile, group, purpose, selected) => {
      const root = tempDirs.make("reuse-purpose-");
      const workflows = join(root, ".github", "workflows");
      const policy = join(root, "scripts", "lib");
      mkdirSync(workflows, { recursive: true });
      mkdirSync(policy, { recursive: true });
      const workflow = "openclaw-release-checks.yml";
      writeFileSync(
        join(workflows, workflow),
        [
          "on:",
          "  workflow_dispatch:",
          "    inputs:",
          "      release_profile:",
          "        type: string",
          "        default: " + profile,
          "      rerun_group:",
          "        type: string",
          "        default: " + group,
          "      validation_purpose:",
          "        type: string",
          "        default: publish",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(policy, "release-qualification-coverage.json"),
        JSON.stringify({
          [profile === "beta" ? "betaRequiredJobs" : "stableFullRequiredJobs"]: {
            pluginPrereleaseIndependent: ["Unsupported role"],
          },
        }),
      );
      const gh = join(root, "gh");
      writeFileSync(gh, "#!/bin/sh\nexit 2\n", { mode: 0o755 });
      const result = spawnSync(
        testNodeExecPath,
        [
          "scripts/find-reusable-release-child.mjs",
          workflow,
          ...(purpose ? ["-f", "validation_purpose=" + purpose] : []),
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: root + delimiter + (process.env.PATH ?? ""),
            GH_TOKEN: "",
            GITHUB_TOKEN: "",
            CHILD_WORKFLOW_KIND: "release-checks",
            CHILD_WORKFLOW_DIRECTORY: workflows,
            PHASE: "independent",
            TARGET_SHA: TARGET,
            TARGET_VERSION: "2099.1.1",
            GITHUB_REPOSITORY: REPOSITORY,
            PARENT_WORKFLOW_SHA: TOOLING,
            GITHUB_REF: "refs/heads/release-ci/" + TOOLING.slice(0, 12) + "-1",
          },
        },
      );
      expect(result.status).toBe(1);
      expect(result.stderr.includes("must belong to releaseChecksIndependent")).toBe(selected);
    },
  );

  it("needs an exact successful job only when Q requires beta receipt coverage", async () => {
    const data = await fixture("releaseChecksIndependent", {
      ref: TARGET,
      phase: "independent",
      release_profile: "beta",
      rerun_group: "all",
    });
    const requiredJob = "Synthetic beta qualification job";
    const request = { ...data.request, requiredJobs: [requiredJob] };
    expect(await discoverReusableReleaseChild(data.request, data.deps)).not.toBeNull();
    expect(await discoverReusableReleaseChild(request, data.deps)).toBeNull();
    const job = data.jobs[1]!;
    const sealedJob = data.receipt.jobs.find((entry) => entry.name === job.name)!;
    sealedJob.name = job.name = requiredJob;
    data.receipt.jobs.sort(compareReleaseJobsByName);
    for (const conclusion of ["skipped", "neutral", "success"]) {
      sealedJob.conclusion = job.conclusion = conclusion;
      data.receipt.compositeJobsSha256 = jsonDigest({
        effectiveRunAttempt: 1,
        plannedRunAttempt: 1,
        jobs: data.receipt.jobs,
      });
      await data.seal();
      expect(Boolean(await discoverReusableReleaseChild(request, data.deps))).toBe(
        conclusion === "success",
      );
    }
  });

  it("does not reuse a successful stable client workflow without its required gate", async () => {
    const data = await fixture("stableClientCompatibility", { target_sha: TARGET });
    expect(await discoverReusableReleaseChild(data.request, data.deps)).toBeNull();
    data.jobs[1]!.name = "Verify stable client compatibility";
    data.receipt.jobs.find((job) => job.name === "resolve target")!.name =
      "Verify stable client compatibility";
    data.receipt.jobs.sort(compareReleaseJobsByName);
    data.receipt.compositeJobsSha256 = jsonDigest({
      effectiveRunAttempt: data.receipt.effectiveRunAttempt,
      plannedRunAttempt: data.receipt.plannedRunAttempt,
      jobs: data.receipt.jobs,
    });
    await data.seal();
    expect(await discoverReusableReleaseChild(data.request, data.deps)).toMatchObject({
      role: "stableClientCompatibility",
      inputs: { target_sha: TARGET },
    });
    await expect(
      discoverReusableReleaseChild({ ...data.request, inputs: { target_ref: TARGET } }, data.deps),
    ).rejects.toThrow(/target_sha/);
  });

  it("does not reuse a green beta child predating the exact-Q Google plan gate", async () => {
    const gate = "Verify mock Google AI Ultra OAuth QA";
    const data = await fixture("releaseChecksIndependent", {
      ref: TARGET,
      release_profile: "beta",
      rerun_group: "all",
      phase: "independent",
    });
    const newerQ = "c".repeat(40);
    const github = data.deps.github;
    data.deps.github = async (endpoint) =>
      endpoint === "compare/" + TOOLING + "..." + newerQ + "?per_page=1"
        ? { status: "ahead", merge_base_commit: { sha: TOOLING }, files: [] }
        : github(endpoint);
    const sealJobs = async () => {
      data.receipt.jobs.sort(compareReleaseJobsByName);
      data.receipt.compositeJobsSha256 = jsonDigest({
        effectiveRunAttempt: data.receipt.effectiveRunAttempt,
        plannedRunAttempt: data.receipt.plannedRunAttempt,
        jobs: data.receipt.jobs,
      });
      await data.seal();
    };
    data.jobs[0]!.name = "Verify release checks";
    data.receipt.jobs.find((job) => job.name === "node tests")!.name = "Verify release checks";
    await sealJobs();
    const legacy = { ...data.request, workflowSha: newerQ, policyTargetVersion: "2099.1.1" };
    const required = { ...legacy, requiredJobs: [gate] };
    const selection = await discoverReusableReleaseChild(legacy, data.deps);
    expect(selection).toMatchObject({ workflowSha: TOOLING, runId: "101" });
    expect(await discoverReusableReleaseChild(required, data.deps)).toBeNull();
    await expect(validateReusableReleaseChild(selection, required, data.deps)).rejects.toThrow(
      /required job|does not pass recovery release policy/u,
    );

    const rawJob = data.jobs[1]!;
    const sealedJob = data.receipt.jobs.find((job) => job.name === "resolve target")!;
    rawJob.name = sealedJob.name = gate;
    rawJob.conclusion = sealedJob.conclusion = "skipped";
    await sealJobs();
    expect(await discoverReusableReleaseChild(required, data.deps)).toBeNull();

    rawJob.conclusion = sealedJob.conclusion = "success";
    await sealJobs();
    expect(await discoverReusableReleaseChild(required, data.deps)).toMatchObject({
      workflowSha: TOOLING,
      runId: "101",
    });
  });

  it("reuses authenticated child evidence across changes to the child workflow and test harness", async () => {
    const data = await fixture();
    const request = {
      ...data.request,
      workflowSha: "c".repeat(40),
      policyTargetVersion: "2099.1.1",
    };
    const comparison = {
      status: "ahead",
      merge_base_commit: { sha: TOOLING },
      files: [".github/workflows/ci.yml", "scripts/run-vitest.mjs"].map((filename) => ({
        filename,
        status: "modified",
      })),
    };
    const github = data.deps.github;
    data.deps.github = async (endpoint) =>
      endpoint === "compare/" + TOOLING + "..." + request.workflowSha + "?per_page=1"
        ? comparison
        : github(endpoint);

    const selection = await discoverReusableReleaseChild(request, data.deps);
    expect(selection, data.deps.report.mock.calls.flat().join("\n")).toMatchObject({
      workflowSha: TOOLING,
      runId: "101",
      receiptSha256: data.receipt.sha256,
    });
    await expect(
      validateReusableReleaseChild(selection, request, data.deps),
    ).resolves.toMatchObject({
      receipt: data.receipt,
    });
    await expect(
      validateReusableReleaseChild(
        { ...selection, receiptSha256: "0".repeat(64) },
        request,
        data.deps,
      ),
    ).rejects.toThrow("receipt digest changed");

    comparison.status = "diverged";
    await expect(validateReusableReleaseChild(selection, request, data.deps)).rejects.toThrow(
      "workflow SHA is neither an eligible ancestor nor candidate-bound tooling",
    );
    expect(await discoverReusableReleaseChild(request, data.deps)).toBeNull();
  });

  it.each(["success", "failure"])(
    "reuses raw %s execution from a sibling Q that changed only waivers",
    async (conclusion) => {
      const data = await fixture("normalCi", undefined, TOOLING, 3);
      const version = "2099.1.1";
      const nextQ = "c".repeat(40);
      data.run.conclusion = conclusion;
      data.artifact.expires_at = "2099-01-01T00:00:00Z";
      data.jobs[0]!.name = "a synthetic failing test";
      data.jobs[0]!.conclusion = conclusion;
      data.jobs[0]!.steps = [{ name: "Run workload", status: "completed", conclusion }];
      data.jobs[1]!.name = "openclaw/ci-gate";
      data.jobs[1]!.conclusion = conclusion;
      data.receipt.workloadConclusion = conclusion;
      data.receipt.jobs = data.receipt.jobs.map((job, index) => ({
        ...job,
        name: data.jobs[index]!.name,
        conclusion: data.jobs[index]!.conclusion,
      }));
      data.receipt.compositeJobsSha256 = jsonDigest({
        effectiveRunAttempt: 1,
        plannedRunAttempt: 1,
        jobs: data.receipt.jobs,
      });
      await data.seal();
      const originalBytes = JSON.stringify(data.receipt);
      const policy = { schema: "openclaw.release-validation-waivers/v1", waivers: [] as unknown[] };
      const producerDiff = [
        { filename: "scripts/lib/release-validation-waivers.json", status: "modified" },
      ];
      const github = data.deps.github;
      data.deps.github = async (endpoint) => {
        if (endpoint.startsWith("contents/scripts/lib/release-validation-waivers.json?ref=")) {
          const bytes = Buffer.from(JSON.stringify(policy));
          return {
            type: "file",
            path: "scripts/lib/release-validation-waivers.json",
            encoding: "base64",
            size: bytes.length,
            content: bytes.toString("base64"),
            sha: createHash("sha1")
              .update("blob " + bytes.length + "\0")
              .update(bytes)
              .digest("hex"),
          };
        }
        if (endpoint === "compare/" + TOOLING + "..." + nextQ + "?per_page=1") {
          return { status: "diverged", merge_base_commit: { sha: TARGET } };
        }
        if (endpoint === `compare/${TARGET}...${TOOLING}?per_page=1`) {
          return {
            status: "ahead",
            ahead_by: 1,
            merge_base_commit: { sha: TARGET },
            files: producerDiff,
          };
        }
        return github(endpoint);
      };
      const responses: Record<string, unknown> = {};
      const deps = {
        ...data.deps,
        github: async (endpoint: string) => {
          const response = await data.deps.github(endpoint);
          responses[endpoint] = response;
          return response;
        },
      };
      const initial = await discoverReusableReleaseChild(
        { ...data.request, policyTargetVersion: version },
        deps,
      );
      expect(initial === null, data.deps.report.mock.calls.flat().join("\n")).toBe(
        conclusion === "failure",
      );
      const grant = {
        targetVersion: version,
        targetSha: TARGET,
        childRole: "normalCi",
        jobName: "a synthetic failing test",
        ...(conclusion === "failure" ? { step: "Run workload" } : {}),
        reason: "Synthetic operator approval",
      };
      const gateGrant = { ...grant, jobName: "openclaw/ci-gate", step: undefined };
      policy.waivers.push(grant, gateGrant);
      const request = { ...data.request, workflowSha: nextQ, policyTargetVersion: version };
      const selected = await discoverReusableReleaseChild(request, deps);
      expect(selected, data.deps.report.mock.calls.flat().join("\n")).toMatchObject({
        runId: "101",
        workflowSha: TOOLING,
        targetSha: TARGET,
      });
      const reused = await validateReusableReleaseChild(selected, request, deps);
      expect(reused.run.conclusion).toBe(conclusion);
      expect(JSON.stringify(reused.receipt)).toBe(originalBytes);
      if (conclusion === "failure") {
        // Exercise the workflow entrypoint and its real gh/ZIP transport, not only helpers.
        const directory = tempDirs.make("q-waiver-rerun-");
        writeFileSync(join(directory, "package.json"), JSON.stringify({ type: "commonjs" }));
        const archive = await data.deps.downloadArchive();
        responses["actions/artifacts/301"] = data.artifact;
        writeFileSync(join(directory, "responses.json"), JSON.stringify(responses));
        writeFileSync(join(directory, "receipt.zip"), archive.archiveBytes);
        writeFileSync(
          join(directory, "ci.yml"),
          "on:\n  workflow_dispatch:\n    inputs:\n      target_ref:\n        type: string\n      release_scope:\n        type: string\n",
        );
        writeFileSync(
          join(directory, "gh"),
          `#!${testNodeExecPath}
const fs = require("node:fs");
const endpoint = process.argv[3].replace("repos/openclaw/openclaw/", "");
if (endpoint === "actions/artifacts/301/zip") process.stdout.write(fs.readFileSync(__dirname + "/receipt.zip"));
else {
 const responses = JSON.parse(fs.readFileSync(__dirname + "/responses.json", "utf8"));
 if (!(endpoint in responses)) { console.error("Unexpected fixture endpoint: " + endpoint); process.exit(2); }
 process.stdout.write(JSON.stringify(responses[endpoint]));
}
`,
        );
        chmodSync(join(directory, "gh"), 0o755);
        const outputPath = join(directory, "output");
        const cli = spawnSync(
          testNodeExecPath,
          [
            "scripts/find-reusable-release-child.mjs",
            "ci.yml",
            "-f",
            "target_ref=" + TARGET,
            "-f",
            "release_scope=full",
          ],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              PATH: directory + delimiter + process.env.PATH,
              GH_TOKEN: "",
              GITHUB_TOKEN: "",
              CHILD_WORKFLOW_KIND: "ci",
              CHILD_WORKFLOW_DIRECTORY: directory,
              GITHUB_REPOSITORY: REPOSITORY,
              TARGET_SHA: TARGET,
              TARGET_VERSION: version,
              PARENT_WORKFLOW_SHA: nextQ,
              GITHUB_RUN_ID: "900",
              GITHUB_OUTPUT: outputPath,
            },
          },
        );
        expect(cli.status, cli.stderr).toBe(0);
        expect(cli.stdout).toContain("Reused ci.yml:");
        expect(readFileSync(outputPath, "utf8")).toContain("run_id=101\nrun_attempt=1");
        for (const mismatch of [
          { step: "Another step" },
          { targetSha: "d".repeat(40) },
          { targetVersion: "2099.1.2" },
          { jobName: "Another job" },
        ]) {
          policy.waivers = [{ ...grant, ...mismatch }, gateGrant];
          expect(await discoverReusableReleaseChild(request, deps)).toBeNull();
        }
        policy.waivers = [grant];
        expect(await discoverReusableReleaseChild(request, deps)).toBeNull();
        policy.waivers = [grant, gateGrant];
        const startedAt = data.jobs[0]!.started_at;
        data.jobs[0]!.started_at = "2099-01-01T00:00:00Z";
        expect(await discoverReusableReleaseChild(request, deps)).toBeNull();
        data.jobs[0]!.started_at = startedAt;
        producerDiff.push({ filename: ".github/workflows/ci.yml", status: "modified" });
        expect(await discoverReusableReleaseChild(request, deps)).toBeNull();
      }
    },
  );
  it("retains original C-owned child identity and exact inputs across a Q change", async () => {
    const data = await fixture("normalCi", undefined, TARGET);
    data.request.workflowSha = "c".repeat(40);
    const selection = await discoverReusableReleaseChild(data.request, data.deps);
    expect(selection).toMatchObject({
      workflowSha: TARGET,
      runId: "101",
      receiptSha256: data.receipt.sha256,
    });
    await expect(
      validateReusableReleaseChild(selection, data.request, data.deps),
    ).resolves.toMatchObject({
      receipt: { workflowSha: TARGET, targetSha: TARGET },
    });
    await expect(
      validateReusableReleaseChild(selection, { ...data.request, targetSha: TOOLING }, data.deps),
    ).rejects.toThrow("selection identity");
    await expect(
      validateReusableReleaseChild(
        selection,
        { ...data.request, inputs: { ...data.request.inputs, release_scope: "changed" } },
        data.deps,
      ),
    ).rejects.toThrow("selection identity");
  });

  it.each([
    { status: 502, failures: 1 },
    { status: 502, failures: 4 },
    { status: 403, failures: 1 },
  ])(
    "bounds metadata HTTP $status retries after $failures failures",
    async ({ status, failures }) => {
      const data = await fixture();
      const selection = await discoverReusableReleaseChild(data.request, data.deps);
      vi.useFakeTimers();
      const started = Date.now();
      let reads = 0;
      const github = async (endpoint: string) => {
        if (endpoint === "actions/runs/101" && reads++ < failures) {
          throw Object.assign(new Error("private CLI output"), {
            stderr: `gh: Server Error (HTTP ${status}) private response body`,
          });
        }
        return data.deps.github(endpoint);
      };
      const verification = validateReusableReleaseChild(selection, data.request, {
        ...data.deps,
        github,
      });
      const succeeds = status === 502 && failures === 1;
      const checked = succeeds
        ? expect(verification).resolves.toMatchObject({ receipt: { jobs: data.receipt.jobs } })
        : expect(verification).rejects.toMatchObject({
            message: `normalCi reuse: Full release child evidence API GET repos/openclaw/openclaw/actions/runs/101 failed (HTTP ${status}); reason=unclassified`,
          });
      await vi.runAllTimersAsync();
      await checked;
      expect(reads).toBe(succeeds ? 3 : failures);
      expect(Date.now() - started).toBe(status === 403 ? 0 : failures === 4 ? 14_000 : 2_000);
    },
  );

  it("keeps job fallback and retry backoff within the default two-minute deadline", async () => {
    const data = await fixture("normalCi", undefined, TOOLING, 261);
    const selection = await discoverReusableReleaseChild(data.request, data.deps);
    vi.useFakeTimers();
    const started = Date.now();
    const jobReads: string[] = [];
    const github = async (endpoint: string) => {
      if (endpoint.includes("/jobs?")) {
        jobReads.push(endpoint);
        if (!endpoint.includes("per_page=100&page=1")) {
          vi.setSystemTime(started + 119_000);
          throw new Error("gh: Server Error (HTTP 502)");
        }
      }
      return data.deps.github(endpoint);
    };
    await expect(
      validateReusableReleaseChild(selection, data.request, {
        ...data.deps,
        github,
      }),
    ).rejects.toThrow(/API GET .*per_page=30&page=1 exceeded its time budget/);
    expect(jobReads).toEqual([
      "actions/runs/101/attempts/1/jobs?per_page=100&page=1",
      "actions/runs/101/attempts/1/jobs?per_page=100&page=2",
      "actions/runs/101/attempts/1/jobs?per_page=50&page=1",
      "actions/runs/101/attempts/1/jobs?per_page=30&page=1",
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([502, 403, "header"])(
    "handles HTTP %s at the child job listing boundary",
    async (status) => {
      const data = await fixture("normalCi", undefined, TOOLING, 261);
      const selection = await discoverReusableReleaseChild(data.request, data.deps);
      const jobReads: string[] = [];
      const github = async (endpoint: string) => {
        if (!endpoint.includes("/jobs?")) {
          return data.deps.github(endpoint);
        }
        jobReads.push(endpoint);
        if (status === 403 || endpoint.includes("per_page=100&page=2")) {
          throw status === "header"
            ? Object.assign(new Error("gh failed"), { stdout: "HTTP/2 502\nprivate response body" })
            : new Error(`gh: Server Error (HTTP ${status})`);
        }
        return data.deps.github(endpoint);
      };
      const verified = validateReusableReleaseChild(selection, data.request, {
        ...data.deps,
        github,
      });
      if (status !== 403) {
        await expect(verified).resolves.toMatchObject({ receipt: { jobs: data.receipt.jobs } });
        expect(jobReads).toEqual([
          "actions/runs/101/attempts/1/jobs?per_page=100&page=1",
          "actions/runs/101/attempts/1/jobs?per_page=100&page=2",
          ...Array.from(
            { length: 6 },
            (_, index) => `actions/runs/101/attempts/1/jobs?per_page=50&page=${index + 1}`,
          ),
        ]);
      } else {
        await expect(verified).rejects.toThrow("HTTP 403");
        expect(jobReads).toHaveLength(1);
      }
    },
  );

  it("replays a pinned parent origin but rejects changed origins and child attempts", async () => {
    const data = await fixture("normalCi", undefined, TOOLING, 261);
    const selection = await discoverReusableReleaseChild(data.request, data.deps);
    const { downloadArchive, ...deps } = data.deps;
    const { archiveBytes } = await downloadArchive();
    let zipReads = 0;
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      if ((input instanceof Request ? input.url : input.toString()).endsWith("/zip")) {
        zipReads += 1;
        return new Response(Uint8Array.from(archiveBytes));
      }
      return Response.json(data.artifact);
    });
    // The source parent retried after dispatch; its original attempt is still exact.
    const currentParent = { ...data.parent, run_attempt: 2 };
    let jobReads = 0;
    const github = async (endpoint: string) => {
      if (endpoint.includes("/jobs?")) {
        jobReads += 1;
        if (endpoint.includes("per_page=100&page=2")) {
          throw new Error("gh: Server Error (HTTP 502)");
        }
      }
      return endpoint === "actions/runs/77" ? currentParent : deps.github(endpoint);
    };
    const writer = createReleaseEvidenceReplay(data.request);
    await validateReusableReleaseChild(selection, data.request, {
      ...deps,
      github,
      token: "synthetic",
      immutableReads: writer,
    });
    expect(zipReads).toBe(1);
    const payload = JSON.parse(writer.serialize());
    const acquiredJobReads = jobReads;
    const replay = createReleaseEvidenceReplay(data.request, payload);
    await validateReusableReleaseChild(selection, data.request, {
      ...deps,
      github,
      token: "synthetic",
      immutableReads: replay,
    });
    expect(zipReads).toBe(1);
    expect(jobReads).toBe(acquiredJobReads);
    expect(
      payload.entries.some(([route]: [string]) => route === "actions/runs/77/attempts/1"),
    ).toBe(false);
    data.parent.run_attempt = 2;
    await expect(
      validateReusableReleaseChild(selection, data.request, {
        ...deps,
        github,
        token: "synthetic",
        immutableReads: createReleaseEvidenceReplay(data.request, payload),
      }),
    ).rejects.toThrow(/source parent origin/);
    data.parent.run_attempt = 1;
    data.run.run_attempt = 2;
    await expect(
      validateReusableReleaseChild(selection, data.request, {
        ...deps,
        github,
        token: "synthetic",
        immutableReads: createReleaseEvidenceReplay(data.request, payload),
      }),
    ).rejects.toThrow();
  });

  it("accepts candidate-owned evidence outside main ancestry", async () => {
    const data = await fixture("normalCi", undefined, TARGET);
    const workflowRef = `release-ci/${TARGET.slice(0, 12)}-123`;
    data.lineage.status = "diverged";

    const selection = await discoverReusableReleaseChild(data.request, data.deps);
    expect(selection).not.toBeNull();
    await expect(
      validateReusableReleaseChild(selection!, data.request, data.deps),
    ).resolves.toMatchObject({ receipt: { workflowSha: TARGET, workflowRef } });
    expect(data.reads).not.toContain(`compare/${TARGET}...main?per_page=1`);
  });

  it("matches GitHub's omitted empty defaults for productPerformance", async () => {
    const inputs = releaseChildDispatchInputs(
      readFileSync(".github/workflows/openclaw-performance.yml", "utf8"),
      ["target_ref=" + TARGET, "profile=release", "repeat=3", "publish_reports=false"].flatMap(
        (field) => ["-f", field],
      ),
    );
    const data = await fixture(
      "productPerformance",
      Object.fromEntries(Object.entries(inputs).filter(([, value]) => value !== "")),
    );
    data.request.inputs = inputs;
    const selection = await discoverReusableReleaseChild(data.request, data.deps);
    expect(selection).not.toBeNull();
    expect(selection!.inputs).toEqual(data.receipt.inputs);
    expect(selection!.inputs.mode).toBe("kova");
    await expect(
      validateReusableReleaseChild({ ...selection, inputs }, data.request, data.deps),
    ).resolves.toMatchObject({ receipt: { inputs: data.receipt.inputs } });
    Object.assign(data.receipt.inputs, inputs);
    await data.seal();
    data.request.inputs = selection!.inputs;
    expect(await discoverReusableReleaseChild(data.request, data.deps)).not.toBeNull();
  });

  it.each([
    { workflowSha: "", reason: "current parent workflow SHA is invalid" },
    { workflowSha: "c".repeat(40), reason: "Full release child evidence API GET" },
  ])(
    "rejects invalid or unavailable current-parent tooling: $reason",
    async ({ workflowSha, reason }) => {
      const data = await fixture();
      const selection = await discoverReusableReleaseChild(data.request, data.deps);
      const request = { ...data.request, workflowSha, policyTargetVersion: "2099.1.1" };
      await expect(validateReusableReleaseChild(selection, request, data.deps)).rejects.toThrow(
        reason,
      );
      if (!workflowSha) {
        await expect(discoverReusableReleaseChild(request, data.deps)).rejects.toThrow(reason);
        return;
      }
      await expect(discoverReusableReleaseChild(request, data.deps)).rejects.toThrow(reason);
      expect(data.deps.report).toHaveBeenCalledWith(
        expect.stringContaining("normalCi run 101: rejected: Full release child evidence API GET"),
      );
    },
  );

  it.each(["active parent", "publisher cleanup failure"])(
    "reuses sealed green work despite %s",
    async (state) => {
      const data = await fixture();
      if (state === "active parent") {
        Object.assign(data.parent, { status: "in_progress", conclusion: null });
      } else {
        data.jobs[2]!.conclusion = "failure";
        data.jobs[2]!.steps.push({
          name: "Post cleanup",
          status: "completed",
          conclusion: "failure",
        });
      }
      const selection = await discoverReusableReleaseChild(data.request, data.deps);
      expect(selection).toMatchObject({
        role: "normalCi",
        runId: "101",
        runAttempt: 1,
        sourceParentRunId: "77",
        sourceParentAttempt: 1,
        receiptSha256: data.receipt.sha256,
      });
      const verified = await validateReusableReleaseChild(selection, data.request, data.deps);
      expect(verified.receipt.jobs).toEqual(data.receipt.jobs);
    },
  );

  it("carries green workload jobs through publisher-only failed-job retries", async () => {
    const data = await fixture("pluginPrereleaseIndependent", {
      phase: "independent",
      target_ref: TARGET,
    });
    data.request.inputs.candidate_artifact_json = "";
    data.jobs[2]!.conclusion = "failure";
    data.jobs[2]!.steps[2]!.conclusion = "failure";
    data.run.run_attempt = 2;
    data.run.triggering_actor.login = "release-maintainer";
    data.attempts.push([
      {
        ...data.jobs[2]!,
        id: 4,
        run_attempt: 2,
        conclusion: "success",
        steps: data.jobs[2]!.steps.map((step) =>
          Object.assign({}, step, { conclusion: "success" }),
        ),
      },
    ]);
    data.artifact.name = `full-release-child-evidence-${TARGET}-pluginPrereleaseIndependent-101-2`;
    data.receipt.effectiveRunAttempt = 2;
    data.receipt.observedRunAttempts = [1, 2];
    data.receipt.triggeringActor = "release-maintainer";
    data.receipt.publisher.jobId = "4";
    data.receipt.compositeJobsSha256 = jsonDigest({
      effectiveRunAttempt: 2,
      plannedRunAttempt: 1,
      jobs: data.receipt.jobs,
    });
    await data.seal();
    const selection = await discoverReusableReleaseChild(data.request, data.deps);
    expect(selection).not.toBeNull();
    expect(selection?.runAttempt).toBe(2);
    expect(selection?.inputs).not.toHaveProperty("candidate_artifact_json");
    expect(
      (await validateReusableReleaseChild(selection, data.request, data.deps)).receipt.jobs,
    ).toEqual(data.receipt.jobs);
  });

  it("reuses the sealed workload even when the live listing differs", async () => {
    const data = await fixture();
    const selection = await discoverReusableReleaseChild(data.request, data.deps);
    data.jobs.shift();
    await expect(
      validateReusableReleaseChild(selection, data.request, data.deps),
    ).resolves.toMatchObject({
      receipt: data.receipt,
    });
  });

  it.each<
    [
      string,
      (
        data: Awaited<ReturnType<typeof fixture>>,
        selection: NonNullable<Awaited<ReturnType<typeof discoverReusableReleaseChild>>>,
      ) => void | Promise<void>,
      string,
    ]
  >([
    [
      "non-main-ancestor tooling",
      (data) => void (data.lineage.status = "diverged"),
      "neither an eligible ancestor nor candidate-bound tooling",
    ],
    ["new child attempt", (data) => void (data.run.run_attempt = 2), "current successful attempt"],
    [
      "failed child",
      (data) => void (data.run.conclusion = "failure"),
      "current successful attempt",
    ],
    [
      "different workflow",
      (data) => void (data.run.path = ".github/workflows/counterfeit.yml"),
      "provenance changed",
    ],
    [
      "foreign repository",
      (data) => void (data.run.head_repository.full_name = "other/repo"),
      "current successful attempt",
    ],
    [
      "expired artifact",
      (data) => void (data.artifact.expires_at = "2026-09-22T00:00:00Z"),
      "artifact identity, digest, or expiry",
    ],
    [
      "counterfeit artifact owner",
      (data) => void (data.artifact.workflow_run.id = 999),
      "artifact identity, digest, or expiry",
    ],
    [
      "failed upload hidden by job COE",
      (data) => void (data.jobs[2]!.steps[2]!.conclusion = "failure"),
      "publisher step did not succeed",
    ],
    [
      "failed seal",
      (data) => void (data.jobs[2]!.steps[1]!.conclusion = "failure"),
      "publisher step did not succeed",
    ],
    [
      "counterfeit parent origin",
      (data) => void (data.parent.path = ".github/workflows/unrelated.yml"),
      "source parent origin",
    ],
    [
      "different parent workflow SHA",
      (data) => void (data.parent.head_sha = "c".repeat(40)),
      "source parent origin",
    ],
    [
      "different parent workflow ref",
      (data) => void (data.parent.head_branch = "other-transport"),
      "source parent origin",
    ],
    [
      "canonical receipt mutation with updated artifact digest",
      async (data, selection) => {
        data.receipt.sourceParentRunId = "78";
        await data.seal();
        Object.assign(selection.artifact, {
          digest: data.artifact.digest,
          sizeInBytes: data.artifact.size_in_bytes,
        });
      },
      "receipt digest changed",
    ],
    [
      "downloaded bytes differing from the selected digest",
      (data) => {
        data.deps.downloadArchive = async () => ({
          artifactMetadata: data.artifact,
          archiveBytes: Buffer.alloc(data.artifact.size_in_bytes),
        });
      },
      "archive bytes differ",
    ],
    [
      "rerun started during artifact verification",
      (data) => {
        const github = data.deps.github;
        data.deps.github = async (endpoint) => {
          if (endpoint === "actions/runs/77/attempts/1") {
            data.run.run_attempt = 2;
          }
          return github(endpoint);
        };
      },
      "current successful attempt",
    ],
  ])("rejects %s at revalidation and discovery", async (_name, mutate, error) => {
    const data = await fixture();
    const selection = await discoverReusableReleaseChild(data.request, data.deps);
    expect(selection).not.toBeNull();
    await mutate(data, selection!);
    await expect(validateReusableReleaseChild(selection, data.request, data.deps)).rejects.toThrow(
      error,
    );
    expect(await discoverReusableReleaseChild(data.request, data.deps)).toBeNull();
  });

  it.each<{ role: string; inputs: Record<string, string> }>([
    { role: "normalCi", inputs: { target_ref: "c".repeat(40) } },
    { role: "normalCi", inputs: { release_scope: "" } },
    { role: "pluginPrereleaseCandidate", inputs: { candidate_artifact_json: '{ "id": "801" }' } },
    { role: "pluginPrereleaseCandidate", inputs: { candidate_artifact_json: "" } },
  ])("requires exact dispatch input bytes for $role: $inputs", async ({ role, inputs }) => {
    const data = await fixture(role);
    expect(await discoverReusableReleaseChild(data.request, data.deps)).not.toBeNull();
    expect(
      await discoverReusableReleaseChild(
        { ...data.request, inputs: { ...data.request.inputs, ...inputs } },
        data.deps,
      ),
    ).toBeNull();
  });

  it.each([
    ["API rate limit exceeded for private-account", "primary-rate-limit"],
    ["You have exceeded a secondary rate limit", "secondary-rate-limit"],
    ["Resource not accessible by integration", "permission"],
    ["private unexpected response", "unclassified"],
  ])("classifies a failed gh read without exposing its response: %s", async (message, reason) => {
    const data = await fixture();
    const selection = await discoverReusableReleaseChild(data.request, data.deps);
    const root = tempDirs.make("frv-child-gh-failure-");
    // The fixture is a Node CommonJS executable, regardless of the test runner.
    writeFileSync(join(root, "package.json"), '{"type":"commonjs"}\n');
    const calls = join(root, "calls.txt");
    const gh = join(root, "gh");
    writeFileSync(
      gh,
      `#!${testNodeExecPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n");
process.stdout.write(${JSON.stringify(JSON.stringify({ message, privateData: "secret-response" }))});
process.stderr.write("gh: Forbidden (HTTP 403)");
process.exit(1);
`,
    );
    chmodSync(gh, 0o755);
    vi.stubEnv("PATH", `${root}${delimiter}${process.env.PATH ?? ""}`);
    const { github: _github, ...transport } = data.deps;
    await expect(
      validateReusableReleaseChild(selection, data.request, transport),
    ).rejects.toMatchObject({
      message: `normalCi reuse: Full release child evidence API GET repos/openclaw/openclaw/actions/runs/101 failed (HTTP 403); reason=${reason}`,
    });
    expect(readFileSync(calls, "utf8")).toBe("api repos/openclaw/openclaw/actions/runs/101\n");
  });

  it("reads binary archives through configured gh auth and rejects failed transfers", async () => {
    const data = await fixture();
    const selection = await discoverReusableReleaseChild(data.request, data.deps);
    const root = tempDirs.make("frv-child-gh-archive-");
    writeFileSync(join(root, "package.json"), '{"type":"commonjs"}\n');
    const archivePath = join(root, "receipt.zip");
    writeFileSync(archivePath, (await data.deps.downloadArchive()).archiveBytes);
    const gh = join(root, "gh");
    writeFileSync(
      gh,
      `#!${testNodeExecPath}
const fs = require("node:fs");
if (process.argv.slice(2).join(" ") !== "api repos/openclaw/openclaw/actions/artifacts/301/zip") process.exit(2);
process.stdout.write(fs.readFileSync(${JSON.stringify(archivePath)}));
`,
    );
    chmodSync(gh, 0o755);
    vi.stubEnv("PATH", `${root}${delimiter}${process.env.PATH ?? ""}`);
    const { downloadArchive: _downloadArchive, ...transport } = data.deps;
    const verified = await validateReusableReleaseChild(selection, data.request, {
      ...transport,
      token: "",
    });
    expect(verified.receipt.sha256).toBe(data.receipt.sha256);
    writeFileSync(gh, `#!${testNodeExecPath}\nprocess.exit(1);\n`);
    await expect(
      validateReusableReleaseChild(selection, data.request, { ...transport, token: "" }),
    ).rejects.toThrow("Command failed");
  });

  it.each([
    { limit: "current parent", probes: 0, summary: '"current parent":1' },
    {
      limit: "candidates",
      probes: 5,
      summary:
        'scanned 41 runs, evaluated 5; dispatching fresh work; skipped {"budget exhausted":36}',
    },
    {
      limit: "absent receipts",
      probes: 40,
      summary: `no reusable normalCi child for ${TARGET}: scanned 100 runs, evaluated 0; dispatching fresh work; skipped {"not-green":1,"other role/suffix":2,"target receipt absent":40,"budget exhausted":57}`,
    },
    { limit: "deadline", probes: 0, summary: '"budget exhausted":1' },
  ])("bounds discovery by $limit", async ({ limit, probes, summary }) => {
    const data = await fixture();
    const deadlineMs = Date.now() + 120_000;
    const clock = limit === "deadline" ? vi.spyOn(Date, "now") : undefined;
    try {
      if (limit === "candidates") {
        data.runInventory.push(...Array.from({ length: 40 }, () => ({ ...data.run })));
        data.lineage.status = "diverged";
      } else if (limit === "absent receipts") {
        data.runInventory.unshift(
          { ...data.run, conclusion: "failure" },
          { ...data.run, display_title: "Other role" },
          { ...data.run, display_title: "CI full-release-validation-77-1-other-suffix" },
          ...Array.from({ length: 100 }, (_, index) => ({ ...data.run, id: 200 + index })),
        );
      } else if (limit === "deadline") {
        const github = data.deps.github;
        data.deps.github = async (endpoint) => {
          const result = await github(endpoint);
          clock!.mockReturnValue(deadlineMs);
          return result;
        };
      }
      expect(
        await discoverReusableReleaseChild(
          { ...data.request, excludeRunId: limit === "current parent" ? "77" : undefined },
          { ...data.deps, deadlineMs },
        ),
      ).toBeNull();
      expect(data.reads.filter((endpoint) => endpoint.includes("/artifacts?"))).toHaveLength(
        probes,
      );
      if (probes === 0) {
        expect(data.reads).toHaveLength(1);
      }
      expect(data.deps.report).toHaveBeenCalledWith(
        limit === "absent receipts" ? summary : expect.stringContaining(summary),
      );
    } finally {
      clock?.mockRestore();
    }
  });
});

it("distinguishes a job-waived reuse miss from whole-role waivers and lookup errors", () => {
  const directory = tempDirs.make("waived-reuse-miss-");
  writeFileSync(
    join(directory, "ci.yml"),
    "on:\n  workflow_dispatch:\n    inputs:\n      target_ref:\n        type: string\n",
  );
  writeFileSync(
    join(directory, "gh"),
    `#!/bin/sh
case "$2" in
  */contents/*) cat "$(dirname "$0")/waiver-response.json" ;;
  */runs[?]*) [ "$FRV_FAIL_LOOKUP" != 1 ] || exit 2; echo '{"workflow_runs":[]}' ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o755 },
  );
  const waivers = join(directory, "waivers.json");
  const run = (
    entries: unknown[],
    options: { waiverOnly?: boolean; failLookup?: boolean } = {},
  ) => {
    const bytes = Buffer.from(
      JSON.stringify({ schema: "openclaw.release-validation-waivers/v1", waivers: entries }),
    );
    writeFileSync(waivers, bytes);
    writeFileSync(
      join(directory, "waiver-response.json"),
      JSON.stringify({
        path: "scripts/lib/release-validation-waivers.json",
        type: "file",
        encoding: "base64",
        size: bytes.length,
        content: bytes.toString("base64"),
        sha: createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"),
      }),
    );
    return spawnSync(
      testNodeExecPath,
      [
        "scripts/find-reusable-release-child.mjs",
        "ci.yml",
        ...(options.waiverOnly ? ["--waiver-only"] : ["-f", "target_ref=" + TARGET]),
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: directory + delimiter + process.env.PATH,
          FRV_FAIL_LOOKUP: options.failLookup ? "1" : "0",
          CHILD_WORKFLOW_KIND: "ci",
          CHILD_WORKFLOW_DIRECTORY: directory,
          OPENCLAW_RELEASE_WAIVERS_PATH: waivers,
          GITHUB_REPOSITORY: REPOSITORY,
          TARGET_SHA: TARGET,
          TARGET_VERSION: "2026.9.23",
          PARENT_WORKFLOW_SHA: TOOLING,
          GITHUB_RUN_ID: "900",
          GITHUB_OUTPUT: join(directory, "output"),
        },
      },
    );
  };
  const wholeRole = {
    targetVersion: "2026.9.23",
    targetSha: TARGET,
    childRole: "normalCi",
    reason: "Synthetic operator approval",
  };
  const jobOnly = { ...wholeRole, jobName: "a synthetic failing test" };
  expect(run([jobOnly], { waiverOnly: true }).status).toBe(3);
  expect(run([wholeRole], { waiverOnly: true }).status).toBe(0);
  const miss = run([jobOnly]);
  expect(miss.status, miss.stderr).toBe(3);
  expect(miss.stderr).toContain("dispatching fresh work");
  const failure = run([jobOnly], { failLookup: true });
  expect(failure.status, failure.stderr).toBe(1);
  expect(failure.stderr).toContain("API GET");
  expect(failure.stderr).not.toContain("dispatching fresh work");
});
