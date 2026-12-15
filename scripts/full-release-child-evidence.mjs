#!/usr/bin/env node
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import {
  composeReleaseChildAttemptEvidence,
  resolveReleaseAttemptJobs,
  releaseChildSpec,
  releaseCompositeJobsSha256,
  validateReleaseChildRunProvenance,
  terminalPolicyPass,
} from "./full-release-validation-policy.mjs";
import { canonicalizeJsonValue } from "./lib/canonical-json.mjs";
import {
  FULL_RELEASE_CHILD_EVIDENCE_JOB as PUBLISHER_JOB,
  serializeReleaseArtifact,
} from "./lib/full-release-evidence.mjs";
import { createReleaseEvidenceClient } from "./release-ci-summary.mjs";

const MAX_INPUT_BYTES = 128 * 1024;
function required(name, pattern) {
  const value = process.env[name] ?? "";
  if (!pattern.test(value)) {
    throw new Error(`Invalid ${name}`);
  }
  return value;
}

function readJson(path, maxBytes) {
  if (statSync(path).size > maxBytes) {
    throw new Error("Child evidence input exceeds its byte limit");
  }
  return JSON.parse(readFileSync(path, "utf8"));
}

// The workflow already needs the Docker suite, but the attempt listing can lag
// its completion. Never seal a smaller inventory just because a job vanished.
async function readSealJobs(client, runId, attempt, current, role) {
  const observed = new Map();
  for (let poll = 0; ; poll += 1) {
    const allJobs = await client.getRunAttemptJobs(runId, attempt, { requireComplete: true });
    if (allJobs.some((job) => String(job.run_id) !== runId || job.run_attempt !== attempt)) {
      throw new Error("Child evidence job inventory belongs to another attempt");
    }
    const namesById = new Map(allJobs.map((job) => [job.id, job.name]));
    for (const [id, name] of observed) {
      if (namesById.get(id) !== name) {
        throw new Error(
          `Child evidence job identity changed while waiting for Docker in attempt ${attempt}`,
        );
      }
    }
    const resolvedJobs = resolveReleaseAttemptJobs(allJobs, attempt, { allowRunning: current });
    const publishers = resolvedJobs.filter((job) => job.name === PUBLISHER_JOB);
    if (current && (publishers.length !== 1 || publishers[0].status !== "in_progress")) {
      throw new Error("Child evidence publisher job identity is ambiguous or inactive");
    }
    const activeJobs = resolvedJobs.filter(
      (job) => job.name !== PUBLISHER_JOB && job.status !== "completed",
    );
    if (
      !current ||
      !role.startsWith("pluginPrerelease") ||
      poll >= 5 ||
      !activeJobs.length ||
      !activeJobs.every((job) => /^plugin-prerelease-docker-suite(?: \/ |$)/u.test(job.name))
    ) {
      return { allJobs, activeJobs, publisher: publishers[0] };
    }
    for (const job of resolvedJobs) {
      observed.set(job.id, job.name);
    }
    await sleep(1000 * 2 ** poll);
  }
}

async function seal() {
  const repository = required("GITHUB_REPOSITORY", /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u);
  const runId = required("GITHUB_RUN_ID", /^[1-9][0-9]*$/u);
  const runAttempt = Number(required("GITHUB_RUN_ATTEMPT", /^[1-9][0-9]*$/u));
  const workflowSha = required("GITHUB_SHA", /^[a-f0-9]{40}$/u);
  const targetSha = required("FRV_CHILD_TARGET_SHA", /^[a-f0-9]{40}$/u);
  const role = required("FRV_CHILD_ROLE", /^[A-Za-z]+$/u);
  const spec = releaseChildSpec(role);
  const event = readJson(required("GITHUB_EVENT_PATH", /\S/u), MAX_INPUT_BYTES);
  const inputs = event.inputs;
  if (
    !inputs ||
    typeof inputs !== "object" ||
    Array.isArray(inputs) ||
    Object.values(inputs).some((value) => !["string", "boolean", "number"].includes(typeof value))
  ) {
    throw new Error("Child evidence requires scalar workflow dispatch inputs");
  }
  const dispatchId = String(inputs.dispatch_id ?? "");
  const parent = /^full-release-validation-([1-9][0-9]*)-([1-9][0-9]*)(.*)$/u.exec(dispatchId);
  if (!parent || parent[3] !== spec.suffix) {
    throw new Error("Child evidence dispatch does not match its release role");
  }
  if (!Number.isSafeInteger(runAttempt) || runAttempt > 32) {
    throw new Error("Child evidence attempt inventory exceeds its bound");
  }
  const client = createReleaseEvidenceClient(repository);
  const run = await client.getRun(runId);
  const expected = {
    key: role,
    repository,
    runId,
    plannedRunAttempt: 1,
    displayTitle: `${spec.displayName} ${dispatchId}`,
    workflow: spec.workflow,
    workflowRef: required("GITHUB_REF_NAME", /\S/u),
    workflowSha,
  };
  validateReleaseChildRunProvenance(run, expected);
  if (
    run.run_attempt !== runAttempt ||
    run.head_repository?.full_name !== repository ||
    !["queued", "in_progress"].includes(run.status) ||
    run.conclusion !== null
  ) {
    throw new Error("Child evidence publisher is not in the current active workflow attempt");
  }
  const targetInput =
    role === "stableClientCompatibility"
      ? "target_sha"
      : role === "npmTelegram"
        ? "harness_ref"
        : role.startsWith("releaseChecks")
          ? "ref"
          : "target_ref";
  if (inputs[targetInput] !== targetSha) {
    throw new Error("Child evidence target differs from the exact dispatched product source");
  }
  const attempts = [];
  let publisher;
  for (let attempt = 1; attempt <= runAttempt; attempt += 1) {
    const {
      allJobs,
      activeJobs,
      publisher: currentPublisher,
    } = await readSealJobs(client, runId, attempt, attempt === runAttempt, role);
    if (attempt === runAttempt) {
      publisher = currentPublisher;
    }
    if (activeJobs.length > 0) {
      const examples = activeJobs
        .slice(0, 5)
        .map(
          (job) =>
            `${JSON.stringify(job.name.slice(0, 160))} (id=${JSON.stringify(job.id)}, status=${JSON.stringify(job.status)})`,
        );
      throw new Error(
        `Child evidence cannot seal while predecessor jobs are active in attempt ${attempt} (${activeJobs.length}): ${examples.join(", ")}`,
      );
    }
    attempts.push({ runAttempt: attempt, jobs: allJobs });
  }
  const composite = composeReleaseChildAttemptEvidence({ attempts, expected, run });
  composite.jobs = composite.jobs.filter((job) => job.name !== PUBLISHER_JOB);
  composite.compositeJobsSha256 = releaseCompositeJobsSha256(composite);
  if (composite.jobs.length === 0) {
    throw new Error("Child evidence has no executed predecessor jobs");
  }
  const inputsWithoutDispatch = Object.fromEntries(
    Object.entries(inputs)
      .filter(([key]) => key !== "dispatch_id")
      .map(([key, value]) => [key, String(value)]),
  );
  const receipt = canonicalizeJsonValue({
    schema: "openclaw.full-release-child-evidence/v1",
    repository,
    role,
    targetSha,
    workflowSha,
    workflowRef: expected.workflowRef,
    workflowPath: `.github/workflows/${spec.workflow}`,
    displayTitle: expected.displayTitle,
    dispatchId,
    sourceParentRunId: parent[1],
    sourceParentAttempt: Number(parent[2]),
    workloadConclusion:
      (role !== "stableClientCompatibility" ||
        terminalPolicyPass({
          key: role,
          jobs: composite.jobs,
          status: "completed",
          conclusion: "success",
        })) &&
      composite.jobs.every((job) => ["success", "neutral"].includes(job.conclusion))
        ? "success"
        : "failure",
    inputs: inputsWithoutDispatch,
    publisher: { jobId: String(publisher.id), jobName: PUBLISHER_JOB },
    ...composite,
  });
  const sha256 = createHash("sha256").update(JSON.stringify(receipt)).digest("hex");
  const output = required("FRV_CHILD_EVIDENCE_PATH", /\S/u);
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, serializeReleaseArtifact({ ...receipt, sha256 }));
  appendFileSync(
    required("GITHUB_OUTPUT", /\S/u),
    `artifact_name=full-release-child-evidence-${targetSha}-${role}-${runId}-${runAttempt}\n`,
  );
}

try {
  await seal();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
