import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  clawHubToolchainIdentity,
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

function publicationJobLog(jobId) {
  if (!Number.isSafeInteger(jobId) || jobId <= 0) {
    throw new Error("Invalid original publication job ID.");
  }
  // Read the original job directly: a partial step archive can omit the waiter.
  // Keep raw runner output in memory and never include it in an error.
  const result = spawnSync(
    "gh",
    ["api", "--allow-escape-sequences", `repos/openclaw/openclaw/actions/jobs/${jobId}/logs`],
    {
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  if (result.error || result.status !== 0) {
    throw new Error("Cannot read original publication job log.");
  }
  return result.stdout;
}

// GitHub records both rejection and pending timeout as failure. Only accept the
// waiter's pending diagnostics, never a rejection, mixed failure or missing log.
function requirePendingTimeout(log, env, wait) {
  // Bind the runner command group to the failed wait step's second-resolution times.
  const from = Date.parse(wait.started_at);
  const until = Date.parse(wait.completed_at) + 1000;
  const lines = [];
  for (const line of log.split(/\r?\n/u)) {
    const match = /^\uFEFF?(\d{4}-\d\d-\d\dT[\d:.]+Z) (.*)$/u.exec(line);
    if (!match) {
      continue;
    }
    const time = Date.parse(match[1]);
    if (time >= from && time < until) {
      lines.push(match[2]);
    }
  }
  const command =
    '##[group]Run node .release-harness/scripts/wait-clawhub-publish-attempts.mts "${RUNNER_TEMP}/clawhub-bootstrap-receipts"';
  const group = lines.indexOf(command);
  const start = lines.indexOf("##[endgroup]", group + 1);
  const end = lines.indexOf("##[error]Process completed with exit code 1.", start + 1);
  if (
    group < 0 ||
    lines.lastIndexOf(command) !== group ||
    start < 0 ||
    end <= start ||
    lines.slice(group + 1, start).some((line) => line.startsWith("##[group]"))
  ) {
    throw new Error("Missing or ambiguous publication waiter log.");
  }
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
  if (!pending) {
    throw new Error("Missing pending timeout evidence.");
  }
}

export function requirePublishedBootstrap(run, jobs, env, readLog = publicationJobLog) {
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
    requirePendingTimeout(readLog(publish.id), env, wait);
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
  const identity = {
    repository: env.GITHUB_REPOSITORY,
    targetSha: env.TARGET_SHA,
    workflowSha: run.head_sha,
    runId: env.READBACK_RUN_ID,
    runAttempt: "1",
    artifactName,
    artifactId: String(artifact.id),
    artifactDigest: artifact.digest.replace(/^sha256:/u, ""),
    ...clawHubToolchainIdentity(readClawHubProducerLock(run.head_sha)),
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
