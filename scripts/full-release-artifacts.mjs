#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { validateDockerReleaseManifest } from "./docker-release-artifacts.mjs";
import {
  candidateRequestSha256,
  validateFullReleaseCandidateBinding,
  validateFullReleaseCandidateRequest,
} from "./full-release-candidate-contract.mjs";
import {
  downloadExactActionsArtifactArchive,
  inspectActionsArtifactZip,
  inspectActionsArtifactZipWithPolicy,
  validateActionsArtifactBinding,
  verifyExactActionsArtifactDigest,
} from "./lib/actions-artifact-archive.mjs";
import { INITIAL_NPM_PREPARATION_JOB } from "./lib/full-release-publication-inputs.mjs";
import { isRecord, trimString } from "./lib/record-shared.mjs";
import { parseReleaseVersion } from "./lib/release-version.mjs";
import { resolveFullReleaseNpmPreflight } from "./npm-preflight-tooling-identity.mjs";
import {
  QUALIFIED_NPM_PREFLIGHT_SCHEMA,
  SEALED_NPM_PREFLIGHT_SCHEMA,
  sameJobExecution,
  validatePreparedNpmBundleDescriptor,
  verifyNpmBundleProducer,
  verifyPreparedNpmBundleFiles,
} from "./npm-prepared-bundle.mjs";
import { runReleaseToolingGh } from "./release-tooling-identity.mjs";

const WORKFLOW = ".github/workflows/full-release-artifacts.yml";
const SCHEMA = "openclaw.full-release-artifact-receipt/v1";
const MAX_ARCHIVE_BYTES = 1024 * 1024;
const MAX_RECEIPT_BYTES = 256 * 1024;
const WAIT_MINUTES = 350;
const SHA = /^[a-f0-9]{40}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const DECIMAL = /^[1-9][0-9]*$/u;
const GH_READ_RETRY_DELAYS_MS = [500, 1000];
// Match FRV's workflow-local server/network classifier, not its dispatch recovery policy.
const GH_TRANSIENT_SERVER_OR_NETWORK_PATTERN =
  /HTTP 5[0-9]{2}\b|Server Error|invalid character .* looking for beginning of value|error connecting to|context deadline exceeded|connection reset by peer|connection refused|TLS handshake timeout|i\/o timeout|network is unreachable|\bEOF\b|ETIMEDOUT|ECONNRESET|EAI_AGAIN/iu;
const GH_NON_RETRYABLE_READ_PATTERN =
  /HTTP 4[0-9]{2}\b|Bad credentials|authentication required|not authenticated|gh auth login|rate limit|abuse detection|account was suspended/iu;

function requireValue(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function api(repository, path, runGh = runReleaseToolingGh) {
  const args = ["api", `repos/${repository}/${path}`, "--method", "GET"];
  for (let attempt = 0; ; attempt += 1) {
    let response;
    try {
      response = runGh(args);
    } catch (error) {
      if (!isRecord(error) || attempt >= GH_READ_RETRY_DELAYS_MS.length) {
        throw error;
      }
      const stderr = trimString(
        Buffer.isBuffer(error.stderr) ? error.stderr.toString("utf8") : error.stderr,
      );
      // Preserve the one immediate replay for a truncated gh response.
      if (attempt === 0 && stderr === "unexpected end of JSON input") {
        continue;
      }
      if (
        GH_NON_RETRYABLE_READ_PATTERN.test(stderr) ||
        !(GH_TRANSIENT_SERVER_OR_NETWORK_PATTERN.test(stderr) || error.code === "ETIMEDOUT")
      ) {
        throw error;
      }
      Atomics.wait(
        new Int32Array(new SharedArrayBuffer(4)),
        0,
        0,
        GH_READ_RETRY_DELAYS_MS[attempt],
      );
      continue;
    }
    // Successful command output and all producer checks are outside the retry boundary.
    return JSON.parse(response);
  }
}

function artifactRequest(env) {
  const stage = env.ARTIFACT_STAGE;
  const dispatchId = env.ARTIFACT_DISPATCH_ID;
  requireValue(["npm", "candidate", "docker"].includes(stage), "Invalid artifact stage.");
  requireValue(
    new RegExp(`^full-release-validation-[1-9][0-9]*-[1-9][0-9]*-artifacts-${stage}$`, "u").test(
      dispatchId,
    ),
    "Artifact producer requires an exact FRV dispatch identity.",
  );
  requireValue(SHA.test(env.TARGET_SHA), "Invalid artifact source SHA.");
  requireValue(SHA.test(env.PARENT_WORKFLOW_SHA), "Invalid artifact tooling SHA.");
  requireValue(
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(env.GITHUB_REPOSITORY),
    "Invalid artifact repository.",
  );
  requireValue(
    typeof env.RELEASE_TAG === "string" &&
      env.RELEASE_TAG.startsWith("v") &&
      parseReleaseVersion(env.RELEASE_TAG.slice(1))?.version === env.RELEASE_TAG.slice(1),
    "Invalid artifact release tag.",
  );
  requireValue(
    ["all", "prepare", "build-only"].includes(env.PREFLIGHT_PHASE),
    "Invalid artifact npm preparation phase.",
  );
  requireValue(
    typeof env.CHILD_WORKFLOW_REF === "string" &&
      /^\S+$/u.test(env.CHILD_WORKFLOW_REF) &&
      [...env.CHILD_WORKFLOW_REF].every(
        (char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127,
      ),
    "Invalid artifact workflow ref.",
  );
  return {
    stage,
    dispatchId,
    repository: env.GITHUB_REPOSITORY,
    sourceSha: env.TARGET_SHA,
    toolingSha: env.PARENT_WORKFLOW_SHA,
    workflowRef: env.CHILD_WORKFLOW_REF,
    releaseTag: env.RELEASE_TAG,
    preflightPhase: env.PREFLIGHT_PHASE,
  };
}

function validateArtifactParent(request, parent, env) {
  const [, runId, attempt] = request.dispatchId.match(
    /^full-release-validation-([0-9]+)-([0-9]+)-artifacts-/u,
  );
  requireValue(
    String(parent.id) === runId &&
      String(parent.run_attempt) === attempt &&
      parent.event === "workflow_dispatch" &&
      String(parent.path).split("@", 1)[0] === ".github/workflows/full-release-validation.yml" &&
      parent.repository?.full_name === request.repository &&
      parent.head_repository?.full_name === request.repository &&
      parent.head_sha === request.toolingSha &&
      parent.head_branch === request.workflowRef &&
      // GitHub reports a parent as "queued" whenever any of its jobs is still
      // waiting for a runner, even while this producer runs from it; both mean
      // the parent is live and unfinished. A completed parent stays rejected.
      (parent.status === "in_progress" || parent.status === "queued") &&
      parent.conclusion === null &&
      env.GITHUB_SHA === request.toolingSha &&
      env.GITHUB_REF_NAME === request.workflowRef,
    "Artifact preparation requires its exact active FRV parent and frozen tooling.",
  );
}

function validateArtifactProducerTuple(runId, runAttempt) {
  requireValue(
    DECIMAL.test(String(runId)) && DECIMAL.test(String(runAttempt)),
    "Invalid artifact producer tuple.",
  );
}

export function validateArtifactProducerRun(
  request,
  run,
  runId,
  runAttempt,
  { allowNewerAttempts = false, allowFailure = false } = {},
) {
  validateArtifactProducerTuple(runId, runAttempt);
  const plugin = request.stage === "plugin-npm";
  const workflow = plugin ? ".github/workflows/plugin-npm-release.yml" : WORKFLOW;
  const title = plugin
    ? `Plugin NPM Artifact Preflight [${request.npmDistTag}] ${request.sourceSha} (${request.dispatchId})`
    : `Full Release Artifacts ${request.dispatchId}`;
  requireValue(
    String(run.id) === String(runId) &&
      (allowNewerAttempts
        ? DECIMAL.test(String(run.run_attempt)) && BigInt(run.run_attempt) >= BigInt(runAttempt)
        : String(run.run_attempt) === String(runAttempt)) &&
      run.event === "workflow_dispatch" &&
      String(run.path).split("@", 1)[0] === workflow &&
      run.repository?.full_name === request.repository &&
      run.head_repository?.full_name === request.repository &&
      run.head_sha === request.toolingSha &&
      run.head_branch === request.workflowRef &&
      run.display_title === title,
    "Artifact producer run identity changed.",
  );
  requireValue(
    allowFailure || run.status !== "completed" || run.conclusion === "success",
    `Artifact ${request.stage} producer failed: ${run.html_url}`,
  );
  return run;
}

function readArtifactRun(request, runId, runAttempt, options, runGh) {
  validateArtifactProducerTuple(runId, runAttempt);
  return validateArtifactProducerRun(
    request,
    api(request.repository, `actions/runs/${runId}`, runGh),
    runId,
    runAttempt,
    options,
  );
}

function validateArtifactReceipt(receipt, request, runId, runAttempt) {
  const { outputs, ...identity } = receipt;
  requireValue(
    isDeepStrictEqual(identity, {
      schema: SCHEMA,
      ...request,
      runId: String(runId),
      runAttempt: String(runAttempt),
    }) && isRecord(outputs),
    "Artifact receipt does not match its exact request and producer attempt.",
  );
  if (request.stage === "npm") {
    const raw = JSON.parse(outputs.prepared_bundle_json);
    validatePreparedNpmBundleDescriptor({
      descriptor: raw,
      repository: request.repository,
      sourceSha: request.sourceSha,
      toolingSha: request.toolingSha,
    });
    requireValue(
      raw.producer.runId === String(runId) && BigInt(raw.producer.runAttempt) <= BigInt(runAttempt),
      "Raw npm bundle came from another artifact producer.",
    );
    if (["all", "build-only"].includes(request.preflightPhase)) {
      const qualified = JSON.parse(outputs.qualified_preflight_bundle_json);
      requireValue(
        qualified.schema ===
          (request.preflightPhase === "build-only"
            ? SEALED_NPM_PREFLIGHT_SCHEMA
            : QUALIFIED_NPM_PREFLIGHT_SCHEMA) &&
          qualified.source.sha === request.sourceSha &&
          qualified.producer.runId === String(runId) &&
          DECIMAL.test(qualified.producer.runAttempt) &&
          BigInt(qualified.producer.runAttempt) <= BigInt(runAttempt) &&
          qualified.producer.workflowSha === request.toolingSha,
        "Qualified npm bundle came from another artifact producer.",
      );
    }
  } else if (request.stage === "candidate") {
    const binding = validateFullReleaseCandidateBinding(JSON.parse(outputs.binding_json));
    requireValue(
      outputs.state === "ready" &&
        binding.request.targetSha === request.sourceSha &&
        binding.request.toolingSha === request.toolingSha &&
        binding.request.repository === request.repository,
      "Candidate receipt does not match the source and tooling.",
    );
  } else {
    requireValue(
      outputs.prepared_run_id === String(runId) &&
        outputs.prepared_run_attempt === String(runAttempt) &&
        SHA256.test(outputs.prepared_manifest_sha256) &&
        typeof outputs.prepared_artifact_name === "string" &&
        outputs.prepared_artifact_name,
      "Docker receipt does not match its artifact producer.",
    );
  }
  return outputs;
}

class PublicationArtifactUnavailable extends Error {}

function retainedArtifactGh(args) {
  let response;
  try {
    response = runReleaseToolingGh(args);
  } catch (error) {
    if (
      /^repos\/[^/]+\/[^/]+\/actions\/artifacts\/[1-9][0-9]*$/u.test(args[1]) &&
      /\(HTTP (?:404|410)\)/u.test(String(error.stderr))
    ) {
      throw new PublicationArtifactUnavailable("Original publication artifact is unavailable.");
    }
    throw error;
  }
  if (
    /^repos\/[^/]+\/[^/]+\/actions\/artifacts\/[1-9][0-9]*$/u.test(args[1]) &&
    JSON.parse(response).expired === true
  ) {
    throw new PublicationArtifactUnavailable("Original publication artifact has expired.");
  }
  return response;
}

function findArtifact(request, runId, name, { retained = false, runGh } = {}) {
  const scope = runId ? `actions/runs/${runId}` : "actions";
  const response = api(
    request.repository,
    `${scope}/artifacts?name=${encodeURIComponent(name)}&per_page=100`,
    runGh,
  );
  requireValue(
    Array.isArray(response.artifacts) &&
      Number.isSafeInteger(response.total_count) &&
      response.total_count <= 100 &&
      response.artifacts.length === response.total_count,
    "Artifact descriptor inventory is incomplete.",
  );
  const matches = response.artifacts.filter((artifact) => artifact.name === name);
  requireValue(matches.length <= 1, "Artifact descriptor is ambiguous.");
  if (!matches.length) {
    return undefined;
  }
  const metadata = matches[0];
  if (retained && metadata.expired === true) {
    throw new PublicationArtifactUnavailable("Original publication artifact has expired.");
  }
  return metadata;
}

async function readArtifact(
  request,
  runId,
  name,
  fileName,
  { retained = false, runGh, immutableReads, retryMetadataNotFound = false, deadlineMs } = {},
) {
  const metadata = findArtifact(request, runId, name, { retained, runGh });
  if (!metadata) {
    return undefined;
  }
  const { archiveBytes } = await downloadExactActionsArtifactArchive({
    expected: {
      repository: request.repository,
      artifactId: metadata.id,
      artifactName: name,
      artifactDigest: metadata.digest,
      artifactSizeBytes: metadata.size_in_bytes,
      artifactExpiresAt: metadata.expires_at,
      runId: Number(runId ?? metadata.workflow_run?.id),
      workflowSha: request.toolingSha,
    },
    maxArchiveBytes: MAX_ARCHIVE_BYTES,
    token: process.env.GH_TOKEN,
    immutableReads,
    retryMetadataNotFound: !retained && retryMetadataNotFound,
    outerDeadlineMs: deadlineMs,
  }).catch((/** @type {unknown} */ error) => {
    if (
      retained &&
      error instanceof Error &&
      /^GitHub Actions artifact (?:metadata|download) returned HTTP (?:404|410)\.$/u.test(
        error.message,
      )
    ) {
      throw new PublicationArtifactUnavailable("Original publication artifact is unavailable.");
    }
    throw error;
  });
  const files = inspectActionsArtifactZip(archiveBytes, [fileName], {
    maxArchiveBytes: MAX_ARCHIVE_BYTES,
    maxCompressedEntryBytes: MAX_ARCHIVE_BYTES,
    maxEntryBytes: MAX_RECEIPT_BYTES,
    maxExpandedBytes: MAX_RECEIPT_BYTES,
  });
  return {
    runId: String(metadata.workflow_run.id),
    value: JSON.parse(files.get(fileName).toString("utf8")),
    bytes: files.get(fileName),
    metadata,
    archiveSha256: createHash("sha256").update(archiveBytes).digest("hex"),
  };
}

function verifyRetainedArtifact({
  repository,
  artifact,
  producer,
  workflowRef,
  workflowPath,
  job,
  dockerUpload,
  runGh = retainedArtifactGh,
}) {
  const metadata = JSON.parse(
    runGh(["api", `repos/${repository}/actions/artifacts/${artifact.id}`]),
  );
  const run = api(
    repository,
    `actions/runs/${producer.runId}/attempts/${producer.runAttempt}`,
    runGh,
  );
  const expected = {
    repository,
    artifactId: Number(artifact.id),
    artifactName: artifact.name,
    artifactDigest: artifact.digest.startsWith("sha256:")
      ? artifact.digest
      : "sha256:" + artifact.digest,
    artifactSizeBytes: artifact.sizeBytes ?? metadata.size_in_bytes,
    runId: Number(producer.runId),
    runAttempt: Number(producer.runAttempt),
    workflowSha: producer.workflowSha,
    workflowHeadBranch: workflowRef,
    workflowPath,
    workflowEvent: "workflow_dispatch",
    runStatePolicy: job ? "completed-producer-success" : "completed-success",
    ...(job ? { producerJobName: job } : {}),
    artifactExpiresAt: metadata.expires_at,
  };
  validateActionsArtifactBinding({
    expected,
    artifactMetadata: metadata,
    workflowRun: { ...run, path: String(run.path).split("@", 1)[0] },
  });
  if (dockerUpload) {
    const uploadJob = api(repository, `actions/jobs/${dockerUpload.jobId}`, runGh);
    const steps = uploadJob.steps?.filter((step) => step.name === "Upload immutable OCI payload");
    const upload = steps?.[0];
    const created = Date.parse(metadata.created_at);
    requireValue(
      dockerUpload.workflowRef === producer.workflowRef &&
        dockerUpload.preparationWorkflowRef === producer.preparationWorkflowRef &&
        String(uploadJob.id) === dockerUpload.jobId &&
        String(uploadJob.run_id) === dockerUpload.runId &&
        String(uploadJob.run_attempt) === dockerUpload.runAttempt &&
        uploadJob.name === dockerUpload.jobName &&
        uploadJob.head_sha === expected.workflowSha &&
        uploadJob.status === "completed" &&
        uploadJob.conclusion === "success" &&
        steps?.length === 1 &&
        upload.status === "completed" &&
        upload.conclusion === "success" &&
        created >= Date.parse(upload.started_at) &&
        created <= Date.parse(upload.completed_at) &&
        Number.isSafeInteger(artifact.sizeBytes) &&
        artifact.sizeBytes > 0 &&
        Date.parse(metadata.expires_at) > Date.now(),
      `Retained Docker artifact does not match its sealed upload: ${artifact.name}.`,
    );
  }
  return expected;
}

// Selecting bytes is independent of selecting a successful aggregate verdict.
// The original admission/plan and artifact owners authenticate every producer;
// the new parent still has to qualify every selected workload and pass normally.
export async function selectPublicationArtifactSource(selectionInput, env, providedClient) {
  const { validatePublicationArtifactSelection } =
    await import("./lib/full-release-publication-inputs.mjs");
  const { createReleaseEvidenceClient, restoreOriginalPublicationAdmission } =
    await import("./release-ci-summary.mjs");
  const { discoverPublicationArtifacts } =
    await import("./lib/full-release-publication-artifacts.mjs");
  const { verifySealedFullReleaseCandidate, candidateArtifactJsonFromBinding } =
    await import("./lib/full-release-candidate-reuse.mjs");
  const selection = validatePublicationArtifactSelection(selectionInput);
  const client = providedClient ?? createReleaseEvidenceClient(env.GITHUB_REPOSITORY);
  const current = JSON.parse(env.SOURCE_ADMISSION_JSON);
  const parent = await client.getRun(selection.runId);
  requireValue(
    parent.run_attempt === selection.runAttempt && parent.status === "completed",
    "Selected publication artifact parent attempt changed or is not terminal.",
  );
  const indexed = await client.loadExecutionPlanEvidence(selection.runId);
  requireValue(
    indexed?.plan?.sourceAdmission,
    "Selected publication source has no authenticated plan.",
  );
  const { plan, source } = await restoreOriginalPublicationAdmission({
    request: indexed?.plan?.sourceAdmission,
    client,
  });
  requireValue(
    source.runId === selection.runId &&
      source.candidateSha === env.TARGET_SHA &&
      source.repository === env.GITHUB_REPOSITORY &&
      current?.qualificationAdmission &&
      source.qualificationAdmission &&
      source.targetContextRef === current.targetContextRef &&
      isDeepStrictEqual(source.publicationSelection, current.publicationSelection),
    "Selected publication artifact source differs from the admitted candidate or publication selection.",
  );
  await client.verifyQualificationAdmission({
    descriptor: source.qualificationAdmission,
    repository: env.GITHUB_REPOSITORY,
    candidateSha: env.TARGET_SHA,
    qualificationSha: source.workflow.sha,
    workflowRef: parent.head_branch,
    inputs: plan.qualificationInputs,
  });
  const request = validateFullReleaseCandidateRequest(JSON.parse(env.CANDIDATE_REQUEST_JSON));
  const candidate = validateFullReleaseCandidateBinding(plan.candidate);
  requireValue(
    isDeepStrictEqual({ ...candidate.request, toolingSha: request.toolingSha }, request),
    "Selected publication candidate request differs from the admitted workload inputs.",
  );
  await verifySealedFullReleaseCandidate({
    binding: candidate,
    consumerRunId: env.GITHUB_RUN_ID,
    consumerRunAttempt: env.GITHUB_RUN_ATTEMPT,
    readArtifact: (id) => client.getArtifact(id),
    readRunAttempt: (id, attempt) => client.getRunAttempt(id, Number(attempt)),
    readWorkflowJobs: async (id, attempt) => {
      const jobs = await client.getRunAttemptJobs(id, Number(attempt), { requireComplete: true });
      return { jobs, total_count: jobs.length };
    },
    downloadArchive: (options) => client.downloadArtifactArchive(options),
    token: env.GH_TOKEN,
  });
  const jobs = await client.getRunAttemptJobs(selection.runId, 1, { requireComplete: true });
  const descriptors = await discoverPublicationArtifacts(
    parent,
    source,
    jobs,
    client,
    candidate,
    plan.qualificationInputs,
  );
  const raw = descriptors.publicationArtifacts.npmPreflight?.preparedBundle;
  requireValue(
    raw?.package?.sha256 === candidate.package.packageSha256,
    "Selected candidate package differs from the prepared publication bytes.",
  );
  const root = {
    workflowName: "Full Release Validation",
    runId: selection.runId,
    runAttempt: String(selection.runAttempt),
    sourceParentRunAttempt: plan.parentRunAttempt,
    targetSha: source.candidateSha,
    workflowSha: source.workflow.sha,
    workflowRef: parent.head_branch,
    workflowFullRef: source.workflow.ref,
    publicationArtifacts: descriptors.publicationArtifacts,
  };
  // Final verification has no dispatch environment; the sealed candidate owns the tag.
  const releaseTag = `v${candidate.package.version}`;
  requireValue(
    env.RELEASE_TAG === undefined || env.RELEASE_TAG === releaseTag,
    "Selected publication release tag differs from the sealed candidate.",
  );
  const retained = await client.verifyRetainedPublicationArtifacts(root, {
    ...env,
    RELEASE_TAG: releaseTag,
  });
  return {
    source,
    candidate,
    publicationArtifacts: root.publicationArtifacts,
    outputs: {
      ...retained.outputs,
      publication_artifact_source: JSON.stringify(source),
      candidate_binding_json: JSON.stringify(candidate),
      candidate_artifact_json: candidateArtifactJsonFromBinding(candidate),
    },
  };
}

async function reusePublicationArtifacts(env) {
  const source = JSON.parse(env.SOURCE_ADMISSION_JSON || "null");
  const selected = source?.coverage?.publication_artifact_source_json;
  if (selected) {
    output((await selectPublicationArtifactSource(JSON.parse(selected), env)).outputs);
    return;
  }
  if (
    env.EVIDENCE_REUSE !== "true" ||
    env.EVIDENCE_POLICY !== "exact-target-full-validation-v1" ||
    env.EVIDENCE_SHA !== env.TARGET_SHA ||
    !source?.qualificationAdmission
  ) {
    output({ publication_artifacts_reused: "false" });
    return;
  }
  const admission = source.qualificationAdmission;
  const validator =
    env.OPENCLAW_RELEASE_CI_SUMMARY_VALIDATOR ??
    fileURLToPath(new URL("./release-ci-summary.mjs", import.meta.url));
  const evidence = JSON.parse(
    execFileSync(
      process.execPath,
      [
        validator,
        "--validate-run",
        env.EVIDENCE_ROOT_RUN_ID,
        "--repo",
        env.GITHUB_REPOSITORY,
        "--trusted-workflow-ref",
        admission.workflowHeadBranch,
        "--trusted-workflow-full-ref",
        admission.workflowFullRef,
        "--trusted-workflow-sha",
        admission.workflowSha,
        "--verifier-source-sha",
        admission.workflowSha,
        "--verifier-source-file",
        validator,
        "--qualification-reuse-json",
        JSON.stringify({
          candidateSha: env.TARGET_SHA,
          qualificationSha: env.PARENT_WORKFLOW_SHA,
          workflowRef: env.GITHUB_REF_NAME,
          descriptor: admission,
          inputs: JSON.parse(env.QUALIFICATION_INPUTS_JSON),
        }),
        "--json",
      ],
      {
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        timeout: 6 * 60_000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    ),
  );
  const root = evidence.manifest;
  requireValue(
    evidence.schema === "openclaw.release-validation-evidence/v4" &&
      evidence.valid === true &&
      evidence.directRoot === true &&
      evidence.current?.conclusion === "success" &&
      evidence.root?.runId === env.EVIDENCE_ROOT_RUN_ID &&
      evidence.root.targetSha === env.TARGET_SHA &&
      root?.workflowSha === env.PARENT_WORKFLOW_SHA,
    "Publication artifact reuse requires an authenticated exact qualification root.",
  );
  const artifacts = root.publicationArtifacts;
  const qualified = artifacts?.npmPreflight;
  const raw = qualified?.preparedBundle;
  const docker = artifacts?.docker;
  // Historical embedded producers retain their fresh preparation route.
  if (
    !raw ||
    !docker ||
    qualified.producer?.workflowRef !==
      `${env.GITHUB_REPOSITORY}/${WORKFLOW}@${root.workflowFullRef}` ||
    (env.PLUGIN_NPM_REQUIRED === "true" && !artifacts.pluginNpm)
  ) {
    output({ publication_artifacts_reused: "false" });
    return;
  }
  output((await verifyRetainedPublicationArtifacts(root, env)).outputs);
}

// The caller authenticates the root. This verifies its original producers, never
// dispatches replacements, and deliberately lets unavailable artifacts fail closed.
// Payload SHA-256 values hash the complete Actions ZIP; npm entries additionally
// report the verified package digest, and Docker reports its manifest digest.
// authenticatedPayloads must come from a caller-authenticated successful recovery.
// Reuse checks each reconstructed record; the caller checks the complete inventory.
export async function verifyRetainedPublicationArtifacts(root, env, options = {}) {
  requireValue(
    root?.workflowName === "Full Release Validation" &&
      DECIMAL.test(String(root.runId)) &&
      DECIMAL.test(String(root.runAttempt)) &&
      DECIMAL.test(String(root.sourceParentRunAttempt)) &&
      SHA.test(root.targetSha) &&
      (env.TARGET_SHA === undefined || root.targetSha === env.TARGET_SHA) &&
      SHA.test(root.workflowSha) &&
      typeof root.workflowRef === "string" &&
      root.workflowRef.length > 0 &&
      /^refs\/(?:heads|tags)\/.+$/u.test(root.workflowFullRef),
    "Retained publication artifacts require their original qualification root.",
  );
  const { immutableReads } = options;
  const runGh = (args) => {
    if (!immutableReads) {
      return retainedArtifactGh(args);
    }
    // Capture unprojected job pages so every consumer of the same route sees
    // the same raw response. Current runs and artifact metadata never replay.
    const query = args.indexOf("--jq");
    const request = query < 0 ? args : [...args.slice(0, query), ...args.slice(query + 2)];
    const route = request[1].replace("repos/" + env.GITHUB_REPOSITORY + "/", "");
    return immutableReads.text(route, () => retainedArtifactGh(request));
  };
  const readOptions = { retained: true, runGh, immutableReads };
  const artifacts = root.publicationArtifacts;
  const qualified = artifacts?.npmPreflight;
  const raw = qualified?.preparedBundle;
  const docker = artifacts?.docker;
  requireValue(
    raw &&
      docker &&
      qualified.producer?.workflowRef ===
        `${env.GITHUB_REPOSITORY}/${WORKFLOW}@${root.workflowFullRef}` &&
      (env.PLUGIN_NPM_REQUIRED !== "true" || artifacts.pluginNpm),
    "Original publication artifact descriptors are unavailable.",
  );
  const expectedPackage = options.expectedPackage;
  requireValue(
    expectedPackage === undefined ||
      (options.verifyPayloads === true &&
        typeof expectedPackage.fileName === "string" &&
        /^[A-Za-z0-9_.-]+\.tgz$/u.test(expectedPackage.fileName) &&
        SHA256.test(expectedPackage.sha256) &&
        raw.package?.sha256 === expectedPackage.sha256),
    "Retained npm package differs from the expected package.",
  );
  const authenticatedPayloads = options.authenticatedPayloads;
  requireValue(
    authenticatedPayloads === undefined ||
      (options.verifyPayloads === true && Array.isArray(authenticatedPayloads)),
    "Authenticated payload reuse requires payload verification and an inventory array.",
  );
  const payloads = [];
  const recordPayload = (payload) => {
    if (authenticatedPayloads !== undefined) {
      const matches = authenticatedPayloads.filter((entry) => entry.kind === payload.kind);
      requireValue(
        matches.length === 1 && isDeepStrictEqual(matches[0], payload),
        `Retained ${payload.kind} payload differs from the authenticated recovery inventory.`,
      );
    }
    payloads.push(payload);
  };
  const retainPayload = async (kind, expected, packageIdentity, mode = "archive") => {
    if (!options.verifyPayloads) {
      return undefined;
    }
    const params = { expected, token: env.GH_TOKEN ?? process.env.GH_TOKEN };
    let archiveBytes;
    // Live metadata and producer checks precede this call. An exact authenticated
    // record lets us retain the full ZIP digest without downloading its body again.
    // Returning no bytes also avoids repeating already-authenticated npm semantics.
    let archiveSha256 = expected.artifactDigest.slice("sha256:".length);
    if (authenticatedPayloads === undefined && mode !== "metadata") {
      if (mode === "digest") {
        const verified = await verifyExactActionsArtifactDigest({
          ...params,
          archiveTimeoutMs: options.dockerArchiveTimeoutMs,
        });
        archiveSha256 = verified.digest.slice("sha256:".length);
      } else {
        archiveBytes = (await downloadExactActionsArtifactArchive(params)).archiveBytes;
        archiveSha256 = createHash("sha256").update(archiveBytes).digest("hex");
      }
    }
    recordPayload({
      kind,
      artifact: {
        id: String(expected.artifactId),
        name: expected.artifactName,
        digest: expected.artifactDigest,
        sizeBytes: expected.artifactSizeBytes,
        expiresAt: expected.artifactExpiresAt,
      },
      producer: {
        runId: String(expected.runId),
        runAttempt: String(expected.runAttempt),
        workflowSha: expected.workflowSha,
      },
      sha256: archiveSha256,
      ...(packageIdentity ? { package: packageIdentity } : {}),
    });
    return archiveBytes;
  };
  const baseRequest = {
    repository: env.GITHUB_REPOSITORY,
    sourceSha: root.targetSha,
    toolingSha: root.workflowSha,
    workflowRef: root.workflowRef,
    releaseTag: env.RELEASE_TAG,
    preflightPhase: "all",
  };
  const receiptFor = async (stage, runId, runAttempt) => {
    const request = {
      ...baseRequest,
      stage,
      dispatchId: `full-release-validation-${root.runId}-${root.sourceParentRunAttempt}-artifacts-${stage}`,
    };
    const run = readArtifactRun(request, runId, runAttempt, undefined, runGh);
    requireValue(
      run.status === "completed" && run.conclusion === "success",
      "Reused artifact producer must be successful.",
    );
    const receipt = await readArtifact(
      request,
      runId,
      `full-release-artifact-receipt-${runId}-${runAttempt}`,
      "artifact-receipt.json",
      readOptions,
    );
    if (!receipt) {
      throw new PublicationArtifactUnavailable(
        "Original publication artifact receipt is unavailable.",
      );
    }
    return validateArtifactReceipt(receipt.value, request, runId, runAttempt);
  };
  const npm = resolveFullReleaseNpmPreflight({
    manifest: root,
    repository: baseRequest.repository,
    runId: root.runId,
    runAttempt: root.runAttempt,
    sourceSha: baseRequest.sourceSha,
    toolingSha: baseRequest.toolingSha,
    runGh,
  });
  const npmReceipt = await receiptFor("npm", qualified.producer.runId, String(npm.run.run_attempt));
  requireValue(
    isDeepStrictEqual(JSON.parse(npmReceipt.prepared_bundle_json), raw) &&
      isDeepStrictEqual(JSON.parse(npmReceipt.qualified_preflight_bundle_json), qualified),
    "Reused npm receipts differ from the authenticated root.",
  );
  verifyNpmBundleProducer({
    producer: raw.producer,
    repository: baseRequest.repository,
    toolingSha: baseRequest.toolingSha,
    requireCompletedParent: true,
    runGh,
  });
  const rawBinding = verifyRetainedArtifact({
    runGh,
    repository: baseRequest.repository,
    artifact: raw.artifact,
    producer: raw.producer,
    workflowRef: root.workflowRef,
    workflowPath: WORKFLOW,
    job: raw.producer.jobName,
  });
  const packageIdentity = { fileName: raw.package.fileName, sha256: raw.package.sha256 };
  const rawBytes = await retainPayload("raw-npm", rawBinding, packageIdentity);
  if (rawBytes) {
    const files = inspectActionsArtifactZipWithPolicy(rawBytes, {
      expectedEntries: [
        "package-bundle.json",
        raw.package.fileName,
        ...raw.corePackages.map((entry) => entry.tarballName),
      ],
      maxEntryBytes: (name) => (name.endsWith(".tgz") ? 192 : 1) * 1024 * 1024,
    });
    verifyPreparedNpmBundleFiles({ descriptor: raw, files });
  }
  const qualifiedBinding = options.verifyPayloads
    ? verifyRetainedArtifact({
        runGh,
        repository: baseRequest.repository,
        artifact: qualified.artifact,
        producer: qualified.producer,
        workflowRef: root.workflowRef,
        workflowPath: WORKFLOW,
        job: qualified.producer.jobName,
      })
    : undefined;
  const qualifiedBytes =
    qualifiedBinding && (await retainPayload("qualified-npm", qualifiedBinding, packageIdentity));
  if (qualifiedBytes) {
    const files = inspectActionsArtifactZipWithPolicy(qualifiedBytes, {
      minEntries: 1,
      maxEntries: 1024,
      // The exact archive digest already authenticates the full inventory. Only
      // the package and manifest need semantic inspection here, not extraction.
      allowPath: () => true,
      maxEntryBytes: (name) => (name.endsWith(".tgz") ? 192 : 32) * 1024 * 1024,
    });
    requireValue(
      files.has("preflight-manifest.json") &&
        createHash("sha256").update(files.get("preflight-manifest.json")).digest("hex") ===
          qualified.manifestSha256,
      "Retained qualified npm manifest digest mismatch.",
    );
    const packageBytes = files.get(raw.package.fileName);
    requireValue(
      packageBytes &&
        createHash("sha256").update(packageBytes).digest("hex") ===
          (expectedPackage?.sha256 ?? raw.package.sha256),
      "Retained qualified npm package digest mismatch.",
    );
  }
  const sdk = findArtifact(
    baseRequest,
    qualified.producer.runId,
    `plugin-sdk-api-release-diff-${qualified.producer.runId}-${qualified.producer.runAttempt}`,
    readOptions,
  );
  if (!sdk) {
    throw new PublicationArtifactUnavailable("Original Plugin SDK evidence is unavailable.");
  }
  await retainPayload(
    "sdk",
    verifyRetainedArtifact({
      runGh,
      repository: baseRequest.repository,
      artifact: sdk,
      producer: qualified.producer,
      workflowRef: root.workflowRef,
      workflowPath: WORKFLOW,
      job: qualified.producer.jobName,
    }),
  );

  const dockerReceipt = await receiptFor("docker", docker.preparedRunId, docker.preparedRunAttempt);
  requireValue(
    [
      "prepared_run_id",
      "prepared_run_attempt",
      "prepared_artifact_name",
      "prepared_manifest_sha256",
    ].every(
      (key, index) =>
        dockerReceipt[key] ===
        [
          docker.preparedRunId,
          docker.preparedRunAttempt,
          docker.preparedArtifactName,
          docker.preparedManifestSha256,
        ][index],
    ),
    "Reused Docker receipt differs from the authenticated root.",
  );
  const prepared = await readArtifact(
    baseRequest,
    docker.preparedRunId,
    docker.preparedArtifactName,
    "manifest.json",
    readOptions,
  );
  if (!prepared) {
    throw new PublicationArtifactUnavailable("Original Docker manifest is unavailable.");
  }
  requireValue(
    createHash("sha256").update(prepared.bytes).digest("hex") === docker.preparedManifestSha256,
    "Reused Docker manifest bytes changed.",
  );
  const dockerManifest = validateDockerReleaseManifest(prepared.value, {
    repository: baseRequest.repository,
    sourceSha: baseRequest.sourceSha,
    tag: baseRequest.releaseTag,
    artifactName: docker.preparedArtifactName,
    runId: docker.preparedRunId,
    runAttempt: docker.preparedRunAttempt,
  });
  const preparationPath = ".github/workflows/docker-release-prepare.yml";
  const dockerRun = api(
    baseRequest.repository,
    `actions/runs/${docker.preparedRunId}/attempts/${docker.preparedRunAttempt}`,
    runGh,
  );
  requireValue(
    dockerManifest.toolingSha === baseRequest.toolingSha &&
      dockerManifest.producer.workflowRef ===
        `${baseRequest.repository}/${WORKFLOW}@${root.workflowFullRef}` &&
      dockerManifest.producer.preparationWorkflowRef ===
        `${baseRequest.repository}/${preparationPath}@${root.workflowFullRef}` &&
      dockerRun.referenced_workflows?.some(
        (workflow) =>
          workflow.path ===
            `${baseRequest.repository}/${preparationPath}@${baseRequest.toolingSha}` &&
          workflow.sha === baseRequest.toolingSha &&
          workflow.ref === root.workflowFullRef,
      ),
    "Reused Docker producer did not execute the exact qualification preparation workflow.",
  );
  const seal = api(baseRequest.repository, `actions/jobs/${dockerManifest.producer.jobId}`, runGh);
  requireValue(
    String(seal.id) === dockerManifest.producer.jobId &&
      String(seal.run_id) === docker.preparedRunId &&
      String(seal.run_attempt) === docker.preparedRunAttempt &&
      seal.name === dockerManifest.producer.jobName &&
      seal.head_sha === baseRequest.toolingSha &&
      seal.status === "completed" &&
      seal.conclusion === "success",
    "Reused Docker preparation job did not complete successfully.",
  );
  if (options.verifyPayloads) {
    const metadata = prepared.metadata;
    recordPayload({
      kind: "docker-manifest",
      artifact: {
        id: String(metadata.id),
        name: metadata.name,
        digest: metadata.digest,
        sizeBytes: metadata.size_in_bytes,
        expiresAt: metadata.expires_at,
      },
      producer: {
        runId: docker.preparedRunId,
        runAttempt: docker.preparedRunAttempt,
        workflowSha: baseRequest.toolingSha,
      },
      sha256: prepared.archiveSha256,
      manifestSha256: docker.preparedManifestSha256,
    });
  }
  for (const entry of dockerManifest.architectures) {
    const dockerUpload =
      options.verifyPayloads && options.recoverDockerFromUploadProof && !authenticatedPayloads
        ? entry.producer
        : undefined;
    await retainPayload(
      `docker-${entry.architecture}`,
      verifyRetainedArtifact({
        runGh,
        repository: baseRequest.repository,
        artifact: entry.artifact,
        producer: { ...dockerManifest.producer, workflowSha: dockerManifest.toolingSha },
        workflowRef: root.workflowRef,
        workflowPath: WORKFLOW,
        dockerUpload,
      }),
      undefined,
      dockerUpload ? "metadata" : "digest",
    );
  }
  if (artifacts.pluginNpm) {
    const plugin = artifacts.pluginNpm;
    requireValue(
      plugin.repository === baseRequest.repository &&
        plugin.workflowPath === ".github/workflows/plugin-npm-release.yml" &&
        plugin.workflowSha === baseRequest.toolingSha &&
        plugin.workflowHeadBranch === root.workflowRef &&
        plugin.workflowEvent === "workflow_dispatch" &&
        plugin.artifactName ===
          `plugin-npm-prepared-${baseRequest.sourceSha}-${plugin.runId}-${plugin.runAttempt}`,
      "Reused plugin npm producer differs from the root.",
    );
    const current = api(baseRequest.repository, `actions/runs/${plugin.runId}`, runGh);
    requireValue(
      current.run_attempt === plugin.runAttempt,
      "Reused plugin npm producer attempt changed.",
    );
    await retainPayload(
      "plugin-npm",
      verifyRetainedArtifact({
        runGh,
        repository: baseRequest.repository,
        artifact: {
          id: plugin.artifactId,
          name: plugin.artifactName,
          digest: plugin.artifactDigest,
          sizeBytes: plugin.artifactSizeBytes,
        },
        producer: plugin,
        workflowRef: root.workflowRef,
        workflowPath: plugin.workflowPath,
      }),
    );
  }
  const outputs = {
    publication_artifacts_reused: "true",
    prepared_bundle_json: JSON.stringify(raw),
    qualified_preflight_bundle_json: JSON.stringify(qualified),
    npm_run_id: qualified.producer.runId,
    npm_run_attempt: String(npm.run.run_attempt),
    ...Object.fromEntries(
      [
        "prepared_run_id",
        "prepared_run_attempt",
        "prepared_artifact_name",
        "prepared_manifest_sha256",
      ].map((key) => [key, dockerReceipt[key]]),
    ),
    descriptor_json: artifacts.pluginNpm ? JSON.stringify(artifacts.pluginNpm) : "",
  };
  requireValue(
    Buffer.byteLength(JSON.stringify(outputs)) <= MAX_RECEIPT_BYTES,
    "Reused publication artifact outputs exceed the receipt limit.",
  );
  return { outputs, payloads };
}

function output(values) {
  for (const [key, value] of Object.entries(values)) {
    requireValue(
      /^[a-z][a-z0-9_]*$/u.test(key) && typeof value === "string" && !/[\r\n]/u.test(value),
      "Artifact outputs must be single-line strings.",
    );
    appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
  }
}

async function resolveProducer(request, env) {
  let record;
  if (env.GITHUB_RUN_ATTEMPT === "1") {
    record = { request, runId: env.ARTIFACT_RUN_ID, runAttempt: env.ARTIFACT_RUN_ATTEMPT };
  } else {
    const artifact = await readArtifact(
      request,
      undefined,
      `${request.dispatchId}-dispatch`,
      "dispatch.json",
    );
    record = artifact?.value;
    requireValue(
      record && artifact.runId === record.runId && isDeepStrictEqual(record.request, request),
      "Original artifact dispatch is unavailable or changed; start a fresh FRV run.",
    );
  }
  const run = readArtifactRun(request, record.runId, record.runAttempt, {
    allowNewerAttempts: request.stage === "npm" || request.stage === "docker",
  });
  output({
    run_id: record.runId,
    run_attempt: String(run.run_attempt),
    dispatch_id: request.dispatchId,
  });
}

function attemptJobs(repository, toolingSha, runId, attempt, run) {
  const jobs = [];
  for (let page = 1; page <= 10; page += 1) {
    const response = api(
      repository,
      `actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`,
    );
    requireValue(
      Array.isArray(response.jobs) &&
        Number.isSafeInteger(response.total_count) &&
        response.total_count >= 0 &&
        response.total_count <= 1000,
      "Artifact producer job inventory is incomplete.",
    );
    requireValue(
      response.jobs.every(
        (job) =>
          String(job.run_id) === String(runId) &&
          String(job.run_attempt) === String(attempt) &&
          job.head_sha === toolingSha,
      ),
      "Artifact producer job identity changed.",
    );
    jobs.push(...response.jobs);
    if (jobs.length === response.total_count) {
      break;
    }
    // Live workflow expansion can race the count and rows in either direction.
    // Discard inconsistent live observations; never admit a partial inventory.
    if (
      run &&
      run.status !== "completed" &&
      (response.jobs.length < 100 || jobs.length > response.total_count)
    ) {
      return [];
    }
    requireValue(
      response.jobs.length === 100 && page < 10 && jobs.length < response.total_count,
      "Artifact producer job inventory is incomplete.",
    );
  }
  return jobs;
}

function artifactAttemptJobs(request, runId, attempt, run) {
  validateArtifactProducerRun(
    request,
    run ?? api(request.repository, `actions/runs/${runId}/attempts/${attempt}`),
    runId,
    attempt,
    { allowFailure: true },
  );
  return attemptJobs(request.repository, request.toolingSha, runId, attempt, run);
}

function schedulingJobSucceeded(run, jobs, name) {
  const matches = jobs.filter((job) => job.name === name);
  requireValue(matches.length <= 1, `Ambiguous scheduling job "${name}" in ${run.html_url}`);
  const job = matches[0];
  if (job?.status === "completed") {
    requireValue(
      job.conclusion === "success",
      `${name} ended with ${job.conclusion}: ${job.html_url}`,
    );
    return true;
  }
  requireValue(run.status !== "completed", `Missing successful "${name}" in ${run.html_url}`);
  return false;
}

function verifyInitialNpmPreparation(env) {
  // An all-jobs retry can rerun preparation after a red preflight. Only attempt
  // one's actual scheduling decision authorizes recovery of its dispatched children.
  const { GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: runId, GITHUB_SHA: toolingSha } = env;
  const run = api(repository, `actions/runs/${runId}/attempts/1`);
  requireValue(
    String(run.id) === runId &&
      run.run_attempt === 1 &&
      run.head_sha === toolingSha &&
      run.repository?.full_name === repository &&
      run.head_repository?.full_name === repository &&
      run.event === "workflow_dispatch" &&
      run.status === "completed" &&
      String(run.path).split("@", 1)[0] === ".github/workflows/full-release-validation.yml",
    "Original Full Release Validation attempt changed.",
  );
  schedulingJobSucceeded(
    run,
    attemptJobs(repository, toolingSha, runId, "1", run),
    INITIAL_NPM_PREPARATION_JOB,
  );
}

// GitHub reruns carry successful jobs forward. The prepared descriptor artifact
// is the durable producer identity; display names are presentation only.
async function effectiveNpmPreparationAttempt(request, runId, runAttempt) {
  readArtifactRun(request, runId, runAttempt);
  requireValue(BigInt(runAttempt) <= 100n, "Artifact producer attempt history exceeds its limit.");
  const successfulAttempts = [];
  for (let attempt = 1; attempt <= Number(runAttempt); attempt += 1) {
    const name = `openclaw-npm-package-descriptor-${runId}-${attempt}`;
    if (!findArtifact(request, runId, name)) {
      continue;
    }
    const descriptor = (await readArtifact(request, runId, name, "prepared-npm-bundle.json"))
      ?.value;
    validatePreparedNpmBundleDescriptor({
      descriptor,
      repository: request.repository,
      sourceSha: request.sourceSha,
      toolingSha: request.toolingSha,
    });
    requireValue(
      descriptor.producer.runId === String(runId) &&
        descriptor.producer.runAttempt === String(attempt),
      "Raw npm producer identity changed.",
    );
    const matches = artifactAttemptJobs(request, runId, attempt).filter(
      (job) =>
        String(job.id) === descriptor.producer.jobId && job.name === descriptor.producer.jobName,
    );
    requireValue(matches.length === 1, "Raw npm bundle requires its unique exact producer job.");
    if (matches[0].status === "completed" && matches[0].conclusion === "success") {
      successfulAttempts.push(String(attempt));
    }
  }
  requireValue(
    successfulAttempts.length <= 1,
    "Successful npm preparation was replaced; its frozen bytes cannot be adopted.",
  );
  return successfulAttempts[0] ?? String(runAttempt);
}

function assertNpmPreparationExecutionPreserved(request, runId, runAttempt, producer) {
  const sourceAttempt = Number(producer.runAttempt);
  const sourceJobs = artifactAttemptJobs(request, runId, sourceAttempt);
  const sourceMatches = sourceJobs.filter(
    (job) => String(job.id) === producer.jobId && job.name === producer.jobName,
  );
  requireValue(
    sourceMatches.length === 1 &&
      sourceMatches[0].status === "completed" &&
      sourceMatches[0].conclusion === "success",
    "Raw npm bundle requires its unique exact completed producer job.",
  );
  for (let attempt = sourceAttempt + 1; attempt <= Number(runAttempt); attempt += 1) {
    const matches = artifactAttemptJobs(request, runId, attempt).filter(
      (job) => job.name === producer.jobName,
    );
    requireValue(matches.length <= 1, "Artifact preparation job is ambiguous.");
    if (matches.length === 0 || sameJobExecution(sourceMatches[0], matches[0])) {
      continue;
    }
    if (matches[0].status !== "completed") {
      return false;
    }
    throw new Error("Successful npm preparation was replaced; its frozen bytes cannot be adopted.");
  }
  return true;
}

async function waitForArtifact(request, env) {
  const runId = env.ARTIFACT_RUN_ID;
  const runAttempt = env.ARTIFACT_RUN_ATTEMPT;
  requireValue(
    ["raw", "source-and-package", "receipt"].includes(env.ARTIFACT_OUTPUT),
    "Invalid artifact output.",
  );
  const preflight = env.ARTIFACT_OUTPUT === "source-and-package";
  const raw = preflight || env.ARTIFACT_OUTPUT === "raw";
  requireValue(!raw || request.stage === "npm", "Only npm exposes early raw artifacts.");
  requireValue(
    !preflight || request.preflightPhase === "all",
    "Preflight first requires full npm source checks.",
  );
  const rawAttempt = raw
    ? String(runAttempt) === "1"
      ? "1"
      : await effectiveNpmPreparationAttempt(request, runId, runAttempt)
    : undefined;
  const name = raw
    ? `openclaw-npm-package-descriptor-${runId}-${rawAttempt}`
    : `full-release-artifact-receipt-${runId}-${runAttempt}`;
  const deadline = Date.now() + WAIT_MINUTES * 60_000;
  let terminalGraceMs;
  let receipt;
  while (Date.now() < deadline) {
    const run = readArtifactRun(request, runId, runAttempt);
    // The original dispatch binds C to this one Q-owned child. Its source aggregate
    // completes only after the full source matrix; raw bytes retain their own verifier.
    const preflightJobs = preflight
      ? artifactAttemptJobs(request, runId, runAttempt, run)
      : undefined;
    if (preflightJobs) {
      schedulingJobSucceeded(
        run,
        preflightJobs,
        "Prepare npm artifacts / Prepare publishable npm package",
      );
    }
    const sourceReady =
      !preflightJobs ||
      schedulingJobSucceeded(
        run,
        preflightJobs,
        "Prepare npm artifacts / Check npm release source",
      );
    if (preflight && run.status === "completed") {
      // The producer is terminal. Give Actions a short indexing window for its
      // uploaded descriptor, then surface missing evidence while it can be diagnosed.
      terminalGraceMs ??= Date.now() + 60_000;
      requireValue(
        Date.now() < terminalGraceMs,
        `Completed npm producer has no verified package descriptor: ${run.html_url}`,
      );
    }
    if (raw || run.status === "completed") {
      let values;
      receipt ??= (
        await readArtifact(
          request,
          runId,
          name,
          raw ? "prepared-npm-bundle.json" : "artifact-receipt.json",
          { retryMetadataNotFound: raw, deadlineMs: terminalGraceMs ?? deadline },
        )
      )?.value;
      if (receipt && raw && sourceReady) {
        validatePreparedNpmBundleDescriptor({
          descriptor: receipt,
          repository: request.repository,
          sourceSha: request.sourceSha,
          toolingSha: request.toolingSha,
        });
        requireValue(
          receipt.producer.runId === String(runId) && receipt.producer.runAttempt === rawAttempt,
          "Raw npm producer identity changed.",
        );
        const job = api(request.repository, `actions/jobs/${receipt.producer.jobId}`);
        if (job.status === "completed") {
          verifyNpmBundleProducer({
            producer: receipt.producer,
            repository: request.repository,
            toolingSha: request.toolingSha,
          });
          if (
            assertNpmPreparationExecutionPreserved(request, runId, runAttempt, receipt.producer)
          ) {
            console.error(
              `Artifact preparation npm identity: job ${receipt.producer.jobId} (attempt ${receipt.producer.runAttempt})`,
            );
            values = { prepared_bundle_json: JSON.stringify(receipt) };
          }
        }
      } else if (receipt && !raw) {
        values = validateArtifactReceipt(receipt, request, runId, runAttempt);
        if (request.stage === "npm") {
          const prepared = JSON.parse(values.prepared_bundle_json);
          readArtifactRun(request, runId, runAttempt);
          verifyNpmBundleProducer({
            producer: prepared.producer,
            repository: request.repository,
            toolingSha: request.toolingSha,
            requireCompletedParent: true,
          });
        }
        if (request.stage === "npm" && ["all", "build-only"].includes(request.preflightPhase)) {
          const qualified = JSON.parse(values.qualified_preflight_bundle_json);
          verifyNpmBundleProducer({
            producer: qualified.producer,
            repository: request.repository,
            toolingSha: request.toolingSha,
            qualified: true,
            requireCompletedParent: true,
          });
        }
        if (request.stage === "candidate") {
          const binding = JSON.parse(values.binding_json);
          requireValue(
            binding.requestSha256 ===
              candidateRequestSha256(JSON.parse(env.CANDIDATE_REQUEST_JSON)),
            "Candidate request changed during acquisition.",
          );
        }
      }
      if (values) {
        // Downloads can outlive a producer rerun; historical job success does
        // not authorize handing off evidence from a replaced attempt.
        readArtifactRun(request, runId, runAttempt);
        output(values);
        return;
      }
    }
    if (run.status !== "completed") {
      const failedJob = (
        preflightJobs ?? artifactAttemptJobs(request, runId, runAttempt, run)
      ).find(
        (job) =>
          (!raw || job.name === "Prepare npm artifacts / Prepare publishable npm package") &&
          job.status === "completed" &&
          ["failure", "cancelled", "timed_out", "action_required", "startup_failure"].includes(
            job.conclusion,
          ),
      );
      if (failedJob) {
        readArtifactRun(request, runId, runAttempt);
        throw new Error(
          `Artifact ${request.stage} ${raw ? "package" : "qualification"} job ${failedJob.name} ended with ${failedJob.conclusion}: https://github.com/${request.repository}/actions/runs/${runId}/job/${failedJob.id}. Other producer jobs continue running.`,
        );
      }
    }
    console.error(
      `Waiting for ${request.stage} ${raw ? "package" : "qualification"}: ${run.html_url}`,
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 15_000);
    });
  }
  throw new Error(`Artifact producer did not complete within ${WAIT_MINUTES} minutes: ${runId}`);
}

async function main() {
  const env = process.env;
  const command = process.argv[2];
  if (command === "verify-initial-npm") {
    verifyInitialNpmPreparation(env);
    return;
  }
  if (command === "reuse") {
    try {
      await reusePublicationArtifacts(env);
    } catch (error) {
      if (
        !(error instanceof PublicationArtifactUnavailable) ||
        JSON.parse(env.SOURCE_ADMISSION_JSON || "null")?.coverage?.publication_artifact_source_json
      ) {
        throw error;
      }
      console.error(`${error.message} Preparing fresh publication artifacts.`);
      output({ publication_artifacts_reused: "false" });
    }
    return;
  }
  const request = artifactRequest(env);
  if (command === "admit") {
    const parentId = request.dispatchId.match(/^full-release-validation-([0-9]+)-/u)[1];
    validateArtifactParent(request, api(request.repository, `actions/runs/${parentId}`), env);
    if (request.stage === "candidate") {
      const candidate = validateFullReleaseCandidateRequest(JSON.parse(env.CANDIDATE_REQUEST_JSON));
      requireValue(
        candidate.repository === request.repository &&
          candidate.targetSha === request.sourceSha &&
          candidate.toolingSha === request.toolingSha,
        "Candidate request source or tooling changed.",
      );
      output({ request_sha256: candidateRequestSha256(candidate) });
    }
    // The producer owns its discovery record too: a parent rerun must not need
    // a cache or an artifact attached to the attempt it is replacing.
    const directory = join(env.RUNNER_TEMP, "full-release-artifact-dispatch");
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, "dispatch.json"),
      `${JSON.stringify({
        request,
        runId: env.GITHUB_RUN_ID,
        runAttempt: env.GITHUB_RUN_ATTEMPT,
      })}\n`,
    );
    output({ directory, dispatch_name: `${request.dispatchId}-dispatch` });
  } else if (command === "receipt") {
    const directory = join(env.RUNNER_TEMP, "full-release-artifact-receipt");
    const receipt = {
      schema: SCHEMA,
      ...request,
      runId: env.GITHUB_RUN_ID,
      runAttempt: env.GITHUB_RUN_ATTEMPT,
      outputs: JSON.parse(env.ARTIFACT_OUTPUTS_JSON),
    };
    validateArtifactReceipt(receipt, request, env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT);
    const json = JSON.stringify(receipt);
    requireValue(
      Buffer.byteLength(json) <= MAX_RECEIPT_BYTES,
      "Artifact receipt exceeds its byte limit.",
    );
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "artifact-receipt.json"), `${json}\n`);
    output({ directory });
  } else if (command === "wait") {
    await waitForArtifact(request, env);
  } else if (command === "resolve") {
    await resolveProducer(request, env);
  } else {
    throw new Error("Usage: full-release-artifacts.mjs <admit|resolve|receipt|wait|reuse>");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Finish module evaluation before the selector imports the summary, which imports this module.
  void main().catch(
    /** @param {unknown} error */ (error) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
}
