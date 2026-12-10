#!/usr/bin/env node
// P authenticates the operator request; Q supplies immutable policy data, never code.
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  inspectActionsArtifactZipWithPolicy,
  readBoundedRegularFile,
  validateActionsArtifactBinding,
  validateActionsArtifactProducerJob,
} from "./lib/actions-artifact-archive.mjs";
import { canonicalizeJsonValue, compareAscii } from "./lib/canonical-json.mjs";
import { releaseChildDispatchInputs } from "./lib/full-release-child-request.mjs";
import { execPlainGh } from "./lib/plain-gh.mjs";
import {
  QUALIFICATION_BASELINE_POLICY_PATH,
  qualificationBaselinePolicy,
  validateQualificationBaselinePolicy,
} from "./lib/qualification-admission-baselines.mjs";
import {
  observeBrowserRelayAvailability,
  validateBrowserRelayAvailability,
} from "./lib/qualification-admission-browser-relay.mjs";
import { isRecord } from "./lib/record-shared.mjs";
import {
  readReleaseValidationWaivers,
  releaseQualificationExemptions,
  validateQualificationExemptions,
} from "./lib/release-validation-waivers.mjs";
import {
  BROWSER_RELAY_AUTH_ROLLOUT_PATH,
  parseReleasePlanLockJson,
  validateBrowserRelayAuthRecord,
} from "./release-plan-contract.mjs";
import {
  QUALIFICATION_COVERAGE_PATH,
  resolveQualificationCoverage,
  validateQualificationCoverage,
  qualificationCoverageSha256,
} from "./release-qualification-coverage.mjs";
import { verifyReleaseToolingIdentity } from "./release-tooling-identity.mjs";

export const QUALIFICATION_ADMISSION_WORKFLOW = ".github/workflows/openclaw-release-prepare.yml";
export const QUALIFICATION_WORKFLOW = ".github/workflows/full-release-validation.yml";
export const QUALIFICATION_ADMISSION_FILE = "qualification-admission.json";
export const QUALIFICATION_ADMISSION_JOB = "Admit frozen candidate qualification";
export const QUALIFICATION_ADMISSION_UPLOAD = "Upload immutable qualification admission";
const REPOSITORY = "openclaw/openclaw";
const REQUEST_KIND = "openclaw.release-qualification-request/v1";
const RECEIPT_KIND = "openclaw.release-qualification-admission/v1";
const MAX_BYTES = 256 * 1024;
const MAX_ARCHIVE_BYTES = 512 * 1024;
const SHA = /^[a-f0-9]{40}$/u;
const DIGEST = /^sha256:[a-f0-9]{64}$/u;

function requireValue(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function exactKeys(value, keys, label) {
  requireValue(
    isRecord(value) &&
      isDeepStrictEqual(Object.keys(value).toSorted(compareAscii), keys.toSorted(compareAscii)),
    "Invalid " + label + " fields",
  );
}

function canonical(value) {
  const text = JSON.stringify(canonicalizeJsonValue(value));
  requireValue(
    Buffer.byteLength(text) <= MAX_BYTES,
    "Qualification admission exceeds its byte limit",
  );
  return text;
}

function digest(value) {
  return "sha256:" + createHash("sha256").update(value).digest("hex");
}

function json(raw, label) {
  requireValue(typeof raw === "string" || Buffer.isBuffer(raw), "Invalid " + label + " response");
  requireValue(Buffer.byteLength(raw) <= MAX_BYTES * 4, "Oversized " + label + " response");
  return JSON.parse(String(raw));
}

// Same synchronous args adapter as release-tooling-identity; ZIP calls preserve bytes.
export function runQualificationAdmissionGh(inputArgs) {
  const args = [...inputArgs];
  if (args[0] === "api") {
    if (!args.includes("--hostname")) {
      args.push("--hostname", "github.com");
    }
    if (!args.includes("Cache-Control: max-age=0")) {
      args.push("-H", "Cache-Control: max-age=0");
    }
  }
  const binary = args.some((arg) => /\/actions\/artifacts\/[1-9][0-9]*\/zip$/u.test(arg));
  const options = {
    encoding: binary ? null : "utf8",
    timeout: 60_000,
    killSignal: "SIGKILL",
    maxBuffer: binary ? MAX_ARCHIVE_BYTES : MAX_BYTES * 4,
    stdio: ["ignore", "pipe", "pipe"],
  };
  if (!binary) {
    return execPlainGh(args, options);
  }
  try {
    return execPlainGh([...args, "--allow-escape-sequences"], options);
  } catch (error) {
    // Older GitHub CLIs predate terminal-output sanitization and this option.
    if (
      !String(error?.stderr)
        .split(/\r?\n/u)
        .some((line) => line.trim() === "unknown flag: --allow-escape-sequences")
    ) {
      throw error;
    }
    return execPlainGh(args, options);
  }
}

function apiArgs(repository, path) {
  return [
    "api",
    "repos/" + repository + "/" + path,
    "--method",
    "GET",
    "--hostname",
    "github.com",
    "-H",
    "Cache-Control: max-age=0",
    "-H",
    "X-GitHub-Api-Version: 2026-03-10",
  ];
}

function api(repository, path, runGh) {
  return json(runGh(apiArgs(repository, path)), path);
}

export function semanticQualificationInputs(inputs) {
  requireValue(
    isRecord(inputs) && Object.keys(inputs).length <= 25,
    "Invalid qualification inputs",
  );
  const wire = {};
  for (const [key, value] of Object.entries(inputs)) {
    requireValue(
      /^[a-z][a-z0-9_]*$/u.test(key) &&
        (typeof value === "string" ||
          typeof value === "boolean" ||
          (typeof value === "number" && Number.isFinite(value))),
      "Invalid qualification input value",
    );
    wire[key] = String(value);
  }
  requireValue(
    typeof wire.trusted_workflow_json === "string",
    "Qualification source envelope is required",
  );
  const envelope = json(wire.trusted_workflow_json, "qualification source envelope");
  requireValue(isRecord(envelope), "Qualification source envelope must be an object");
  // Only the self-referential locator is excluded, not intent, lanes or Q identity.
  delete envelope.qualificationAdmission;
  wire.trusted_workflow_json = canonical(envelope);
  return canonicalizeJsonValue(wire);
}

function qualificationInputsMatch(requestInputs, observedInputs) {
  const observed = semanticQualificationInputs(observedInputs);
  // GitHub omits optional workflow_dispatch string inputs whose submitted
  // value is empty from the child run's inputs context. Preserve the complete
  // admitted request, then restore only those authenticated empty values for
  // comparison with the effective child-run input shape.
  for (const [key, value] of Object.entries(requestInputs)) {
    if (value === "" && !Object.hasOwn(observed, key)) {
      observed[key] = value;
    }
  }
  return isDeepStrictEqual(requestInputs, observed);
}

export function buildQualificationAdmissionRequest({
  repository,
  candidateSha,
  qualificationSha,
  requestId,
  transportRef,
  reviewed,
  inputs,
}) {
  const request = {
    kind: REQUEST_KIND,
    repository,
    candidateSha,
    qualificationSha,
    requestId,
    transportRef,
    reviewed,
    inputs: semanticQualificationInputs(inputs),
  };
  return validateQualificationAdmissionRequest(request);
}

export function validateQualificationAdmissionRequest(request) {
  exactKeys(
    request,
    [
      "kind",
      "repository",
      "candidateSha",
      "qualificationSha",
      "requestId",
      "transportRef",
      "reviewed",
      "inputs",
    ],
    "qualification request",
  );
  requireValue(
    request.kind === REQUEST_KIND &&
      request.repository === REPOSITORY &&
      SHA.test(request.candidateSha) &&
      SHA.test(request.qualificationSha) &&
      request.reviewed === true &&
      typeof request.requestId === "string" &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(request.requestId) &&
      typeof request.transportRef === "string" &&
      new RegExp(
        "^release-ci/" + request.qualificationSha.slice(0, 12) + "-[1-9][0-9]*$",
        "u",
      ).test(request.transportRef),
    "Qualification request must attest the exact reviewed C/Q tuple and transport",
  );
  const inputs = semanticQualificationInputs(request.inputs);
  requireValue(
    inputs.ref === request.candidateSha &&
      inputs.expected_sha === request.candidateSha &&
      isDeepStrictEqual(inputs, request.inputs),
    "Qualification request inputs are not complete canonical C inputs",
  );
  const envelope = JSON.parse(inputs.trusted_workflow_json);
  requireValue(
    isDeepStrictEqual(envelope.trustedWorkflow, {
      ref: request.transportRef,
      fullRef: "refs/heads/" + request.transportRef,
      sha: request.qualificationSha,
    }),
    "Qualification request workflow envelope differs from frozen Q",
  );
  canonical(request);
  return request;
}

export function qualificationAdmissionArtifactName(runId, runAttempt) {
  requireValue(
    Number.isSafeInteger(runId) && runId > 0 && Number.isSafeInteger(runAttempt) && runAttempt > 0,
    "Invalid admission run tuple",
  );
  return "release-qualification-admission-" + runId + "-" + runAttempt;
}

function actorIdentity(actor) {
  requireValue(
    isRecord(actor) &&
      Number.isSafeInteger(actor.id) &&
      actor.id > 0 &&
      typeof actor.login === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(?:\[bot\])?$/u.test(actor.login) &&
      ["User", "Bot"].includes(actor.type) &&
      actor.login !== "github-actions[bot]" &&
      actor.id !== 41898282,
    "Qualification admission requires an authenticated operator, not an Actions bot",
  );
  return { id: actor.id, login: actor.login };
}

export function verifyReleaseQualificationOperators(repository, actor, triggeringActor, runGh) {
  const identity = actorIdentity(actor);
  const triggeringIdentity = actorIdentity(triggeringActor);
  const verify = (principal) => {
    const permission = api(repository, "collaborators/" + principal.login + "/permission", runGh);
    requireValue(
      ["admin", "write", "maintain"].includes(permission.permission) &&
        permission.user?.id === principal.id &&
        permission.user?.login === principal.login,
      "Qualification operator no longer has repository qualification authority",
    );
    return principal;
  };
  const operator = verify(identity);
  // One live grant proves both roles only when their validated identities agree.
  return {
    operator,
    triggeringOperator: isDeepStrictEqual(identity, triggeringIdentity)
      ? operator
      : verify(triggeringIdentity),
  };
}

function readSource(repository, sha, path, runGh) {
  const file = api(repository, "contents/" + path + "?ref=" + sha, runGh);
  requireValue(
    file.type === "file" &&
      file.path === path &&
      file.encoding === "base64" &&
      Number.isSafeInteger(file.size) &&
      file.size > 0 &&
      file.size <= MAX_BYTES &&
      SHA.test(file.sha) &&
      typeof file.content === "string",
    "Invalid immutable qualification source",
  );
  const bytes = Buffer.from(file.content, "base64");
  requireValue(
    bytes.length === file.size &&
      createHash("sha1")
        .update("blob " + bytes.length + "\0")
        .update(bytes)
        .digest("hex") === file.sha,
    "Qualification source bytes differ from the Git blob",
  );
  return bytes;
}

function validateWorkflowInputs(source, inputs) {
  // Share the pre-install scalar declaration parser. Unknown YAML fails closed.
  const text = source.toString("utf8");
  const defaults = releaseChildDispatchInputs(text, []);
  requireValue(
    Object.keys(defaults).length <= 25 &&
      isDeepStrictEqual(
        Object.keys(inputs).toSorted(compareAscii),
        Object.keys(defaults).toSorted(compareAscii),
      ),
    "Qualification request must bind every immutable workflow input",
  );
  const selected = releaseChildDispatchInputs(
    text,
    Object.entries(inputs).flatMap(([key, value]) => ["-f", key + "=" + value]),
  );
  requireValue(
    isDeepStrictEqual(selected, inputs),
    "Qualification workflow input normalization changed",
  );
}

function producerIdentity(value) {
  exactKeys(
    value,
    [
      "repository",
      "runId",
      "runAttempt",
      "workflowPath",
      "workflowEvent",
      "workflowHeadBranch",
      "workflowFullRef",
      "workflowSha",
    ],
    "admission producer",
  );
  requireValue(
    value.repository === REPOSITORY &&
      value.workflowPath === QUALIFICATION_ADMISSION_WORKFLOW &&
      value.workflowEvent === "workflow_dispatch" &&
      SHA.test(value.workflowSha) &&
      Number.isSafeInteger(value.runId) &&
      value.runId > 0 &&
      Number.isSafeInteger(value.runAttempt) &&
      value.runAttempt > 0 &&
      ((value.workflowHeadBranch === "main" && value.workflowFullRef === "refs/heads/main") ||
        (/^release-publish\/[a-f0-9]{12}-[1-9][0-9]*$/u.test(value.workflowHeadBranch) &&
          value.workflowFullRef === "refs/tags/" + value.workflowHeadBranch)),
    "Invalid P admission producer identity",
  );
  return value;
}

function verifyProducer(producer, runGh, completed) {
  producerIdentity(producer);
  verifyReleaseToolingIdentity({
    repository: producer.repository,
    workflowRef: producer.workflowHeadBranch,
    workflowFullRef: producer.workflowFullRef,
    workflowSha: producer.workflowSha,
    runGh,
  });
  const run = api(
    producer.repository,
    "actions/runs/" + producer.runId + "/attempts/" + producer.runAttempt,
    runGh,
  );
  const [path, fullRef] = String(run.path).split("@");
  requireValue(
    run.id === producer.runId &&
      run.run_attempt === producer.runAttempt &&
      run.repository?.full_name === producer.repository &&
      run.head_repository?.full_name === producer.repository &&
      path === producer.workflowPath &&
      (!fullRef || fullRef === producer.workflowFullRef) &&
      run.event === producer.workflowEvent &&
      run.head_sha === producer.workflowSha &&
      run.head_branch === producer.workflowHeadBranch &&
      (completed
        ? run.status === "completed" && run.conclusion === "success"
        : ["in_progress", "queued", "waiting", "pending", "requested"].includes(run.status) &&
          run.conclusion === null),
    "Admission run does not match its exact P workflow attempt",
  );
  return {
    run,
    ...verifyReleaseQualificationOperators(
      producer.repository,
      run.actor,
      run.triggering_actor,
      runGh,
    ),
  };
}

// Recovery uses the same protected P and human-operator authority as admission.
// It does not grant authority to the original Q run or replace its admission.
export function verifyReleaseRecoveryProducer({
  producer,
  completed = true,
  runGh = runQualificationAdmissionGh,
}) {
  const observed = verifyProducer(producer, runGh, completed);
  const current = api(producer.repository, "actions/runs/" + producer.runId, runGh);
  requireValue(current.run_attempt === producer.runAttempt, "Recovery producer attempt changed");
  const source = readSource(
    producer.repository,
    producer.workflowSha,
    QUALIFICATION_ADMISSION_WORKFLOW,
    runGh,
  ).toString("utf8");
  requireValue(
    /^ {2}RELEASE_RECOVERY_CONTRACT: "1"$/mu.test(source),
    "Missing P recovery contract",
  );
  const inventory = api(
    producer.repository,
    "actions/runs/" + producer.runId + "/attempts/" + producer.runAttempt + "/jobs?per_page=100",
    runGh,
  );
  requireValue(
    Array.isArray(inventory.jobs) && inventory.jobs.length === inventory.total_count,
    "Incomplete recovery producer inventory",
  );
  const jobs = inventory.jobs.filter((job) => job.name === "Seal retained qualification");
  requireValue(
    jobs.length === 1 &&
      jobs[0].run_id === producer.runId &&
      jobs[0].run_attempt === producer.runAttempt &&
      jobs[0].status === (completed ? "completed" : "in_progress") &&
      (completed ? jobs[0].conclusion === "success" : jobs[0].conclusion === null),
    "Recovery sealer identity or outcome changed",
  );
  for (const name of [
    "Checkout authenticated P recovery owner",
    ...(completed
      ? ["Verify and seal original qualification", "Upload immutable recovery aggregate"]
      : []),
  ]) {
    const steps = jobs[0].steps.filter((step) => step.name === name);
    requireValue(
      steps.length === 1 && steps[0].status === "completed" && steps[0].conclusion === "success",
      "Recovery producer step failed: " + name,
    );
  }
  return observed;
}

function verifyProducerContract(producer, runGh) {
  const source = readSource(
    producer.repository,
    producer.workflowSha,
    QUALIFICATION_ADMISSION_WORKFLOW,
    runGh,
  ).toString("utf8");
  const markers = [
    ...source.matchAll(/^ {2}RELEASE_QUALIFICATION_ADMISSION_CONTRACT: *([^\r\n]+)$/gmu),
  ];
  requireValue(
    markers.length === 1 &&
      /^(?:"1"|'1'|1)$/u.test(markers[0][1]) &&
      /^ {2}admit_qualification:$/mu.test(source),
    "P does not declare the qualification admission contract",
  );
}

// Supporting evidence describes the old target only. Its exact reviewed bytes
// authorize a not-run disposition; they never qualify the new candidate.
function validateQualificationExemptionEvidence(exemption, runGh, downloadArchive = runGh) {
  const evidence = exemption.supportingEvidence;
  const expected = {
    repository: REPOSITORY,
    runId: evidence.runId,
    runAttempt: evidence.runAttempt,
    workflowSha: evidence.targetSha,
    workflowHeadBranch: evidence.workflowRef,
    workflowPath: ".github/workflows/openclaw-performance.yml",
    workflowEvent: "workflow_dispatch",
    artifactId: evidence.artifactId,
    artifactName:
      "full-release-child-evidence-" +
      evidence.targetSha +
      "-productPerformance-" +
      evidence.runId +
      "-" +
      evidence.runAttempt,
    artifactDigest: evidence.artifactDigest,
    artifactSizeBytes: evidence.artifactSizeBytes,
    runStatePolicy: "completed-success-or-failure",
  };
  const runPath = "actions/runs/" + evidence.runId;
  const run = api(REPOSITORY, runPath, runGh);
  const metadata = api(REPOSITORY, "actions/artifacts/" + evidence.artifactId, runGh);
  validateActionsArtifactBinding({ expected, artifactMetadata: metadata, workflowRun: run });
  requireValue(
    run.conclusion === "failure" && Date.parse(metadata.expires_at) > Date.now(),
    "Historical exemption evidence is not the retained failed attempt",
  );
  const archive = downloadArchive(
    apiArgs(REPOSITORY, "actions/artifacts/" + evidence.artifactId + "/zip"),
  );
  requireValue(
    archive instanceof Uint8Array &&
      archive.byteLength === evidence.artifactSizeBytes &&
      digest(archive) === evidence.artifactDigest,
    "Historical exemption archive digest mismatch",
  );
  const files = inspectActionsArtifactZipWithPolicy(archive, {
    expectedEntries: ["full-release-child-evidence.json"],
    maxArchiveBytes: MAX_ARCHIVE_BYTES,
    maxCompressedEntryBytes: () => MAX_ARCHIVE_BYTES,
    maxEntryBytes: () => MAX_BYTES,
    maxExpandedBytes: MAX_BYTES,
  });
  const receipt = json(
    files.get("full-release-child-evidence.json"),
    "historical exemption receipt",
  );
  const { sha256, ...payload } = receipt;
  requireValue(
    sha256 === evidence.receiptSha256 &&
      digest(canonical(payload)) === "sha256:" + sha256 &&
      receipt.schema === "openclaw.full-release-child-evidence/v1" &&
      receipt.repository === REPOSITORY &&
      receipt.role === "productPerformance" &&
      receipt.targetSha === evidence.targetSha &&
      receipt.workflowSha === evidence.targetSha &&
      receipt.workflowRef === evidence.workflowRef &&
      receipt.runId === String(evidence.runId) &&
      receipt.effectiveRunAttempt === evidence.runAttempt &&
      receipt.sourceParentRunId === evidence.sourceParentRunId &&
      receipt.sourceParentAttempt === evidence.sourceParentAttempt &&
      receipt.workloadConclusion === "failure" &&
      receipt.inputs.publish_reports === "false",
    "Historical exemption receipt identity or digest mismatch",
  );
  const jobs = api(
    REPOSITORY,
    runPath + "/attempts/" + evidence.runAttempt + "/jobs?per_page=100",
    runGh,
  );
  const producer = {
    ...expected,
    runStatePolicy: "completed-producer-success",
    producerJobName: "Seal full release child evidence / Seal child receipt",
  };
  for (const producerStepName of [
    "Checkout trusted child evidence tooling",
    "Seal exact child attempt evidence",
    "Upload sealed child evidence",
  ]) {
    validateActionsArtifactProducerJob({
      expected: { ...producer, producerStepName },
      workflowJobs: jobs,
    });
  }
  requireValue(
    jobs.jobs.every(
      (job) =>
        job.status === "completed" &&
        job.run_id === evidence.runId &&
        job.run_attempt === evidence.runAttempt &&
        job.head_sha === evidence.targetSha &&
        (["success", "skipped", "neutral"].includes(job.conclusion) ||
          (job.name === "Kova mock provider performance" && job.conclusion === "failure")),
    ) &&
      receipt.jobs.every(
        (recorded) =>
          jobs.jobs.filter(
            (job) =>
              job.name === recorded.name &&
              job.conclusion === recorded.conclusion &&
              job.html_url === recorded.url,
          ).length === 1,
      ),
    "Historical exemption job evidence changed or has another failure",
  );
  const parent = api(
    REPOSITORY,
    "actions/runs/" + evidence.sourceParentRunId + "/attempts/" + evidence.sourceParentAttempt,
    runGh,
  );
  requireValue(
    String(parent.id) === evidence.sourceParentRunId &&
      parent.run_attempt === evidence.sourceParentAttempt &&
      parent.head_sha === evidence.targetSha &&
      parent.head_branch === evidence.workflowRef &&
      String(parent.path).split("@", 1)[0] === QUALIFICATION_WORKFLOW &&
      parent.event === "workflow_dispatch" &&
      parent.repository?.full_name === REPOSITORY &&
      parent.head_repository?.full_name === REPOSITORY,
    "Historical exemption source parent changed",
  );
  // A rerun during acquisition must not replace the reviewed failed attempt.
  const current = api(REPOSITORY, runPath, runGh);
  validateActionsArtifactBinding({ expected, artifactMetadata: metadata, workflowRun: current });
  requireValue(current.conclusion === "failure", "Historical exemption attempt changed");
}

function browserRelayRecord(request) {
  const envelope = JSON.parse(request.inputs.trusted_workflow_json);
  const raw = envelope.laneInputs?.browser_relay_auth_plan_lock_json;
  if (!raw) {
    return undefined;
  }
  const { plan } = parseReleasePlanLockJson(raw + "\n");
  requireValue(
    envelope.validationPurpose === "publish" &&
      plan.candidate_sha === request.candidateSha &&
      plan.tooling.sha === request.qualificationSha &&
      ["beta-publish", "stable-publish"].includes(plan.purpose) &&
      plan.browser_relay_auth,
    "Browser relay admission requires the exact publish release plan",
  );
  return plan.browser_relay_auth;
}

export function produceQualificationAdmission({
  request,
  producer,
  runGh = runQualificationAdmissionGh,
  downloadArchive,
  browserRelayClients,
}) {
  validateQualificationAdmissionRequest(request);
  producerIdentity(producer);
  verifyProducerContract(producer, runGh);
  const initial = verifyProducer(producer, runGh, false);
  requireValue(
    initial.run.display_title === "Qualification Admission " + request.requestId,
    "Admission request differs from its workflow dispatch title",
  );
  // P authenticates the operator-selected immutable Q, including off-main tooling.
  // Read Q only from the canonical repository; the dispatch owner separately binds
  // its exact release-ci transport before execution. This grants no publication authority.
  const workflow = readSource(
    request.repository,
    request.qualificationSha,
    QUALIFICATION_WORKFLOW,
    runGh,
  );
  validateWorkflowInputs(workflow, request.inputs);
  const policyBytes = readSource(
    request.repository,
    request.qualificationSha,
    QUALIFICATION_COVERAGE_PATH,
    runGh,
  );
  let coverage = resolveQualificationCoverage(
    json(policyBytes, "qualification policy"),
    request.inputs,
  );
  const baselinePolicy = qualificationBaselinePolicy(
    request,
    readSource(request.repository, request.candidateSha, "package.json", runGh),
    readSource(request.repository, request.candidateSha, QUALIFICATION_BASELINE_POLICY_PATH, runGh),
  );
  const relayRecord = browserRelayRecord(request);
  let browserRelayAvailability;
  if (relayRecord) {
    requireValue(
      isDeepStrictEqual(
        relayRecord,
        validateBrowserRelayAuthRecord(
          json(
            readSource(
              request.repository,
              request.candidateSha,
              BROWSER_RELAY_AUTH_ROLLOUT_PATH,
              runGh,
            ),
            "candidate relay rollout",
          ),
        ),
      ),
      "Browser relay rollout differs from candidate-owned policy",
    );
    if (relayRecord.availabilityAdmission) {
      const prior = verifyQualificationAdmission({
        repository: REPOSITORY,
        ...relayRecord.availabilityAdmission,
        runGh,
        ...(downloadArchive ? { downloadArchive } : {}),
      });
      const previousRecord = browserRelayRecord(prior.request);
      requireValue(
        previousRecord?.phase === "grace" &&
          previousRecord.v2ExpiresAt === relayRecord.v2ExpiresAt &&
          isDeepStrictEqual(previousRecord.extension, relayRecord.extension) &&
          isDeepStrictEqual(previousRecord.mcporter, relayRecord.mcporter),
        "Prior browser relay availability does not bind these clients and deadline",
      );
      browserRelayAvailability = prior.browserRelayAvailability;
    } else {
      requireValue(
        relayRecord.phase === "grace" && browserRelayClients,
        "Browser relay public clients must be observed before admission",
      );
      browserRelayAvailability = validateBrowserRelayAvailability(relayRecord, {
        ...browserRelayClients,
        observedAt: new Date().toISOString(),
      });
    }
    requireValue(
      relayRecord.phase !== "strict" || Date.now() >= Date.parse(relayRecord.v2ExpiresAt),
      "Strict browser relay admission precedes the v2 deadline",
    );
  } else {
    requireValue(browserRelayClients === undefined, "Unexpected browser relay observation");
  }
  const waiverPolicy = readReleaseValidationWaivers((sourcePath) =>
    readSource(request.repository, request.qualificationSha, sourcePath, runGh).toString("utf8"),
  );
  const exemptions = releaseQualificationExemptions(
    baselinePolicy.candidateVersion,
    coverage.profile,
    waiverPolicy,
  );
  if (exemptions.length) {
    requireValue(
      /^ {2}FULL_RELEASE_QUALIFICATION_EXEMPTION_CONTRACT: "1"$/mu.test(workflow.toString("utf8")),
      "Q does not support admitted qualification exemptions",
    );
    requireValue(
      coverage.children.some((child) => child.key === "productPerformance"),
      "Exempt performance coverage is missing from Q",
    );
    for (const exemption of exemptions) {
      validateQualificationExemptionEvidence(exemption, runGh);
    }
    coverage = validateQualificationCoverage({
      ...coverage,
      children: coverage.children.filter((child) => child.key !== "productPerformance"),
      exemptions,
    });
  }
  const final = verifyProducer(producer, runGh, false);
  requireValue(
    isDeepStrictEqual(initial.operator, final.operator) &&
      isDeepStrictEqual(initial.triggeringOperator, final.triggeringOperator),
    "Admission operator changed while reading Q",
  );
  return {
    kind: RECEIPT_KIND,
    request,
    producer,
    operator: final.operator,
    triggeringOperator: final.triggeringOperator,
    inputsDigest: digest(canonical(request.inputs)),
    workflowSourceDigest: digest(workflow),
    policySourceDigest: digest(policyBytes),
    baselinePolicy,
    ...(browserRelayAvailability ? { browserRelayAvailability } : {}),
    coverage,
    coverageDigest: qualificationCoverageSha256(coverage),
  };
}

function validateReceipt(receipt) {
  exactKeys(
    receipt,
    [
      "kind",
      "request",
      "producer",
      "operator",
      "triggeringOperator",
      "inputsDigest",
      "workflowSourceDigest",
      "policySourceDigest",
      "baselinePolicy",
      "coverage",
      "coverageDigest",
      ...(receipt?.browserRelayAvailability === undefined ? [] : ["browserRelayAvailability"]),
    ],
    "admission receipt",
  );
  requireValue(receipt.kind === RECEIPT_KIND, "Unsupported qualification admission receipt");
  validateQualificationAdmissionRequest(receipt.request);
  producerIdentity(receipt.producer);
  validateQualificationBaselinePolicy(receipt.request, receipt.baselinePolicy);
  const relayRecord = browserRelayRecord(receipt.request);
  if (relayRecord) {
    validateBrowserRelayAvailability(relayRecord, receipt.browserRelayAvailability);
  } else {
    requireValue(
      receipt.browserRelayAvailability === undefined,
      "Unexpected browser relay availability receipt",
    );
  }
  const coverage = validateQualificationCoverage(receipt.coverage);
  requireValue(
    receipt.inputsDigest === digest(canonical(receipt.request.inputs)) &&
      DIGEST.test(receipt.workflowSourceDigest) &&
      DIGEST.test(receipt.policySourceDigest) &&
      receipt.coverageDigest === qualificationCoverageSha256(coverage) &&
      coverage.profile === receipt.request.inputs.release_profile,
    "Admission request or coverage digest mismatch",
  );
  return receipt;
}

function validateArtifact(descriptor, metadata, run, jobs) {
  validateActionsArtifactBinding({
    expected: { ...descriptor, runStatePolicy: "completed-success" },
    artifactMetadata: metadata,
    workflowRun: { ...run, path: descriptor.workflowPath },
  });
  requireValue(
    Number.isFinite(Date.parse(metadata.expires_at)) &&
      Date.parse(metadata.expires_at) > Date.now(),
    "Qualification admission expired; recover retained original evidence or obtain a new admission, never substitute another run",
  );
  const job = jobs.jobs.find((item) => item.name === QUALIFICATION_ADMISSION_JOB);
  const steps = Array.isArray(job?.steps) ? job.steps : [];
  const upload = steps.find((item) => item.name === QUALIFICATION_ADMISSION_UPLOAD);
  const successfulJobWithoutSteps = job?.conclusion === "success" && steps.length === 0;
  validateActionsArtifactProducerJob({
    expected: {
      ...descriptor,
      runStatePolicy: "same-run-producer-success",
      consumerRunAttempt: descriptor.runAttempt,
      producerJobName: QUALIFICATION_ADMISSION_JOB,
      ...(successfulJobWithoutSteps ? {} : { producerStepName: QUALIFICATION_ADMISSION_UPLOAD }),
    },
    workflowJobs: jobs,
  });
  const created = Date.parse(metadata.created_at);
  const createdByProducer = [upload, job].some(
    (interval) =>
      interval &&
      Number.isFinite(created) &&
      created >= Date.parse(interval.started_at) &&
      created <= Date.parse(interval.completed_at),
  );
  requireValue(
    job.conclusion === "success" && createdByProducer,
    "Admission artifact was not created by its exact successful upload job",
  );
}

export function resolveQualificationAdmissionDescriptor({
  repository,
  runId,
  runAttempt,
  workflowRef,
  workflowSha,
  runGh = runQualificationAdmissionGh,
}) {
  const producer = producerIdentity({
    repository,
    runId,
    runAttempt,
    workflowPath: QUALIFICATION_ADMISSION_WORKFLOW,
    workflowEvent: "workflow_dispatch",
    workflowHeadBranch: workflowRef,
    workflowFullRef: workflowRef === "main" ? "refs/heads/main" : "refs/tags/" + workflowRef,
    workflowSha,
  });
  verifyProducerContract(producer, runGh);
  const observed = verifyProducer(producer, runGh, true);
  const name = qualificationAdmissionArtifactName(runId, runAttempt);
  const inventory = api(
    repository,
    "actions/runs/" + runId + "/artifacts?name=" + name + "&per_page=100",
    runGh,
  );
  requireValue(
    inventory.total_count === 1 && inventory.artifacts?.length === 1,
    "Qualification admission artifact is missing or ambiguous",
  );
  const artifact = inventory.artifacts[0];
  const descriptor = {
    ...producer,
    artifactId: artifact.id,
    artifactName: name,
    artifactDigest: artifact.digest,
    artifactSizeBytes: artifact.size_in_bytes,
  };
  requireValue(
    Number.isSafeInteger(artifact.size_in_bytes) &&
      artifact.size_in_bytes > 0 &&
      artifact.size_in_bytes <= MAX_ARCHIVE_BYTES,
    "Oversized admission artifact",
  );
  const jobs = api(
    repository,
    "actions/runs/" + runId + "/attempts/" + runAttempt + "/jobs?per_page=100",
    runGh,
  );
  validateArtifact(descriptor, artifact, observed.run, jobs);
  return descriptor;
}

function admissionDescriptorProducer(descriptor, repository) {
  exactKeys(
    descriptor,
    [
      "repository",
      "runId",
      "runAttempt",
      "workflowPath",
      "workflowEvent",
      "workflowHeadBranch",
      "workflowFullRef",
      "workflowSha",
      "artifactId",
      "artifactName",
      "artifactDigest",
      "artifactSizeBytes",
    ],
    "admission descriptor",
  );
  const { artifactId, artifactName, artifactDigest, artifactSizeBytes, ...producer } = descriptor;
  producerIdentity(producer);
  requireValue(
    producer.repository === repository &&
      Number.isSafeInteger(artifactId) &&
      artifactId > 0 &&
      artifactName === qualificationAdmissionArtifactName(producer.runId, producer.runAttempt) &&
      DIGEST.test(artifactDigest) &&
      Number.isSafeInteger(artifactSizeBytes) &&
      artifactSizeBytes > 0 &&
      artifactSizeBytes <= MAX_ARCHIVE_BYTES,
    "Invalid qualification admission artifact identity",
  );
  return producer;
}

// Recheck only live authority after the caller has authenticated the immutable
// receipt. Raw or caller-authored receipt JSON is not an authentication path.
export function revalidateQualificationAdmissionAuthority({
  descriptor,
  admission,
  runGh = runQualificationAdmissionGh,
}) {
  const receipt = validateReceipt(admission);
  const producer = admissionDescriptorProducer(descriptor, receipt.request.repository);
  requireValue(
    isDeepStrictEqual(receipt.producer, producer),
    "Admission authority differs from the authenticated producer",
  );
  const metadata = api(producer.repository, "actions/artifacts/" + descriptor.artifactId, runGh);
  const jobs = api(
    producer.repository,
    "actions/runs/" + producer.runId + "/attempts/" + producer.runAttempt + "/jobs?per_page=100",
    runGh,
  );
  // Finish with the exact P route, original attempt, and current operator grants;
  // no immutable source or archive is reacquired between this check and the write.
  const current = verifyProducer(producer, runGh, true);
  validateArtifact(descriptor, metadata, current.run, jobs);
  requireValue(
    current.run.display_title === "Qualification Admission " + receipt.request.requestId &&
      isDeepStrictEqual(receipt.operator, current.operator) &&
      isDeepStrictEqual(receipt.triggeringOperator, current.triggeringOperator),
    "Admission authority differs from the authenticated operators",
  );
}

function readQualificationAdmission(
  {
    descriptor,
    repository,
    candidateSha,
    qualificationSha,
    workflowRef,
    inputs,
    runGh = runQualificationAdmissionGh,
    downloadArchive = runQualificationAdmissionGh,
  },
  verifySupportingEvidence,
) {
  requireValue(
    repository === REPOSITORY && SHA.test(candidateSha) && SHA.test(qualificationSha),
    "Qualification admission requires canonical C/Q identities",
  );
  const producer = admissionDescriptorProducer(descriptor, repository);
  const { artifactId, artifactDigest, artifactSizeBytes } = descriptor;
  verifyProducerContract(producer, runGh);
  const initial = verifyProducer(producer, runGh, true);
  const metadata = api(repository, "actions/artifacts/" + artifactId, runGh);
  const jobs = api(
    repository,
    "actions/runs/" + producer.runId + "/attempts/" + producer.runAttempt + "/jobs?per_page=100",
    runGh,
  );
  validateArtifact(descriptor, metadata, initial.run, jobs);
  const archive = downloadArchive(apiArgs(repository, "actions/artifacts/" + artifactId + "/zip"));
  requireValue(
    archive instanceof Uint8Array &&
      archive.byteLength === artifactSizeBytes &&
      digest(archive) === artifactDigest,
    "Admission archive bytes differ from the exact descriptor",
  );
  const files = inspectActionsArtifactZipWithPolicy(archive, {
    expectedEntries: [QUALIFICATION_ADMISSION_FILE],
    maxArchiveBytes: MAX_ARCHIVE_BYTES,
    maxCompressedEntryBytes: () => MAX_ARCHIVE_BYTES,
    maxEntryBytes: () => MAX_BYTES,
    maxExpandedBytes: MAX_BYTES,
  });
  const receipt = validateReceipt(
    json(files.get(QUALIFICATION_ADMISSION_FILE), "qualification admission"),
  );
  if (verifySupportingEvidence) {
    for (const exemption of receipt.coverage.exemptions ?? []) {
      validateQualificationExemptionEvidence(exemption, runGh, downloadArchive);
    }
  }
  const request = receipt.request;
  requireValue(
    isDeepStrictEqual(receipt.producer, producer) &&
      isDeepStrictEqual(receipt.operator, initial.operator) &&
      isDeepStrictEqual(receipt.triggeringOperator, initial.triggeringOperator) &&
      initial.run.display_title === "Qualification Admission " + request.requestId &&
      request.repository === repository &&
      request.candidateSha === candidateSha &&
      request.qualificationSha === qualificationSha &&
      request.transportRef === workflowRef &&
      (inputs === undefined || qualificationInputsMatch(request.inputs, inputs)),
    "Qualification evidence differs from the authenticated operator request",
  );
  const waiverPolicy = readReleaseValidationWaivers((sourcePath) =>
    readSource(repository, qualificationSha, sourcePath, runGh).toString("utf8"),
  );
  validateQualificationExemptions(
    receipt.coverage.exemptions ?? [],
    receipt.baselinePolicy.candidateVersion,
    receipt.coverage.profile,
    waiverPolicy,
  );
  const finalMetadata = api(repository, "actions/artifacts/" + artifactId, runGh);
  const final = verifyProducer(producer, runGh, true);
  validateArtifact(descriptor, finalMetadata, final.run, jobs);
  requireValue(
    finalMetadata.expires_at === metadata.expires_at &&
      finalMetadata.created_at === metadata.created_at &&
      isDeepStrictEqual(initial.operator, final.operator) &&
      isDeepStrictEqual(initial.triggeringOperator, final.triggeringOperator),
    "Admission authority changed during acquisition",
  );
  return receipt;
}

// Acquisition only: authenticate the P receipt and return its bounded historical
// locators, never a qualification verdict. The final verifier below still checks
// the historical bytes and rereads both operators after all evidence acquisition.
export function qualificationAdmissionSupportingEvidence(params) {
  return (readQualificationAdmission(params, false).coverage.exemptions ?? []).map(
    ({ supportingEvidence }) => supportingEvidence,
  );
}

export function verifyQualificationAdmission(params) {
  return readQualificationAdmission(params, true);
}

export function resolveQualifiedBrowserRelayAuth(params) {
  const admitted = verifyQualificationAdmission(params);
  const record = browserRelayRecord(admitted.request);
  requireValue(record, "Browser relay build requires an admitted publish record");
  return {
    minimumAuthVersion: record.phase === "grace" ? 2 : 3,
    v2ExpiresAt: record.v2ExpiresAt,
    phase: record.phase,
    rehearsal: false,
  };
}

async function main() {
  requireValue(
    process.argv.length === 2,
    "Qualification admission reads only its authenticated workflow event",
  );
  const env = process.env;
  requireValue(
    env.GITHUB_SERVER_URL === "https://github.com" &&
      env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
      env.GITHUB_REPOSITORY === REPOSITORY,
    "Admission must run in the canonical workflow",
  );
  const event = json(
    readBoundedRegularFile(env.GITHUB_EVENT_PATH, {
      label: "admission workflow event",
      maxBytes: MAX_BYTES,
    }),
    "workflow event",
  );
  requireValue(
    event.inputs?.operation === "admit-qualification" &&
      !event.inputs.publish_inputs &&
      !event.inputs.preparation_request,
    "Admission cannot prepare or publish packages",
  );
  const request = validateQualificationAdmissionRequest(
    json(event.inputs.qualification_request, "qualification request"),
  );
  const producer = producerIdentity({
    repository: env.GITHUB_REPOSITORY,
    runId: Number(env.GITHUB_RUN_ID),
    runAttempt: Number(env.GITHUB_RUN_ATTEMPT),
    workflowPath: QUALIFICATION_ADMISSION_WORKFLOW,
    workflowEvent: env.GITHUB_EVENT_NAME,
    workflowHeadBranch: env.GITHUB_REF_NAME,
    workflowFullRef: env.GITHUB_REF,
    workflowSha: env.GITHUB_WORKFLOW_SHA,
  });
  requireValue(
    env.GITHUB_WORKFLOW_REF ===
      REPOSITORY + "/" + QUALIFICATION_ADMISSION_WORKFLOW + "@" + producer.workflowFullRef,
    "Wrong admission workflow entry point",
  );
  const relayRecord = browserRelayRecord(request);
  const browserRelayClients =
    relayRecord && !relayRecord.availabilityAdmission
      ? await observeBrowserRelayAvailability(relayRecord)
      : undefined;
  const receipt = produceQualificationAdmission({ request, producer, browserRelayClients });
  const directory = join(env.RUNNER_TEMP, "qualification-admission");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, QUALIFICATION_ADMISSION_FILE), canonical(receipt) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  appendFileSync(
    env.GITHUB_OUTPUT,
    "artifact_name=" +
      qualificationAdmissionArtifactName(producer.runId, producer.runAttempt) +
      "\n",
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((/** @type {unknown} */ error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
