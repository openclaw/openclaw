import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  releaseChildSpec,
  releaseChildSpecs,
} from "../../scripts/full-release-validation-policy.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const SCRIPT = resolve("scripts/full-release-child-evidence.mjs");
const SHA = "a".repeat(40);
const TARGET = "b".repeat(40);
const PUBLISHER = "Seal full release child evidence / Seal child receipt";

function fixture(role = "normalCi") {
  const spec = releaseChildSpec(role);
  const workflowSha = TARGET;
  const job = (id: number, name: string, conclusion: string | null = "success") => ({
    id,
    name,
    run_id: 101,
    run_attempt: 1,
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
    html_url: `https://github.com/openclaw/openclaw/actions/runs/101/job/${id}`,
  });
  const jobs = [job(1, "resolve target"), job(2, "node tests"), job(3, PUBLISHER, null)];
  return {
    run: {
      id: 101,
      run_attempt: 1,
      event: "workflow_dispatch",
      path: `.github/workflows/${spec.workflow}@refs/heads/main`,
      display_title: `${spec.displayName} full-release-validation-77-1${spec.suffix}`,
      head_branch: "main",
      head_sha: workflowSha,
      status: "in_progress",
      conclusion: null,
      repository: { full_name: "openclaw/openclaw" },
      head_repository: { full_name: "openclaw/openclaw" },
      actor: { login: "github-actions[bot]" },
      triggering_actor: { login: "github-actions[bot]" },
    },
    jobs,
    attempts: [jobs],
    firstListing: undefined as typeof jobs | undefined,
    role,
  };
}

function seal(data = fixture(), runAttempt = 1, targetInput = TARGET) {
  const role = data.role;
  const spec = releaseChildSpec(role);
  const root = tempDirs.make("frv-child-receipt-");
  const bin = join(root, "bin");
  mkdirSync(bin);
  const fixturePath = join(root, "fixture.json");
  const event = join(root, "event.json");
  const output = join(root, "output");
  const receipt = join(root, "receipt.json");
  writeFileSync(fixturePath, JSON.stringify(data));
  writeFileSync(
    event,
    JSON.stringify({
      inputs: {
        dispatch_id: `full-release-validation-77-1${spec.suffix}`,
        [role === "stableClientCompatibility" ? "target_sha" : "target_ref"]: targetInput,
        release_scope: "full",
      },
    }),
  );
  const gh = join(bin, "gh");
  writeFileSync(
    gh,
    `#!${process.execPath}
const fs = require("node:fs");
const fixture = JSON.parse(fs.readFileSync(process.env.FRV_FIXTURE, "utf8"));
const endpoint = process.argv.find((arg) => arg.startsWith("repos/"));
if (endpoint === "repos/openclaw/openclaw/actions/runs/101") {
  process.stdout.write(JSON.stringify(fixture.run));
} else if (endpoint.startsWith("repos/openclaw/openclaw/actions/runs/101/attempts/")) {
  const attempt = Number(endpoint.split("/").at(-2));
  const jobs = fixture.firstListing ?? fixture.attempts[attempt - 1];
  if (fixture.firstListing) {
    delete fixture.firstListing;
    fs.writeFileSync(process.env.FRV_FIXTURE, JSON.stringify(fixture));
  }
  const page = Number(new URL("https://example.invalid/" + endpoint).searchParams.get("page") ?? 1);
  process.stdout.write(JSON.stringify({total_count: jobs.length, jobs: jobs.slice((page - 1) * 100, page * 100)}));
} else {
  throw new Error("Unexpected evidence read: " + endpoint);
}
`,
  );
  chmodSync(gh, 0o755);
  const result = spawnSync(process.execPath, [SCRIPT], {
    encoding: "utf8",
    timeout: 10_000,
    env: {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      OPENCLAW_GH_BIN: gh,
      GH_TOKEN: "synthetic-test-token",
      FRV_FIXTURE: fixturePath,
      FRV_CHILD_ROLE: role,
      FRV_CHILD_TARGET_SHA: TARGET,
      FRV_CHILD_EVIDENCE_PATH: receipt,
      GITHUB_EVENT_PATH: event,
      GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: "openclaw/openclaw",
      GITHUB_RUN_ID: "101",
      GITHUB_RUN_ATTEMPT: String(runAttempt),
      GITHUB_SHA: data.run.head_sha,
      GITHUB_REF_NAME: "main",
    },
  });
  return { result, receipt, output };
}

function sealed(data = fixture(), runAttempt = 1) {
  const { result, receipt, output } = seal(data, runAttempt);
  expect(result.status, result.stderr).toBe(0);
  return { evidence: JSON.parse(readFileSync(receipt, "utf8")), output };
}

describe("full release child evidence producer", () => {
  it("waits for every workload job before sealing any release child", () => {
    for (const filename of new Set(releaseChildSpecs().map((spec) => spec.workflow))) {
      const workflow = parse(readFileSync(`.github/workflows/${filename}`, "utf8")) as {
        jobs: Record<string, { needs?: string[]; uses?: string }>;
      };
      const sealJob = workflow.jobs.seal_release_child_evidence;
      expect(sealJob?.uses).toBe("./.github/workflows/full-release-child-evidence.yml");
      expect(sealJob?.needs?.toSorted()).toEqual(
        Object.keys(workflow.jobs)
          .filter((name) => name !== "seal_release_child_evidence")
          .toSorted(),
      );
    }
  });

  it("keeps unavailable reuse metadata from changing workload qualification", () => {
    const workflow = parse(
      readFileSync(".github/workflows/full-release-child-evidence.yml", "utf8"),
    ) as {
      jobs: Record<
        string,
        {
          "continue-on-error"?: boolean;
          steps: Array<{ name: string; with?: Record<string, unknown> }>;
        }
      >;
    };
    expect(workflow.jobs.seal?.["continue-on-error"]).toBe(true);
    const upload = workflow.jobs.seal?.steps.find(
      (step) => step.name === "Upload sealed child evidence",
    );
    expect(upload?.with?.overwrite).toBe(false);
  });

  it.each([
    ["normalCi", "success"],
    ["normalCi", "failure"],
  ])("seals %s %s workload facts independently of the parent", (role, conclusion) => {
    const data = fixture(role);
    data.jobs[1]!.conclusion = conclusion;
    const { evidence, output } = sealed(data);
    expect(evidence).toMatchObject({
      schema: "openclaw.full-release-child-evidence/v1",
      sourceParentRunId: "77",
      sourceParentAttempt: 1,
      runId: "101",
      plannedRunAttempt: 1,
      effectiveRunAttempt: 1,
      role,
      targetSha: TARGET,
      workflowSha: TARGET,
      workloadConclusion: conclusion,
      inputs: { release_scope: "full", target_ref: TARGET },
      publisher: { jobId: "3", jobName: PUBLISHER },
    });
    expect(evidence.jobs.map((job: { name: string }) => job.name)).toEqual([
      "node tests",
      "resolve target",
    ]);
    const { sha256, ...payload } = evidence;
    expect(sha256).toBe(createHash("sha256").update(JSON.stringify(payload)).digest("hex"));
    expect(readFileSync(output, "utf8")).toBe(
      `artifact_name=full-release-child-evidence-${TARGET}-${role}-101-1\n`,
    );
  });

  it.each(["success", "failure", "skipped"])(
    "seals stable client role with its exact target_sha and gate (%s)",
    (conclusion) => {
      const data = fixture("stableClientCompatibility");
      data.jobs[1]!.name = "Verify stable client compatibility";
      data.jobs[1]!.conclusion = conclusion;
      const { evidence } = sealed(data);
      expect(evidence).toMatchObject({
        role: "stableClientCompatibility",
        targetSha: TARGET,
        inputs: { target_sha: TARGET },
        workloadConclusion: conclusion === "success" ? "success" : "failure",
      });
      const { result } = seal(data, 1, SHA);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("exact dispatched product source");
    },
  );

  it("seals independent Q without substituting the dispatched C", () => {
    const data = fixture();
    data.run.head_sha = SHA;
    expect(sealed(data).evidence).toMatchObject({ targetSha: TARGET, workflowSha: SHA });
    const { result } = seal(data, 1, SHA);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("exact dispatched product source");
  });

  it("seals a complete paginated attempt without a monolithic metadata response", () => {
    const data = fixture();
    for (let index = 0; index < 100; index++) {
      data.jobs.push({ ...data.jobs[1]!, id: index + 10, name: `workload ${index}` });
    }
    const { evidence } = sealed(data);
    expect(evidence).toMatchObject({ workloadConclusion: "success", observedRunAttempts: [1] });
    expect(evidence.jobs).toHaveLength(102);
  });

  it("seals a focused rerun with runnerless shard projections without masking the CI gate", () => {
    const data = fixture();
    data.run.run_attempt = 2;
    data.run.status = "queued";
    data.run.triggering_actor.login = "release-maintainer";
    data.jobs[2]!.status = "completed";
    data.jobs[2]!.conclusion = "failure";
    data.jobs[1]!.conclusion = "failure";
    Object.assign(data.jobs[1]!, { runner_id: 42, runner_name: "hosted-42" });
    data.jobs.push({ ...data.jobs[1]!, id: 99, status: "queued", conclusion: null });
    Object.assign(data.jobs.at(-1)!, { runner_id: null, runner_name: null });
    data.attempts.push([
      {
        ...data.jobs[1]!,
        id: 5,
        run_attempt: 2,
        conclusion: "success",
        html_url: "https://github.com/openclaw/openclaw/actions/runs/101/job/5",
      },
      { ...data.jobs.at(-1)!, id: 6, run_attempt: 2 },
      { ...data.jobs.at(-1)!, id: 7, run_attempt: 2 },
      { ...data.jobs[1]!, id: 8, name: "openclaw/ci-gate", run_attempt: 2 },
      { ...data.jobs[2]!, id: 4, run_attempt: 2, status: "in_progress", conclusion: null },
    ]);
    const { evidence } = sealed(data, 2);
    expect(evidence).toMatchObject({
      workloadConclusion: "failure",
      effectiveRunAttempt: 2,
      triggeringActor: "release-maintainer",
      publisher: { jobId: "4" },
    });
    expect(evidence.observedRunAttempts).toEqual([1, 2]);
    expect(evidence.jobs).toMatchObject([
      {
        name: "node tests",
        acceptedRunAttempt: 2,
        conclusion: "success",
        url: "https://github.com/openclaw/openclaw/actions/runs/101/job/5",
      },
      { name: "openclaw/ci-gate", acceptedRunAttempt: 2, conclusion: "failure" },
      { name: "resolve target", acceptedRunAttempt: 1, conclusion: "success" },
    ]);
  });

  it("keeps a queued Docker job that finishes skipped out of executed evidence", () => {
    const data = fixture("pluginPrereleaseCandidate");
    const docker = data.jobs[1]!;
    docker.name = "plugin-prerelease-docker-suite / OpenWebUI";
    docker.conclusion = "skipped";
    data.firstListing = structuredClone(data.jobs);
    Object.assign(data.firstListing[1]!, { status: "queued", conclusion: null });
    const { evidence } = sealed(data);
    expect(evidence.workloadConclusion).toBe("success");
    expect(evidence.jobs).toEqual([expect.objectContaining({ name: "resolve target" })]);
  });

  it.each([false, true])(
    "waits for the exact prerelease Docker job before sealing (replaced=%s)",
    (replaced) => {
      const data = fixture("pluginPrereleaseCandidate");
      const docker = data.jobs[1]!;
      docker.name = "plugin-prerelease-docker-suite / Docker checks";
      data.firstListing = structuredClone(data.jobs);
      Object.assign(data.firstListing[1]!, { status: "in_progress", conclusion: null });
      if (replaced) {
        docker.id = 99;
        const { result, receipt } = seal(data);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("job identity changed");
        expect(existsSync(receipt)).toBe(false);
      } else {
        docker.conclusion = "failure";
        const { evidence } = sealed(data);
        expect(evidence.workloadConclusion).toBe("failure");
        expect(evidence.jobs).toContainEqual(
          expect.objectContaining({ name: docker.name, conclusion: "failure" }),
        );
      }
    },
  );

  it("identifies nonterminal predecessors and leaves the receipt unwritten", () => {
    const data = fixture();
    Object.assign(data.jobs[0]!, { status: "queued", conclusion: null });
    Object.assign(data.jobs[1]!, { status: "in_progress", conclusion: null });
    const { result, receipt, output } = seal(data);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("attempt 1");
    expect(result.stderr).toContain('"resolve target" (id=1, status="queued")');
    expect(result.stderr).toContain('"node tests" (id=2, status="in_progress")');
    expect(existsSync(receipt)).toBe(false);
    expect(existsSync(output)).toBe(false);
  });

  it.each<[string, (data: ReturnType<typeof fixture>) => void, string]>([
    [
      "stale run attempt",
      (data) => void (data.run.run_attempt = 2),
      "current active workflow attempt",
    ],
    [
      "completed aggregate with an active publisher",
      (data) => void (data.run.status = "completed"),
      "current active workflow attempt",
    ],
    [
      "queued aggregate with an inactive publisher",
      (data) => {
        data.run.status = "queued";
        data.jobs[2]!.status = "queued";
      },
      "publisher job identity",
    ],
    [
      "foreign child repository",
      (data) => void (data.run.repository.full_name = "other/repository"),
      "provenance changed",
    ],
    [
      "ambiguous publisher",
      (data) => void data.jobs.push({ ...data.jobs[2]!, id: 4 }),
      "duplicate job identity",
    ],
  ])("rejects %s", (_name, mutate, error) => {
    const data = fixture();
    mutate(data);
    const { result } = seal(data);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(error);
  });
});
