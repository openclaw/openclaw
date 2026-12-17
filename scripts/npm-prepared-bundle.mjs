#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";
import {
  downloadExactActionsArtifactArchive,
  inspectActionsArtifactZipWithPolicy,
  readBoundedRegularFile,
} from "./lib/actions-artifact-archive.mjs";
import { BUNDLED_DEVELOPMENT_FILE_PATTERN } from "./lib/bundled-development-files.mjs";
import {
  collectPublishableCorePackages,
  CORE_PACKAGE_POLICY,
} from "./lib/npm-core-release-packages.mjs";
import { assertNpmShrinkwrapDependencies } from "./lib/npm-shrinkwrap-dependencies.mjs";
import { isRecord } from "./lib/record-shared.mjs";
import { resolveReleaseTagPackageIdentity } from "./lib/release-version.mjs";
import { runReleaseToolingGh } from "./release-tooling-identity.mjs";

export const NPM_PACKAGE_PRODUCER_WORKFLOW = ".github/workflows/openclaw-npm-preflight.yml";
export const PREPARED_NPM_BUNDLE_SCHEMA = "openclaw.prepared-npm-bundle/v1";
export const QUALIFIED_NPM_PREFLIGHT_SCHEMA = "openclaw.qualified-npm-preflight/v1";
export const SEALED_NPM_PREFLIGHT_SCHEMA = "openclaw.sealed-npm-preflight/v1";
const BUILD_ONLY_VALIDATION = Object.freeze({
  mode: "build-only",
  skipped: Object.freeze(["source", "sdk", "dependencies", "contents"]),
});

export function isBuildOnlyNpmPreflight(manifest) {
  return (
    manifest?.version === 4 &&
    isDeepStrictEqual(manifest.validation, BUILD_ONLY_VALIDATION) &&
    !Object.hasOwn(manifest, "qualificationProofs") &&
    !Object.hasOwn(manifest, "pluginSdkApi") &&
    !Object.hasOwn(manifest, "dependencyEvidenceDir") &&
    !Object.hasOwn(manifest, "dependencyEvidenceManifest")
  );
}
export const NPM_SOURCE_CHECK_SCHEMA = "openclaw.npm-source-check/v1";
export const NPM_QUALIFICATION_PROOF_SCHEMA = "openclaw.npm-qualification-proof/v1";
const PACKAGE_MANIFEST_SCHEMA = "openclaw.npm-package-bundle/v1";
const PREPARE_JOB_NAME = "Prepare publishable npm package";
const VERIFY_JOB_NAME = "Qualify prepared npm package";
const SOURCE_JOB_NAME = "Check npm release source";
const QUALIFICATION_JOB_NAMES = {
  sdk: "Check npm Plugin SDK",
  dependencies: "Check npm dependencies",
  contents: "Check npm package contents",
};
const CALLER_WORKFLOWS = new Set([
  ".github/workflows/openclaw-npm-release.yml",
  ".github/workflows/full-release-validation.yml",
  ".github/workflows/full-release-candidate.yml",
  ".github/workflows/full-release-artifacts.yml",
]);
const CORE_PACKAGES = CORE_PACKAGE_POLICY.map((entry) => entry.name);
const MAX_TARBALL_BYTES = 192 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_SDK_EVIDENCE_BYTES = 32 * 1024 * 1024;

function requireMatch(value, pattern, label) {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new Error(`Invalid ${label}.`);
  }
  return value;
}

function sha(value, label) {
  return requireMatch(value, /^[a-f0-9]{40}$/u, label);
}

function digest(value, label) {
  return requireMatch(value, /^[a-f0-9]{64}$/u, label);
}

function decimal(value, label) {
  const result = requireMatch(value, /^[1-9][0-9]*$/u, label);
  if (!Number.isSafeInteger(Number(result))) {
    throw new Error(`Invalid ${label}.`);
  }
  return result;
}

function fileName(value) {
  return requireMatch(value, /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.tgz$/u, "npm tarball filename");
}

function hash(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function readJson(path, maxBytes = MAX_MANIFEST_BYTES) {
  return JSON.parse(readBoundedRegularFile(path, { label: path, maxBytes }));
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value)}\n`);
}

// The publisher authenticates the sealed manifest before checking the downloaded files.
export function verifyBuildOnlyNpmLocks(directory, manifest, releaseTag, releaseSha) {
  const dir = join(directory, "dependency-evidence");
  const evidence = readJson(join(dir, "dependency-evidence-manifest.json"));
  const lockDigest = hash(
    readBoundedRegularFile(join(dir, "npm-package-locks.json"), {
      label: "npm-package-locks.json",
      maxBytes: MAX_SDK_EVIDENCE_BYTES,
    }),
  );
  if (
    evidence.mode !== "locks-only" ||
    evidence.releaseTag !== releaseTag ||
    evidence.releaseSha !== releaseSha ||
    evidence.npmPackageLocksSha256 !== lockDigest ||
    manifest.npmPackageLocksSha256 !== lockDigest
  ) {
    throw new Error("Invalid build-only npm lock evidence.");
  }
}

function same(left, right, label) {
  if (!isDeepStrictEqual(left, right)) {
    throw new Error(`${label} does not match the prepared npm bundle.`);
  }
}

function producerWorkflow(producer) {
  const repository = requireMatch(
    producer.repository,
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u,
    "repository",
  );
  const prefix = `${repository}/`;
  if (typeof producer.workflowRef !== "string" || !producer.workflowRef.startsWith(prefix)) {
    throw new Error("Invalid npm bundle workflow ref.");
  }
  const [path, fullRef, extra] = producer.workflowRef.slice(prefix.length).split("@");
  if (
    !CALLER_WORKFLOWS.has(path) ||
    !/^refs\/(heads|tags)\/[^\s@]+$/u.test(fullRef ?? "") ||
    extra
  ) {
    throw new Error("npm bundle must be produced by an approved release workflow.");
  }
  return { path, fullRef, ref: fullRef.replace(/^refs\/(?:heads|tags)\//u, "") };
}

function validateProducer(producer, { repository, toolingSha, jobName }) {
  if (!isRecord(producer)) {
    throw new Error("npm bundle producer is required.");
  }
  producerWorkflow(producer);
  if (
    producer.repository !== repository ||
    producer.workflowSha !== sha(toolingSha, "trusted tooling SHA") ||
    producer.producerWorkflowPath !== NPM_PACKAGE_PRODUCER_WORKFLOW ||
    typeof producer.jobName !== "string" ||
    (producer.jobName !== jobName && !producer.jobName.endsWith(` / ${jobName}`))
  ) {
    throw new Error("npm bundle producer does not match the trusted preflight owner.");
  }
  for (const key of ["runId", "runAttempt", "jobId"]) {
    decimal(producer[key], `producer ${key}`);
  }
  return producer;
}

export function validatePreparedCorePackages(corePackages, version) {
  if (!Array.isArray(corePackages) || corePackages.length > CORE_PACKAGES.length) {
    throw new Error("Invalid prepared core package inventory.");
  }
  const names = new Set();
  const files = new Set();
  for (const entry of corePackages) {
    if (
      !isRecord(entry) ||
      !CORE_PACKAGES.includes(entry.packageName) ||
      names.has(entry.packageName)
    ) {
      throw new Error("Invalid or duplicate prepared core package.");
    }
    if (entry.packageVersion !== version || files.has(fileName(entry.tarballName))) {
      throw new Error("Prepared core package version or filename mismatch.");
    }
    digest(entry.tarballSha256, "core package tarball digest");
    names.add(entry.packageName);
    files.add(entry.tarballName);
  }
  return corePackages;
}

function validateArtifact(artifact, producer, name) {
  if (
    !isRecord(artifact) ||
    artifact.name !== name ||
    artifact.runId !== producer.runId ||
    artifact.runAttempt !== producer.runAttempt
  ) {
    throw new Error("Prepared npm bundle artifact identity mismatch.");
  }
  decimal(artifact.id, "artifact ID");
  digest(artifact.digest, "artifact digest");
}

export function validatePreparedNpmBundleDescriptor({
  descriptor,
  repository,
  sourceSha,
  toolingSha,
}) {
  if (!isRecord(descriptor) || descriptor.schema !== PREPARED_NPM_BUNDLE_SCHEMA) {
    throw new Error("Unsupported prepared npm bundle descriptor.");
  }
  const { artifact, package: pkg, producer } = descriptor;
  validateProducer(producer, { repository, toolingSha, jobName: PREPARE_JOB_NAME });
  if (
    !isRecord(pkg) ||
    pkg.name !== "openclaw" ||
    typeof pkg.version !== "string" ||
    !pkg.version
  ) {
    throw new Error("Invalid prepared npm package identity.");
  }
  if (
    pkg.sourceSha !== sha(sourceSha, "release source SHA") ||
    descriptor.source?.sha !== sourceSha
  ) {
    throw new Error("Prepared npm bundle source SHA mismatch.");
  }
  fileName(pkg.fileName);
  digest(pkg.sha256, "root tarball digest");
  digest(descriptor.manifestSha256, "package manifest digest");
  validatePreparedCorePackages(descriptor.corePackages, pkg.version);
  if (descriptor.corePackages.some((entry) => entry.tarballName === pkg.fileName)) {
    throw new Error("Prepared root and core tarball filenames overlap.");
  }
  validateArtifact(
    artifact,
    producer,
    `openclaw-npm-package-${producer.runId}-${producer.runAttempt}`,
  );
  return descriptor;
}

function githubJson(repository, suffix, runGh, query, includeHeaders = false) {
  const raw = runGh([
    "api",
    `repos/${repository}/${suffix}`,
    "--method",
    "GET",
    ...(query ? ["--jq", query] : []),
    ...(includeHeaders ? ["--include"] : []),
  ]);
  return JSON.parse(includeHeaders ? githubResponse(raw).body : raw);
}

function githubResponse(raw) {
  const boundary = /\r?\n\r?\n/u.exec(raw);
  const lines = boundary ? raw.slice(0, boundary.index).split(/\r?\n/u) : [];
  const status = Number(/^HTTP\/\d+(?:\.\d+)? ([1-5]\d{2})\b/u.exec(lines.shift() ?? "")?.[1]);
  const headers = new Map();
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon > 0) {
      headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
    }
  }
  return { status, headers, body: boundary ? raw.slice(boundary.index + boundary[0].length) : raw };
}

function readCurrentProducerJob(repository, jobId, runGh) {
  const deadline = performance.now() + 65 * 60_000;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return githubJson(repository, `actions/jobs/${jobId}`, runGh, undefined, true);
    } catch (error) {
      const { status, headers, body } = githubResponse(String(error?.stdout ?? ""));
      const retryAfter = headers.get("retry-after");
      const retryAt =
        retryAfter === undefined
          ? Number.NaN
          : /^\d+$/u.test(retryAfter)
            ? Date.now() + Number(retryAfter) * 1000
            : Date.parse(retryAfter);
      const reset = headers.get("x-ratelimit-reset");
      const resetAt =
        headers.get("x-ratelimit-remaining") === "0" && /^\d+$/u.test(reset ?? "")
          ? Number(reset) * 1000
          : Number.NaN;
      const throttled =
        status === 429 ||
        (status === 403 &&
          (Number.isFinite(retryAt) ||
            headers.get("x-ratelimit-remaining") === "0" ||
            /API rate limit (?:already )?exceeded|secondary rate limit/iu.test(
              `${body}\n${error?.stderr ?? ""}`,
            )));
      if (error?.status !== 1 || error?.signal || !throttled) {
        throw error;
      }
      const directives = [retryAt, resetAt].filter(Number.isFinite);
      const delay = directives.length
        ? Math.max(1000, ...directives.map((at) => at - Date.now()))
        : 60_000 * 2 ** attempt;
      if (attempt >= 3 || delay + 60_000 > deadline - performance.now()) {
        throw new Error(
          `Current npm producer metadata rate-limit recovery exhausted (HTTP ${status}).`,
          { cause: error },
        );
      }
      console.error(
        `Current npm producer metadata throttled (HTTP ${status}); retrying in ${Math.ceil(delay / 1000)}s.`,
      );
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
  }
}

function jobExecution(job) {
  return JSON.stringify([
    job.status,
    job.conclusion,
    job.started_at,
    job.completed_at,
    (job.steps ?? []).map((step) => [
      step.number,
      step.name,
      step.status,
      step.conclusion,
      step.started_at,
      step.completed_at,
    ]),
  ]);
}

export function sameJobExecution(left, right) {
  return (
    Boolean(left.started_at && left.completed_at) && jobExecution(left) === jobExecution(right)
  );
}

function readAttemptJobs(repository, producer, runGh) {
  const jobs = [];
  for (let page = 1; page <= 10; page += 1) {
    const response = githubJson(
      repository,
      `actions/runs/${producer.runId}/attempts/${producer.runAttempt}/jobs?per_page=100&page=${page}`,
      runGh,
      "{total_count,jobs:[.jobs[] | {id,name,run_id,run_attempt,head_sha,status,conclusion,started_at,completed_at,steps:[(.steps // [])[] | {number,name,status,conclusion,started_at,completed_at}]}]}",
    );
    if (
      !Array.isArray(response.jobs) ||
      !Number.isSafeInteger(response.total_count) ||
      response.total_count > 1000
    ) {
      throw new Error("Invalid npm producer job inventory.");
    }
    jobs.push(...response.jobs);
    if (jobs.length === response.total_count) {
      return jobs;
    }
    if (response.jobs.length !== 100 || jobs.length > response.total_count) {
      break;
    }
  }
  throw new Error("Incomplete npm producer job inventory.");
}

function validateProducerRun(run, producer, toolingSha, expectedAttempt) {
  const workflow = producerWorkflow(producer);
  const [runPath, runRef] = String(run.path).split("@");
  if (
    String(run.id) !== producer.runId ||
    String(run.run_attempt) !== String(expectedAttempt) ||
    run.head_sha !== toolingSha ||
    runPath !== workflow.path ||
    (runRef !== undefined && runRef !== workflow.fullRef) ||
    run.head_branch !== workflow.ref ||
    run.event !== "workflow_dispatch" ||
    run.repository?.full_name !== producer.repository ||
    run.head_repository?.full_name !== producer.repository
  ) {
    throw new Error("npm bundle producer run identity mismatch.");
  }
}

/**
 * @param {{
 *   producer: Record<string, string>,
 *   repository: string,
 *   toolingSha: string,
 *   qualified?: boolean,
 *   sourceCheck?: boolean,
 *   proofKind?: string,
 *   requireCompletedParent?: boolean,
 *   runGh?: typeof runReleaseToolingGh,
 * }} options
 */
export function verifyNpmBundleProducer({
  producer,
  repository,
  toolingSha,
  qualified = false,
  sourceCheck = false,
  proofKind,
  requireCompletedParent = false,
  runGh = runReleaseToolingGh,
}) {
  validateProducer(producer, {
    repository,
    toolingSha,
    jobName: proofKind
      ? qualificationJobName(proofKind)
      : sourceCheck
        ? SOURCE_JOB_NAME
        : qualified
          ? VERIFY_JOB_NAME
          : PREPARE_JOB_NAME,
  });
  const run = githubJson(
    repository,
    `actions/runs/${producer.runId}/attempts/${producer.runAttempt}`,
    runGh,
  );
  validateProducerRun(run, producer, toolingSha, producer.runAttempt);
  const matches = readAttemptJobs(repository, producer, runGh).filter(
    (job) => job.name === producer.jobName,
  );
  const job = matches[0];
  if (
    matches.length !== 1 ||
    String(job.id) !== producer.jobId ||
    String(job.run_id) !== producer.runId ||
    String(job.run_attempt) !== producer.runAttempt ||
    job.head_sha !== toolingSha ||
    job.status !== "completed" ||
    job.conclusion !== "success"
  ) {
    throw new Error("npm bundle requires its unique exact completed producer job.");
  }
  if (!requireCompletedParent) {
    return { run, job };
  }

  const current = githubJson(repository, `actions/runs/${producer.runId}`, runGh);
  const currentAttempt = Number(decimal(String(current.run_attempt), "current producer attempt"));
  validateProducerRun(current, producer, toolingSha, currentAttempt);
  if (
    currentAttempt < Number(producer.runAttempt) ||
    current.status !== "completed" ||
    current.conclusion !== "success"
  ) {
    throw new Error("npm publication requires a successful producer parent.");
  }
  for (let attempt = Number(producer.runAttempt) + 1; attempt <= currentAttempt; attempt += 1) {
    const jobs = readAttemptJobs(repository, { ...producer, runAttempt: String(attempt) }, runGh);
    if (
      jobs.length === 0 ||
      jobs.some(
        (entry) =>
          String(entry.run_id) !== producer.runId ||
          Number(entry.run_attempt) !== attempt ||
          entry.head_sha !== toolingSha,
      )
    ) {
      throw new Error("Incomplete or mismatched npm producer attempt evidence.");
    }
    if (jobs.some((entry) => entry.name === producer.jobName && !sameJobExecution(job, entry))) {
      throw new Error("npm bundle producer job was superseded by a later attempt.");
    }
  }
  const reread = githubJson(repository, `actions/runs/${producer.runId}`, runGh);
  validateProducerRun(reread, producer, toolingSha, currentAttempt);
  if (reread.status !== "completed" || reread.conclusion !== "success") {
    throw new Error("npm producer parent changed while verifying completed evidence.");
  }
  return { run: reread, job };
}

export function verifyNpmSourceCheck({ descriptor, repository, sourceSha, toolingSha, runGh }) {
  if (
    descriptor?.schema !== NPM_SOURCE_CHECK_SCHEMA ||
    descriptor.source?.sha !== sha(sourceSha, "release source SHA")
  ) {
    throw new Error("npm source-check evidence does not match the release source SHA.");
  }
  return verifyNpmBundleProducer({
    producer: descriptor.producer,
    repository,
    toolingSha,
    sourceCheck: true,
    runGh,
  });
}

function packageInventory(descriptor) {
  return [
    { tarballName: descriptor.package.fileName, tarballSha256: descriptor.package.sha256 },
    ...descriptor.corePackages,
  ];
}

export function verifyPreparedNpmBundleFiles({ descriptor, files }) {
  const manifestBytes = files.get("package-bundle.json");
  if (!manifestBytes || hash(manifestBytes) !== descriptor.manifestSha256) {
    throw new Error("Prepared npm package manifest digest mismatch.");
  }
  const manifest = JSON.parse(manifestBytes);
  if (
    manifest.schema !== PACKAGE_MANIFEST_SCHEMA ||
    manifest.packageName !== descriptor.package.name ||
    manifest.packageVersion !== descriptor.package.version ||
    manifest.releaseSha !== descriptor.source.sha ||
    manifest.tarballName !== descriptor.package.fileName ||
    manifest.tarballSha256 !== descriptor.package.sha256
  ) {
    throw new Error("Prepared npm package manifest identity mismatch.");
  }
  same(manifest.producer, descriptor.producer, "Package producer");
  same(manifest.corePackageTarballs, descriptor.corePackages, "Core package inventory");
  same(
    manifest.dependencyTarballs,
    descriptor.corePackages.filter((entry) => entry.packageName === "@openclaw/ai"),
    "Root dependency inventory",
  );
  for (const entry of packageInventory(descriptor)) {
    const bytes = files.get(entry.tarballName);
    if (!bytes || hash(bytes) !== entry.tarballSha256) {
      throw new Error(`Prepared npm tarball digest mismatch: ${entry.tarballName}.`);
    }
  }
  return manifest;
}

async function downloadNpmArtifactFiles({
  artifact,
  repository,
  toolingSha,
  token,
  runGh,
  fetchImpl,
  expectedEntries,
  maxEntryBytes,
}) {
  const metadata = githubJson(repository, `actions/artifacts/${artifact.id}`, runGh);
  const { archiveBytes } = await downloadExactActionsArtifactArchive({
    token,
    fetchImpl,
    expected: {
      repository,
      artifactId: Number(artifact.id),
      artifactName: artifact.name,
      artifactDigest: `sha256:${artifact.digest}`,
      artifactSizeBytes: metadata.size_in_bytes,
      artifactExpiresAt: metadata.expires_at,
      runId: Number(artifact.runId),
      workflowSha: toolingSha,
    },
  });
  return inspectActionsArtifactZipWithPolicy(archiveBytes, { expectedEntries, maxEntryBytes });
}

export async function downloadPreparedNpmBundle({
  descriptor,
  repository,
  sourceSha,
  toolingSha,
  outputDir,
  token,
  npmDistTag,
  releaseTag = "",
  runGh = runReleaseToolingGh,
  fetchImpl,
}) {
  validatePreparedNpmBundleDescriptor({ descriptor, repository, sourceSha, toolingSha });
  verifyNpmBundleProducer({ producer: descriptor.producer, repository, toolingSha, runGh });
  const files = await downloadNpmArtifactFiles({
    artifact: descriptor.artifact,
    repository,
    toolingSha,
    token,
    runGh,
    fetchImpl,
    expectedEntries: [
      "package-bundle.json",
      ...packageInventory(descriptor).map((entry) => entry.tarballName),
    ],
    maxEntryBytes: (name) => (name.endsWith(".tgz") ? MAX_TARBALL_BYTES : MAX_MANIFEST_BYTES),
  });
  const manifest = verifyPreparedNpmBundleFiles({ descriptor, files });
  if (npmDistTag !== undefined && manifest.npmDistTag !== npmDistTag) {
    throw new Error("Prepared npm bundle dist-tag mismatch.");
  }
  if (releaseTag && manifest.releaseTag !== releaseTag) {
    throw new Error("Prepared npm bundle release tag mismatch.");
  }
  mkdirSync(outputDir, { recursive: true });
  if (readdirSync(outputDir).length !== 0) {
    throw new Error("Prepared npm bundle destination must be empty.");
  }
  for (const [name, bytes] of files) {
    writeFileSync(join(outputDir, name), bytes, { flag: "wx" });
  }
  const coreTarballDir = join(outputDir, "core-packages");
  mkdirSync(coreTarballDir);
  for (const entry of descriptor.corePackages) {
    copyFileSync(join(outputDir, entry.tarballName), join(coreTarballDir, entry.tarballName));
  }
  return { manifest, tarballPath: join(outputDir, descriptor.package.fileName), coreTarballDir };
}

function qualificationJobName(kind) {
  if (!Object.hasOwn(QUALIFICATION_JOB_NAMES, kind)) {
    throw new Error("Invalid npm qualification proof kind.");
  }
  return QUALIFICATION_JOB_NAMES[kind];
}

function readReleaseSourceIdentity({ sourceDir, releaseRef, releaseTag: requestedReleaseTag }) {
  const sourceSha = execFileSync("git", ["-C", sourceDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const root = readJson(join(sourceDir, "package.json"));
  const sourceRefIsSha = /^[a-f0-9]{40}$/u.test(releaseRef);
  const { releaseTag, baseTag } = resolveReleaseTagPackageIdentity(
    requestedReleaseTag || (sourceRefIsSha ? `v${root.version}` : releaseRef),
    root.version,
  );
  if (
    (sourceRefIsSha && releaseRef !== sourceSha) ||
    (!sourceRefIsSha && releaseRef !== releaseTag)
  ) {
    throw new Error("npm package source does not match the release ref.");
  }
  return { sourceSha, root, releaseTag, baseTag };
}

export function describeNpmQualificationProof({
  kind,
  sourceDir,
  directory,
  releaseRef,
  releaseTag,
  npmDistTag,
  producer,
  artifact,
  preparedBundle,
}) {
  qualificationJobName(kind);
  const identity = readReleaseSourceIdentity({ sourceDir, releaseRef, releaseTag });
  const files =
    kind === "contents"
      ? []
      : readdirSync(directory)
          .toSorted()
          .map((name) => ({
            name,
            sha256: hash(
              readBoundedRegularFile(join(directory, name), {
                label: name,
                maxBytes: MAX_SDK_EVIDENCE_BYTES,
              }),
            ),
          }));
  return {
    schema: NPM_QUALIFICATION_PROOF_SCHEMA,
    kind,
    source: { sha: identity.sourceSha },
    releaseTag: identity.releaseTag,
    npmDistTag,
    producer,
    files,
    ...(kind === "contents" ? { preparedBundle } : { artifact }),
  };
}

async function verifyNpmQualificationProof({
  proof,
  kind,
  descriptor,
  manifest,
  token,
  runGh,
  fetchImpl,
}) {
  if (proof?.schema !== NPM_QUALIFICATION_PROOF_SCHEMA || proof.kind !== kind) {
    throw new Error(`Missing or invalid npm ${kind} qualification proof.`);
  }
  same(proof.source, descriptor.source, `${kind} proof source`);
  same(proof.releaseTag, manifest.releaseTag, `${kind} proof release tag`);
  same(proof.npmDistTag, manifest.npmDistTag, `${kind} proof npm dist-tag`);
  const { repository, workflowSha: toolingSha } = descriptor.producer;
  verifyNpmBundleProducer({
    producer: proof.producer,
    proofKind: kind,
    repository,
    toolingSha,
    runGh,
  });
  if (kind === "contents") {
    same(proof.preparedBundle, descriptor, "Package contents proof input");
    same(proof.files, [], "Package contents proof files");
    return new Map();
  }
  validateArtifact(
    proof.artifact,
    proof.producer,
    `openclaw-npm-${kind}-proof-${proof.producer.runId}-${proof.producer.runAttempt}`,
  );
  if (
    !Array.isArray(proof.files) ||
    proof.files.length === 0 ||
    proof.files.length > 16 ||
    proof.files.some(
      (entry) =>
        !isRecord(entry) ||
        !/^[A-Za-z0-9][A-Za-z0-9_.-]*\.(?:json|md)$/u.test(entry.name) ||
        !/^[a-f0-9]{64}$/u.test(entry.sha256),
    ) ||
    new Set(proof.files.map((entry) => entry.name)).size !== proof.files.length
  ) {
    throw new Error(`Invalid npm ${kind} proof file inventory.`);
  }
  const files = await downloadNpmArtifactFiles({
    artifact: proof.artifact,
    repository,
    toolingSha,
    token,
    runGh,
    fetchImpl,
    expectedEntries: proof.files.map((entry) => entry.name),
    maxEntryBytes: () => MAX_SDK_EVIDENCE_BYTES,
  });
  for (const entry of proof.files) {
    if (hash(files.get(entry.name)) !== entry.sha256) {
      throw new Error(`npm ${kind} proof file digest mismatch: ${entry.name}.`);
    }
  }
  return files;
}

function resolveCurrentProducer(env, jobName, runGh = runReleaseToolingGh) {
  const context = JSON.parse(env.JOB_CONTEXT ?? "{}");
  if (
    context.workflow_file_path !== NPM_PACKAGE_PRODUCER_WORKFLOW ||
    context.workflow_repository !== env.GITHUB_REPOSITORY ||
    context.workflow_sha !== env.PREFLIGHT_WORKFLOW_SHA
  ) {
    throw new Error("Current job context must identify the exact canonical npm preflight owner.");
  }
  const producer = {
    repository: env.GITHUB_REPOSITORY,
    workflowRef: env.PREFLIGHT_WORKFLOW_REF,
    workflowSha: env.PREFLIGHT_WORKFLOW_SHA,
    runId: env.GITHUB_RUN_ID,
    runAttempt: env.GITHUB_RUN_ATTEMPT,
    jobId: decimal(String(context.check_run_id ?? ""), "current job ID"),
    jobName,
    producerWorkflowPath: NPM_PACKAGE_PRODUCER_WORKFLOW,
  };
  validateProducer(producer, {
    repository: producer.repository,
    toolingSha: producer.workflowSha,
    jobName,
  });
  const job = readCurrentProducerJob(producer.repository, producer.jobId, runGh);
  if (
    String(job.id) !== producer.jobId ||
    String(job.run_id) !== producer.runId ||
    String(job.run_attempt) !== producer.runAttempt ||
    job.head_sha !== producer.workflowSha ||
    job.status !== "in_progress" ||
    (job.name !== jobName && !job.name?.endsWith(` / ${jobName}`))
  ) {
    throw new Error("Current npm producer job identity mismatch.");
  }
  return { ...producer, jobName: job.name };
}

function normalizePackModes(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if ([".git", "node_modules", ".artifacts", ".release-harness"].includes(entry.name)) {
      continue;
    }
    const path = join(directory, entry.name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      chmodSync(path, 0o755);
      normalizePackModes(path);
    } else if (stat.isFile()) {
      chmodSync(path, stat.mode & 0o111 ? 0o755 : 0o644);
    }
  }
}

function coreTarInventory(tar) {
  const { Parser } = createRequire(import.meta.url)("tar/raw");
  const parser = new Parser({ strict: true });
  parser.push(tar);
  parser.end();
  const entries = new Map();
  for (let event = parser.next(); event; event = parser.next()) {
    if (event.type !== "entry") {
      continue;
    }
    const { path, type, mode, size, linkpath, ignore } = event.entry;
    if (ignore) {
      throw new Error(`Unsupported tar entry: ${path}`);
    }
    if (entries.has(path)) {
      throw new Error(`Duplicate tar entry: ${path}`);
    }
    const sha256 = hash(tar.subarray(parser.offset, parser.offset + size));
    entries.set(path, { type, mode, size, linkpath, sha256 });
  }
  return entries;
}

// pnpm packs files in name order with its default gzip. Placing identical files next to each
// other lets gzip store the repeats almost for free. Entries move whole, so contents never change.
function compressCoreTarball(path, tarballName, gzip) {
  const packed = readBoundedRegularFile(path, { label: tarballName, maxBytes: MAX_TARBALL_BYTES });
  const limits = { maxOutputLength: 512 * 1024 * 1024 };
  const tar = gunzipSync(packed, limits);
  const original = coreTarInventory(tar);
  const inventoryPath = "package/dist/bundled-content-inventory.json";
  const listed = new Set(
    original.has(inventoryPath)
      ? JSON.parse(
          execFileSync("tar", ["-xOf", path, inventoryPath], {
            encoding: "utf8",
            maxBuffer: MAX_MANIFEST_BYTES,
          }),
        ).map((file) => `package/${file.path}`)
      : [],
  );
  // Older release branches still list these files, and their package checks require them.
  const expected = new Map(
    [...original].filter(
      ([name]) =>
        !name.startsWith("package/node_modules/") ||
        !BUNDLED_DEVELOPMENT_FILE_PATTERN.test(name) ||
        listed.has(name),
    ),
  );
  const names = original.keys();
  const groups = new Map();
  let start = 0;
  let offset = 0;
  while (offset + 512 <= tar.length && tar[offset] !== 0) {
    const size = Number.parseInt(tar.toString("latin1", offset + 124, offset + 136), 8);
    const type = String.fromCharCode(tar[offset + 156]);
    const body = offset + 512;
    offset = body + Math.ceil(size / 512) * 512;
    if (!(offset <= tar.length)) {
      throw new Error(`Unreadable tar entry in ${tarballName}`);
    }
    if ("xLK".includes(type)) {
      // Extended headers describe the entry after them and must stay in front of it.
      continue;
    }
    if (!expected.has(names.next().value)) {
      start = offset;
      continue;
    }
    const key = type === "0" ? hash(tar.subarray(body, body + size)) : `entry ${offset}`;
    const group = groups.get(key) ?? [];
    group.push(tar.subarray(start, offset));
    groups.set(key, group);
    start = offset;
  }
  const ordered = Buffer.concat([...[...groups.values()].flat(), tar.subarray(start)]);
  const optimized = gzip(ordered);
  if (optimized.length >= packed.length) {
    return;
  }
  if (!isDeepStrictEqual(expected, coreTarInventory(gunzipSync(optimized, limits)))) {
    throw new Error(`Recompression changed core tarball entries in ${tarballName}`);
  }
  const { replaceFileAtomicSync } = createRequire(import.meta.url)("@openclaw/fs-safe/atomic");
  replaceFileAtomicSync({
    filePath: path,
    content: optimized,
    mode: lstatSync(path).mode & 0o777,
    dirMode: "preserve",
  });
}

function runPackagePack(directory, destination, releaseRef, prepareRoot) {
  const options = {
    cwd: directory,
    env: {
      ...process.env,
      OPENCLAW_PREPACK_PREPARED: "1",
      ...(/^[a-f0-9]{40}$/u.test(releaseRef)
        ? { OPENCLAW_PREPACK_ALLOW_UNRELEASED_CHANGELOG: "1" }
        : {}),
    },
    stdio: "inherit",
    timeout: 30 * 60 * 1000,
  };
  if (prepareRoot) {
    execFileSync("pnpm", ["run", "prepack"], options);
  }
  try {
    prepareRoot?.();
    execFileSync(
      "pnpm",
      [
        "pack",
        ...(prepareRoot ? ["--config.ignore-scripts=true"] : []),
        "--config.node-linker=hoisted",
        "--pack-destination",
        destination,
      ],
      options,
    );
  } finally {
    if (prepareRoot) {
      execFileSync("pnpm", ["run", "--if-present", "postpack"], options);
    }
  }
}

export function prepareNpmPackageBundle({
  sourceDir,
  outputDir,
  releaseRef,
  releaseTag: requestedReleaseTag = "",
  npmDistTag,
  producer,
  sanitizeRootDeclarations = (distRoot) => {
    const toolingScriptsDir = dirname(fileURLToPath(import.meta.url));
    execFileSync(
      process.execPath,
      [
        "--import",
        join(toolingScriptsDir, "tsx.mjs"),
        join(toolingScriptsDir, "lib/sanitize-bundler-helper-dts-exports.mts"),
        distRoot,
      ],
      { cwd: sourceDir, stdio: "inherit" },
    );
  },
  refreshRootDistInventory = (directory) => {
    execFileSync(
      process.execPath,
      [
        "--import",
        join(sourceDir, "scripts/tsx.mjs"),
        join(sourceDir, "scripts/write-package-dist-inventory.ts"),
      ],
      { cwd: directory, stdio: "inherit" },
    );
  },
  prepareRootShrinkwrap = ({ aiTarballPath }) => {
    execFileSync(
      process.execPath,
      [
        "--import",
        join(sourceDir, "scripts/tsx.mjs"),
        join(sourceDir, "scripts/prepare-openclaw-npm-shrinkwrap.ts"),
        aiTarballPath,
      ],
      { cwd: sourceDir, stdio: "inherit" },
    );
  },
  gzipCore = (tar) => createRequire(import.meta.url)("libdeflate").gzip(tar, 12),
  runPack = (directory, destination) => runPackagePack(directory, destination, releaseRef),
  runRootPack = (directory, destination) =>
    runPackagePack(directory, destination, releaseRef, () => {
      sanitizeRootDeclarations(join(directory, "dist"));
      refreshRootDistInventory(directory);
    }),
}) {
  const { sourceSha, root, releaseTag, baseTag } = readReleaseSourceIdentity({
    sourceDir,
    releaseRef,
    releaseTag: requestedReleaseTag,
  });
  if (
    baseTag &&
    execFileSync("git", ["-C", sourceDir, "rev-parse", "--verify", `${baseTag}^{commit}`], {
      encoding: "utf8",
    }).trim() !== sourceSha
  ) {
    throw new Error("npm correction package source does not match its base release tag.");
  }
  mkdirSync(outputDir, { recursive: true });
  if (readdirSync(outputDir).length !== 0) {
    throw new Error("npm package output directory must be empty.");
  }
  normalizePackModes(sourceDir);
  const pack = (directory, packageName, packer = runPack) => {
    const before = new Set(readdirSync(outputDir));
    packer(directory, outputDir);
    const added = readdirSync(outputDir).filter((name) => !before.has(name));
    if (added.length !== 1) {
      throw new Error(`Expected one new tarball for ${packageName}.`);
    }
    const tarballName = fileName(added[0]);
    const path = join(outputDir, tarballName);
    if (packageName === "openclaw") {
      compressCoreTarball(path, tarballName, gzipCore);
    }
    const manifest = JSON.parse(
      execFileSync("tar", ["-xOf", path, "package/package.json"], {
        encoding: "utf8",
        maxBuffer: MAX_MANIFEST_BYTES,
      }),
    );
    if (manifest.name !== packageName || manifest.version !== root.version) {
      throw new Error(`Packed identity mismatch for ${packageName}.`);
    }
    if (packageName === "openclaw") {
      const entries = execFileSync("tar", ["-tzf", path], {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      }).split("\n");
      if (entries.includes("package/npm-shrinkwrap.json")) {
        const shrinkwrap = JSON.parse(
          execFileSync("tar", ["-xOf", path, "package/npm-shrinkwrap.json"], {
            encoding: "utf8",
            maxBuffer: MAX_MANIFEST_BYTES,
          }),
        );
        assertNpmShrinkwrapDependencies(manifest, shrinkwrap);
      }
    }
    return {
      packageName,
      packageVersion: root.version,
      tarballName,
      tarballSha256: hash(
        readBoundedRegularFile(path, { label: tarballName, maxBytes: MAX_TARBALL_BYTES }),
      ),
    };
  };
  const corePackageTarballs = collectPublishableCorePackages(sourceDir, root).map((policy) =>
    pack(join(sourceDir, policy.path), policy.name),
  );
  const aiPackage = corePackageTarballs.find(({ packageName }) => packageName === "@openclaw/ai");
  const hasRootShrinkwrap = existsSync(join(sourceDir, "npm-shrinkwrap.json"));
  if (aiPackage && hasRootShrinkwrap) {
    prepareRootShrinkwrap({
      aiTarballPath: join(outputDir, aiPackage.tarballName),
    });
  }
  const packed = pack(sourceDir, "openclaw", runRootPack);
  const manifest = {
    schema: PACKAGE_MANIFEST_SCHEMA,
    producer,
    releaseTag,
    releaseSha: sourceSha,
    npmDistTag,
    ...packed,
    corePackageTarballs,
    dependencyTarballs: corePackageTarballs.filter((entry) => entry.packageName === "@openclaw/ai"),
  };
  writeJson(join(outputDir, "package-bundle.json"), manifest);
  return manifest;
}

export function describeNpmBundle({ directory, artifact, qualified = false }) {
  const manifestPath = join(
    directory,
    qualified ? "preflight-manifest.json" : "package-bundle.json",
  );
  const manifest = readJson(
    manifestPath,
    qualified ? MAX_SDK_EVIDENCE_BYTES + MAX_MANIFEST_BYTES : MAX_MANIFEST_BYTES,
  );
  const shared = {
    source: { sha: manifest.releaseSha },
    artifact,
    producer: manifest.producer,
    manifestSha256: hash(readFileSync(manifestPath)),
  };
  if (qualified) {
    return {
      schema: isBuildOnlyNpmPreflight(manifest)
        ? SEALED_NPM_PREFLIGHT_SCHEMA
        : QUALIFIED_NPM_PREFLIGHT_SCHEMA,
      ...shared,
      preparedBundle: manifest.preparedBundle,
    };
  }
  return {
    schema: PREPARED_NPM_BUNDLE_SCHEMA,
    ...shared,
    package: {
      name: manifest.packageName,
      fileName: manifest.tarballName,
      sha256: manifest.tarballSha256,
      version: manifest.packageVersion,
      sourceSha: manifest.releaseSha,
    },
    corePackages: manifest.corePackageTarballs,
  };
}

/**
 * @param {{
 *   descriptor: ReturnType<typeof describeNpmBundle>,
 *   producer: Parameters<typeof verifyNpmBundleProducer>[0]["producer"],
 *   inputDir: string,
 *   outputDir: string,
 *   sourceCheck?: unknown,
 *   sdkProof?: unknown,
 *   dependencyProof?: unknown,
 *   contentsProof?: unknown,
 *   validationMode?: "full" | "build-only",
 *   token?: string,
 *   runGh?: typeof runReleaseToolingGh,
 *   fetchImpl?: typeof fetch,
 * }} options
 */
export async function qualifyNpmPackageBundle({
  descriptor,
  inputDir,
  outputDir,
  producer,
  sourceCheck,
  sdkProof,
  dependencyProof,
  contentsProof,
  validationMode = "full",
  token,
  runGh = runReleaseToolingGh,
  fetchImpl,
}) {
  if (!["full", "build-only"].includes(validationMode)) {
    throw new Error("Unsupported npm bundle validation mode.");
  }
  const buildOnly = validationMode === "build-only";
  if (buildOnly && [sourceCheck, sdkProof, contentsProof].some((value) => value !== undefined)) {
    throw new Error("Build-only npm bundles must not claim validation proofs.");
  }
  validateProducer(producer, {
    repository: descriptor.producer.repository,
    toolingSha: descriptor.producer.workflowSha,
    jobName: VERIFY_JOB_NAME,
  });
  validatePreparedNpmBundleDescriptor({
    descriptor,
    repository: producer.repository,
    sourceSha: descriptor.source.sha,
    toolingSha: producer.workflowSha,
  });
  const files = new Map(
    ["package-bundle.json", ...packageInventory(descriptor).map((entry) => entry.tarballName)].map(
      (name) => [
        name,
        readBoundedRegularFile(join(inputDir, name), {
          label: name,
          maxBytes: name.endsWith(".tgz") ? MAX_TARBALL_BYTES : MAX_MANIFEST_BYTES,
        }),
      ],
    ),
  );
  const prepared = verifyPreparedNpmBundleFiles({ descriptor, files });
  const { repository, workflowSha: toolingSha } = descriptor.producer;
  if (!buildOnly) {
    verifyNpmSourceCheck({
      descriptor: sourceCheck,
      repository,
      sourceSha: descriptor.source.sha,
      toolingSha,
      runGh,
    });
  }
  // Build-only skips dependency qualification, not the sealed lock inputs.
  const verifyProof = (kind, proof) =>
    verifyNpmQualificationProof({
      proof,
      kind,
      descriptor,
      manifest: prepared,
      token,
      runGh,
      fetchImpl,
    });
  const [sdkFiles, dependencyFiles] = await Promise.all([
    buildOnly ? undefined : verifyProof("sdk", sdkProof),
    verifyProof("dependencies", dependencyProof),
    buildOnly ? undefined : verifyProof("contents", contentsProof),
  ]);
  const lockBytes = buildOnly ? dependencyFiles.get("npm-package-locks.json") : undefined;
  if (buildOnly) {
    const report = lockBytes && JSON.parse(lockBytes.toString("utf8"));
    if (
      report?.schemaVersion !== 1 ||
      report.lockfileVersion !== 3 ||
      typeof report.generatedAt !== "string" ||
      !Number.isFinite(Date.parse(report.generatedAt)) ||
      report.sourceSha !== prepared.releaseSha ||
      report.packageVersion !== prepared.packageVersion ||
      !Array.isArray(report.packages) ||
      report.packages.length === 0
    ) {
      throw new Error("Missing or mismatched npm lock report for build-only release.");
    }
  }
  const pluginSdkApi = buildOnly
    ? undefined
    : JSON.parse(sdkFiles.get("plugin-sdk-api-release-evidence.json"));
  if (!buildOnly && !dependencyFiles.has("dependency-evidence-manifest.json")) {
    throw new Error("Dependency qualification proof is missing its manifest.");
  }
  mkdirSync(outputDir, { recursive: true });
  if (readdirSync(outputDir).length !== 0) {
    throw new Error("Qualified npm bundle output directory must be empty.");
  }
  for (const entry of packageInventory(descriptor)) {
    writeFileSync(join(outputDir, entry.tarballName), files.get(entry.tarballName));
  }
  if (!buildOnly) {
    for (const [kind, evidenceFiles] of [
      ["sdk", sdkFiles],
      ["dependencies", dependencyFiles],
    ]) {
      const evidenceDir = join(inputDir, "qualification", kind);
      mkdirSync(evidenceDir, { recursive: true });
      for (const [name, bytes] of evidenceFiles) {
        writeFileSync(join(evidenceDir, name), bytes, { flag: "wx" });
      }
    }
  }
  if (lockBytes) {
    const dir = join(outputDir, "dependency-evidence");
    mkdirSync(dir);
    writeFileSync(join(dir, "npm-package-locks.json"), lockBytes);
    writeJson(join(dir, "dependency-evidence-manifest.json"), {
      mode: "locks-only",
      releaseTag: prepared.releaseTag,
      releaseSha: prepared.releaseSha,
      npmPackageLocksSha256: hash(lockBytes),
    });
  } else if (!buildOnly) {
    cpSync(
      join(inputDir, "qualification", "dependencies"),
      join(outputDir, "dependency-evidence"),
      {
        recursive: true,
      },
    );
  }
  const { schema: _schema, producer: _producer, ...identity } = prepared;
  const manifest = {
    version: buildOnly ? 4 : 3,
    producer,
    preparedBundle: descriptor,
    ...identity,
    ...(buildOnly
      ? {
          validation: BUILD_ONLY_VALIDATION,
          ...(lockBytes && { npmPackageLocksSha256: hash(lockBytes) }),
        }
      : {
          qualificationProofs: {
            sourceCheck,
            sdk: sdkProof,
            dependencies: dependencyProof,
            contents: contentsProof,
          },
          pluginSdkApi,
          dependencyEvidenceDir: "dependency-evidence",
          dependencyEvidenceManifest: "dependency-evidence/dependency-evidence-manifest.json",
        }),
  };
  writeJson(join(outputDir, "preflight-manifest.json"), manifest);
  writeFileSync(join(outputDir, "release-tag.txt"), `${manifest.releaseTag}\n`);
  writeFileSync(join(outputDir, "release-sha.txt"), `${manifest.releaseSha}\n`);
  writeFileSync(join(outputDir, "release-npm-dist-tag.txt"), `${manifest.npmDistTag}\n`);
  if (manifest.corePackageTarballs.length) {
    writeFileSync(
      join(outputDir, "core-packages-SHA256SUMS"),
      manifest.corePackageTarballs
        .map((entry) => `${entry.tarballSha256}  ${entry.tarballName}\n`)
        .join(""),
    );
  }
  return manifest;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: Object.fromEntries(
      [
        "descriptor",
        "repository",
        "source-sha",
        "tooling-sha",
        "output-dir",
        "input-dir",
        "source-dir",
        "release-ref",
        "release-tag",
        "npm-dist-tag",
        "proof-kind",
        "source-check",
        "sdk-proof",
        "dependency-proof",
        "contents-proof",
        "artifact-id",
        "artifact-name",
        "artifact-digest",
      ].map((name) => [name, { type: "string" }]),
    ),
  });
  const command = positionals[0];
  let result;
  if (command === "download") {
    result = await downloadPreparedNpmBundle({
      descriptor: readJson(values.descriptor),
      repository: values.repository,
      sourceSha: values["source-sha"],
      toolingSha: values["tooling-sha"],
      outputDir: resolve(values["output-dir"]),
      token: process.env.GH_TOKEN,
      npmDistTag: values["npm-dist-tag"],
      releaseTag: values["release-tag"],
    });
  } else if (command === "verify-source") {
    result = verifyNpmSourceCheck({
      descriptor: readJson(values.descriptor),
      repository: values.repository,
      sourceSha: values["source-sha"],
      toolingSha: values["tooling-sha"],
    });
  } else if (command === "source-evidence") {
    result = {
      schema: NPM_SOURCE_CHECK_SCHEMA,
      source: { sha: sha(values["source-sha"], "release source SHA") },
      producer: resolveCurrentProducer(process.env, SOURCE_JOB_NAME),
    };
  } else if (command === "prepare") {
    process.umask(0o022);
    result = prepareNpmPackageBundle({
      sourceDir: resolve(values["source-dir"]),
      outputDir: resolve(values["output-dir"]),
      releaseRef: values["release-ref"],
      releaseTag: values["release-tag"],
      npmDistTag: values["npm-dist-tag"],
      producer: resolveCurrentProducer(process.env, PREPARE_JOB_NAME),
    });
  } else if (command === "proof") {
    result = describeNpmQualificationProof({
      kind: values["proof-kind"],
      sourceDir: resolve(values["source-dir"]),
      directory: values["input-dir"],
      releaseRef: values["release-ref"],
      releaseTag: values["release-tag"],
      npmDistTag: values["npm-dist-tag"],
      producer: resolveCurrentProducer(process.env, qualificationJobName(values["proof-kind"])),
      artifact: {
        id: values["artifact-id"],
        name: values["artifact-name"],
        digest: values["artifact-digest"],
        runId: process.env.GITHUB_RUN_ID,
        runAttempt: process.env.GITHUB_RUN_ATTEMPT,
      },
      preparedBundle: values.descriptor ? readJson(values.descriptor) : undefined,
    });
  } else if (command === "qualify" || command === "seal") {
    result = await qualifyNpmPackageBundle({
      descriptor: readJson(values.descriptor),
      inputDir: resolve(values["input-dir"]),
      outputDir: resolve(values["output-dir"]),
      producer: resolveCurrentProducer(process.env, VERIFY_JOB_NAME),
      validationMode: command === "seal" ? "build-only" : "full",
      sourceCheck: command === "seal" ? undefined : readJson(values["source-check"]),
      sdkProof: command === "seal" ? undefined : readJson(values["sdk-proof"]),
      dependencyProof: readJson(values["dependency-proof"]),
      contentsProof: command === "seal" ? undefined : readJson(values["contents-proof"]),
      token: process.env.GH_TOKEN,
    });
  } else if (command === "describe" || command === "describe-qualified") {
    result = describeNpmBundle({
      directory: values["input-dir"],
      qualified: command === "describe-qualified",
      artifact: {
        id: values["artifact-id"],
        name: values["artifact-name"],
        digest: values["artifact-digest"],
        runId: process.env.GITHUB_RUN_ID,
        runAttempt: process.env.GITHUB_RUN_ATTEMPT,
      },
    });
  } else {
    throw new Error(
      "Usage: npm-prepared-bundle.mjs <prepare|download|proof|qualify|seal|describe|describe-qualified> [options]",
    );
  }
  if (process.env.GITHUB_OUTPUT) {
    if (command === "download") {
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `tarball_path=${result.tarballPath}\ncore_tarball_dir=${result.coreTarballDir}\n`,
      );
    } else if (command === "proof") {
      appendFileSync(process.env.GITHUB_OUTPUT, `proof_json=${JSON.stringify(result)}\n`);
    } else if (command.startsWith("describe") || command === "source-evidence") {
      appendFileSync(process.env.GITHUB_OUTPUT, `bundle_json=${JSON.stringify(result)}\n`);
    } else {
      appendFileSync(process.env.GITHUB_OUTPUT, `release_tag=${result.releaseTag}\n`);
    }
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch(
    /** @param {unknown} error */ (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
