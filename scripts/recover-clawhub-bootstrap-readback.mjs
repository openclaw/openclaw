import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  downloadClawHubBootstrapArtifact,
  recoveryProducerRef,
  readClawHubProducerLock,
  verifyClawHubBootstrapArtifactManifest,
} from "./lib/clawhub-bootstrap-artifact.mjs";
import { verifyPublishedClawHubArtifacts } from "./verify-clawhub-published-artifact.mjs";

function unique(items, name, conclusion) {
  const matches = items.filter((item) => item.name === name);
  if (matches.length !== 1 || matches[0].conclusion !== conclusion) {
    throw new Error(`Expected exactly one ${name} with conclusion ${conclusion}.`);
  }
  return matches[0];
}

const waitStep = "Wait for ClawHub publication checks";

function failedStepLog(jobId) {
  if (!Number.isSafeInteger(jobId) || jobId <= 0) {
    throw new Error("Invalid original publication job ID.");
  }
  return execFileSync(
    "gh",
    ["run", "view", "--repo", "openclaw/openclaw", "--job", String(jobId), "--log-failed"],
    {
      encoding: "utf8",
      timeout: 60000,
      maxBuffer: 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
}

// GitHub records both rejection and pending timeout as failure. Only accept the
// waiter's pending diagnostics, never a rejection, mixed failure or missing log.
function requirePendingTimeout(log, env) {
  const prefix = `publish_bootstrap_plugins\t${waitStep}\t`;
  const lines = log
    .split(/\r?\n/u)
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length).replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /u, ""));
  const start = lines.indexOf("##[endgroup]");
  const end = lines.indexOf("##[error]Process completed with exit code 1.");
  const packages = new Set(
    env.RELEASE_PLUGINS.split(",").map((name) => `${name.trim()}@${env.RELEASE_TAG.slice(1)}`),
  );
  let pending = false;
  for (const line of lines.slice(start + 1, end)) {
    const published = /^ClawHub published (\S+)\.$/u.exec(line);
    if (published && packages.has(published[1])) {
      continue;
    }
    const timeout =
      /^ClawHub publication of (\S+) is still pending \(last (?:read|confirmed): pending, attempt [A-Za-z0-9_-]{1,200}\)\. Retry readback, not publication\.$/u.exec(
        line,
      );
    if (!timeout || !packages.has(timeout[1])) {
      throw new Error("Unrecognized ClawHub publication failure.");
    }
    pending = true;
  }
  if (start < 0 || end <= start || !pending) {
    throw new Error("Missing pending timeout evidence.");
  }
}

export function requirePublishedBootstrap(run, jobs, env, readLog = failedStepLog) {
  const title = `plugin-clawhub-new.yml [${env.RELEASE_TAG}] publish parent=${env.RELEASE_PARENT}`;
  if (
    String(run.id) !== env.READBACK_RUN_ID ||
    run.run_attempt !== 1 ||
    run.status !== "completed" ||
    run.conclusion !== "failure" ||
    run.display_title !== title ||
    run.repository?.full_name !== "openclaw/openclaw" ||
    run.path !== ".github/workflows/plugin-clawhub-new.yml" ||
    run.event !== "workflow_dispatch" ||
    jobs.total_count !== jobs.jobs.length ||
    jobs.jobs.some(
      (job) =>
        job.run_id !== run.id ||
        job.run_attempt !== 1 ||
        job.head_sha !== run.head_sha ||
        job.status !== "completed",
    )
  ) {
    throw new Error(
      "Expected the original failed trusted bootstrap attempt for this release and parent.",
    );
  }
  unique(jobs.jobs, "Validate release publish approval", "success");
  unique(jobs.jobs, "Validate immutable bootstrap handoff", "success");
  const publish = unique(jobs.jobs, "publish_bootstrap_plugins", "failure");
  unique(publish.steps, "Publish exact ClawHub bootstrap artifacts", "success");
  const wait = publish.steps.find((step) => step.name === waitStep);
  const timedOut = wait?.conclusion === "failure";
  if (wait) {
    unique(publish.steps, waitStep, timedOut ? "failure" : "success");
  }
  unique(
    publish.steps,
    "Verify exact ClawHub registry artifact bytes",
    timedOut ? "skipped" : "failure",
  );
  unique(publish.steps, "Upload ClawHub bootstrap readback evidence", "skipped");
  const ref = recoveryProducerRef(run.head_branch, run.head_sha, env.APPROVED_WORKFLOW_SHA);
  if (timedOut) {
    requirePendingTimeout(readLog(publish.id), env);
  }
  return ref;
}

async function recover(env) {
  if (
    !/^[1-9][0-9]*$/u.test(env.READBACK_RUN_ID) ||
    env.GITHUB_REPOSITORY !== "openclaw/openclaw" ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_RUN_ATTEMPT !== "1"
  ) {
    throw new Error("Expected a fresh trusted-main readback.");
  }
  const api = (suffix) =>
    JSON.parse(
      execFileSync(
        "gh",
        ["api", `repos/${env.GITHUB_REPOSITORY}/actions/runs/${env.READBACK_RUN_ID}${suffix}`],
        { encoding: "utf8" },
      ),
    );
  const run = api("");
  const workflowRef = requirePublishedBootstrap(run, api("/attempts/1/jobs?per_page=100"), env);
  const artifactName = `clawhub-bootstrap-${env.TARGET_SHA.slice(0, 12)}-${run.id}-1`;
  const { total_count, artifacts } = api(`/artifacts?name=${artifactName}`);
  if (total_count !== 1 || artifacts.length !== 1 || artifacts[0].name !== artifactName) {
    throw new Error("Expected one original bootstrap pack.");
  }
  const [artifact] = artifacts;
  const lock = readClawHubProducerLock(run.head_sha);
  const cli = JSON.parse(lock).packages["node_modules/clawhub"];
  const identity = {
    repository: env.GITHUB_REPOSITORY,
    targetSha: env.TARGET_SHA,
    workflowSha: run.head_sha,
    runId: env.READBACK_RUN_ID,
    runAttempt: "1",
    artifactName,
    artifactId: String(artifact.id),
    artifactDigest: artifact.digest.replace(/^sha256:/u, ""),
    clawhubToolchainIntegrity: cli.integrity,
    clawhubToolchainVersion: cli.version,
    clawhubToolchainSha256: createHash("sha256").update(lock).digest("hex"),
  };
  const artifactRoot = join(env.RUNNER_TEMP, "original-bootstrap");
  await downloadClawHubBootstrapArtifact({
    ...identity,
    artifactSize: String(artifact.size_in_bytes),
    consumerRunAttempt: "1",
    producerJobName: "Pack immutable ClawHub bootstrap artifacts",
    workflowHeadBranch: run.head_branch,
    workflowRef,
    outputRoot: artifactRoot,
    token: env.GH_TOKEN,
  });
  const manifestPath = join(artifactRoot, "manifest.json");
  const manifest = await verifyClawHubBootstrapArtifactManifest({
    ...identity,
    artifactRoot,
    manifestPath,
    plugins: env.RELEASE_PLUGINS,
  });
  if (
    manifest.entries.some(
      (entry) => entry.bootstrapMode !== "publish" || `v${entry.version}` !== env.RELEASE_TAG,
    )
  ) {
    throw new Error("Readback requires a published pack for the approved release tag.");
  }
  const evidence = await verifyPublishedClawHubArtifacts({
    ...identity,
    manifestPath,
    terminalRunAttempt: "1",
  });
  return {
    ...evidence,
    schemaVersion: 3,
    producerRunId: evidence.runId,
    producerWorkflowSha: evidence.workflowSha,
    runId: env.GITHUB_RUN_ID,
    workflowSha: env.GITHUB_SHA,
    parent: env.RELEASE_PARENT,
    approvedWorkflowSha: env.APPROVED_WORKFLOW_SHA,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const evidence = await recover(process.env);
  writeFileSync(
    join(process.env.RUNNER_TEMP, "clawhub-bootstrap-readback.json"),
    JSON.stringify(evidence),
    { flag: "wx" },
  );
}
