import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  validateFullReleaseCandidateBinding,
  validateFullReleaseCandidateRequest,
  validateRecordedFullReleaseCandidateRequest,
} from "./full-release-candidate-contract.mjs";
import {
  FULL_RELEASE_PUBLICATION_ADMISSION_CONTRACT,
  FULL_RELEASE_SOURCE_ADMISSION_CONTRACT,
  validatePublicationAdmissionBinding,
  validatePublicationSourceBinding,
} from "./full-release-publication-contract.mjs";
import { compareAscii, sortJsonValueKeys } from "./lib/canonical-json.mjs";
import { hasRequiredCrossOsSuites } from "./lib/cross-os-release-checks/suite-filter.mjs";
import { candidateArtifactJsonFromBinding } from "./lib/full-release-candidate-reuse.mjs";
import {
  releaseChildDispatchInputs,
  releaseChildReuseSha256,
} from "./lib/full-release-child-request.mjs";
import {
  FULL_RELEASE_CHILD_EVIDENCE_JOB,
  MAX_RELEASE_ARTIFACT_BYTES,
  serializeReleaseArtifact,
} from "./lib/full-release-evidence.mjs";
import {
  buildReleaseValidationManifest,
  releaseManifestChildEvidence,
} from "./lib/full-release-manifest.mjs";
import { npmPreparationJobName } from "./lib/full-release-publication-inputs.mjs";
import {
  BETA_FINAL_EVIDENCE_REUSE_POLICY,
  classifyBetaPromotionComparison,
  isBetaPromotionPath,
} from "./lib/release-beta-promotion.mjs";
import { changelogEntryPath, isReleaseChangelogPath } from "./lib/release-changelog.mjs";
import { resolveReleaseContextIdentity } from "./lib/release-context.mjs";
import { retainedPublicationArtifactSource } from "./lib/release-evidence-identity.mjs";
import { validateQualificationBaselines } from "./lib/release-upgrade-baseline.mjs";
import {
  evaluateReleaseChildPolicy,
  firstIncompleteReleaseStep,
  isFailedReleaseJob as isFailedJob,
  releaseChildAdvisories,
} from "./lib/release-validation-waivers.mjs";
import { classifyReleaseTrain, parseReleaseVersion } from "./lib/release-version.mjs";
import { sameJobExecution } from "./npm-prepared-bundle.mjs";
import { parseGithubResponse } from "./pr-lib/gh-api-preflight.mjs";
import { validateQualificationCoverage } from "./release-qualification-coverage.mjs";

export {
  MAX_RELEASE_ARTIFACT_BYTES,
  serializeReleaseArtifact,
  buildReleaseValidationManifest,
  releaseChildAdvisories,
};

function validateReleaseAdvisoryJobs(value, expected = []) {
  const recorded = value === undefined ? [] : value;
  if (!isDeepStrictEqual(recorded, expected)) {
    throw new Error("Release advisory jobs differ from the release policy evidence");
  }
  return expected;
}

export function validateReleaseManifestAdvisoryJobs(
  manifest,
  { deferWaiverPolicy = false, waiverPolicy } = {},
) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("Release advisory manifest is invalid");
  }
  if (
    manifest.childEvidence !== undefined &&
    (!manifest.childEvidence ||
      typeof manifest.childEvidence !== "object" ||
      Array.isArray(manifest.childEvidence))
  ) {
    throw new Error("Release advisory child evidence is invalid");
  }
  const normalCi = manifest.childEvidence?.normalCi;
  if (normalCi !== undefined) {
    if (!normalCi || !Array.isArray(normalCi.jobs)) {
      throw new Error("Release advisory child evidence is invalid");
    }
    if (
      !deferWaiverPolicy &&
      evaluateReleaseChildPolicy({
        child: { ...normalCi, key: "normalCi", runAttempt: normalCi.effectiveRunAttempt },
        targetVersion: manifest.validationInputs?.targetVersion,
        targetSha: manifest.targetSha,
        waiverPolicy,
      }).blockingJobs.length > 0
    ) {
      throw new Error("Release manifest contains failed selected job evidence");
    }
  }
  return validateReleaseAdvisoryJobs(
    manifest.advisoryJobs,
    Object.entries(manifest.childEvidence ?? {}).flatMap(([key, child]) =>
      releaseChildAdvisories({ ...child, key }),
    ),
  );
}

const MAX_REPORTED_ISSUES = 25;
const MAX_SUMMARY_ISSUES = 5;
const MAX_LABEL_LENGTH = 200;
const MAX_MESSAGE_LENGTH = 500;
const MAX_URL_LENGTH = 1024;
const EXACT_TARGET_EVIDENCE_REUSE_POLICY = "exact-target-full-validation-v1";
const CHANGELOG_ONLY_EVIDENCE_REUSE_POLICY = "changelog-only-release-v1";
export const SPLIT_CHANGELOG_EVIDENCE_REUSE_POLICY = "split-changelog-release-v1";
// GitHub can leave runnerless same-name copies after any rerun request; they never settle.
export const GHOST_JOBS_ADVICE =
  "conflicting job identities; inspect the exact executions before another targeted retry";

export function assertReleasePublicationKnownBudget(plan, context, reusedManifest) {
  serializeReleaseArtifact(plan);
  // Only these future fields have finite bounds in the existing plan normalizers.
  // Complete future jobs/attempts and candidate receipts are not covered here.
  const issue = normalizeIssue(
    Object.fromEntries(
      ["child", "conclusion", "job", "kind", "message", "runId", "url"].map((key) => [
        key,
        "\0".repeat(
          key === "url"
            ? MAX_URL_LENGTH
            : key === "message"
              ? MAX_MESSAGE_LENGTH
              : MAX_LABEL_LENGTH,
        ),
      ]),
    ),
    "orchestration_error",
  );
  const reserved = {
    ...plan,
    children: plan.children.map((child) =>
      child.selected
        ? {
            ...child,
            result: "\0".repeat(MAX_LABEL_LENGTH),
            runId: "9".repeat(MAX_LABEL_LENGTH),
            runAttempt: Number.MAX_SAFE_INTEGER,
            sourceParentAttempt: Number.MAX_SAFE_INTEGER,
            url: "\0".repeat(MAX_URL_LENGTH),
          }
        : child,
    ),
    gates: plan.gates.map((gate) => ({ ...gate, result: "\0".repeat(MAX_LABEL_LENGTH) })),
    blockers: Array.from({ length: MAX_REPORTED_ISSUES }, () => issue),
    errors: Array.from({ length: MAX_REPORTED_ISSUES }, () => issue),
  };
  serializeReleaseArtifact(reserved);
  buildReleaseValidationManifest({ plan: reserved, context, reusedManifest });
}

// A split-layout receipt is bound to one selected release, never the directory.
// Historical root-file receipts retain their original exact-path contract.
export function isSplitChangelogEvidenceDelta(paths, version) {
  if (typeof version !== "string" || !version || version === "Unreleased") {
    return false;
  }
  try {
    const targetVersion = version.replace(/^v/u, "");
    const parsedVersion = parseReleaseVersion(targetVersion);
    // Historical beta receipts selected the base section; new beta receipts
    // may select their exact delta. A receipt still binds only one section.
    const versions = [targetVersion];
    if (parsedVersion?.channel === "beta") {
      versions.push(parsedVersion.baseVersion);
    }
    return versions.some(
      (sectionVersion) =>
        Array.isArray(paths) &&
        paths.length > 0 &&
        new Set(paths).size === paths.length &&
        paths.includes(changelogEntryPath(sectionVersion)) &&
        paths.every((name) => isReleaseChangelogPath(name, { version: sectionVersion })),
    );
  } catch {
    return false;
  }
}

export function classifyReleaseEvidenceComparison(
  comparison,
  {
    baseSha,
    targetSha,
    version,
    readSourceFile,
    readSourceFiles,
    rootManifest,
    targetCoveragePolicy,
  },
) {
  if (comparison?.files?.some((file) => file.filename === "package.json")) {
    return classifyBetaPromotionComparison(comparison, {
      baseSha,
      targetSha,
      version,
      readSourceFile,
      readSourceFiles,
      rootManifest,
      targetCoveragePolicy,
    });
  }
  if (comparison?.status !== "ahead" || comparison?.merge_base_commit?.sha !== baseSha) {
    throw new Error("changelog-only release evidence reuse failed commit comparison");
  }
  return classifyReleaseNotesDelta(
    Array.isArray(comparison.files) ? comparison.files : [],
    version,
  );
}

export function classifyReleaseNotesDelta(files, version) {
  const changedPaths = files.map((file) => file.filename);
  const legacy = changedPaths.length === 1 && changedPaths[0] === "CHANGELOG.md";
  const split = isSplitChangelogEvidenceDelta(changedPaths, version);
  if (
    (!legacy && !split) ||
    new Set(changedPaths).size !== changedPaths.length ||
    files.some(
      (file) =>
        file.previous_filename ||
        !(
          split && file.filename !== "CHANGELOG.md" ? ["added", "modified"] : ["modified"]
        ).includes(file.status),
    )
  ) {
    throw new Error("changelog-only release evidence reuse failed commit comparison");
  }
  return {
    changedPaths,
    policy: split ? SPLIT_CHANGELOG_EVIDENCE_REUSE_POLICY : CHANGELOG_ONLY_EVIDENCE_REUSE_POLICY,
  };
}
const HARD_GH_TRANSPORT_PATTERN =
  /HTTP (?:400|401|403|404|410|422)\b|Bad credentials|authentication required|not authenticated|gh auth login|unknown (?:command|flag)|Usage: gh\b|ENOENT|EACCES/iu;
const RATE_LIMITED_403_PATTERN =
  /HTTP 403\b[\s\S]*(?:rate limit|abuse detection)|(?:rate limit|abuse detection)[\s\S]*HTTP 403\b/iu;
const TRANSIENT_GH_TRANSPORT_PATTERN =
  /HTTP 429\b|HTTP 5[0-9][0-9]\b|Server Error|secondary rate limit|API rate limit|abuse detection|error connecting to|context deadline exceeded|connection reset by peer|connection refused|TLS handshake timeout|i\/o timeout|timed out|\btimeout\b|network is unreachable|unexpected EOF|stream error: stream ID \d+; CANCEL; received from peer|ETIMEDOUT|ECONNRESET|EAI_AGAIN/iu;
const RELEASE_GH_ARTIFACT_MISSING_LINE_PATTERN =
  /^(?:no valid artifacts found(?: to download)?|no artifact matches any of the names(?: or patterns)? provided|could not find any artifacts|artifact .+ not found)$/iu;
const RELEASE_GH_ARTIFACT_CONTENT_ERROR_PATTERN =
  /unexpected end of JSON|\b(?:artifact|archive|JSON)\b.{0,80}\b(?:malformed|invalid|oversized|too large|exceeds? (?:the )?size limit)\b|\b(?:malformed|invalid|oversized)\b.{0,80}\b(?:artifact|archive|JSON)\b/iu;

const RELEASE_DECISION_STATES = Object.freeze([
  "qualifying",
  "blocked_diagnostics_running",
  "passed",
  "blocked_complete",
  "orchestration_error",
  "cancelled_with_children",
]);

const RELEASE_DECISION_STATE_SET = new Set(RELEASE_DECISION_STATES);
const LEGACY_CHILD_SPECS = Object.freeze([
  {
    dispatchName: "Dispatch plugin prerelease",
    displayName: "Plugin Prerelease",
    key: "pluginPrerelease",
    parentJobName: "Run plugin prerelease validation",
    rerunGroups: ["all", "plugin-prerelease"],
    suffix: "-plugin-prerelease",
    workflow: "plugin-prerelease.yml",
  },
  {
    dispatchName: "Dispatch release checks",
    displayName: "OpenClaw Release Checks",
    key: "releaseChecks",
    parentJobName: "Run release/live/Docker/QA validation",
    rerunGroups: [
      "all",
      "install-smoke",
      "cross-os",
      "windows-node",
      "live-e2e",
      "package",
      "qa-parity",
      "qa-live",
    ],
    suffix: "-release-checks",
    workflow: "openclaw-release-checks.yml",
  },
]);
const CHILD_SPECS = Object.freeze([
  {
    dispatchName: "Dispatch CI",
    displayName: "CI",
    key: "normalCi",
    parentJobName: "Run normal full CI",
    rerunGroups: ["all", "ci"],
    suffix: "-ci",
    workflow: "ci.yml",
  },
  {
    dispatchName: "Dispatch stable client compatibility",
    displayName: "Stable Release Source Compatibility",
    key: "stableClientCompatibility",
    parentJobName: "Run stable client compatibility",
    rerunGroups: ["all", "ci"],
    suffix: "-stable-client",
    workflow: "stable-release-source-compatibility.yml",
  },
  {
    dispatchName: "Dispatch plugin prerelease independent phase",
    displayName: "Plugin Prerelease",
    key: "pluginPrereleaseIndependent",
    parentJobName: "Run plugin prerelease independent validation",
    rerunGroups: ["all", "plugin-prerelease"],
    suffix: "-plugin-prerelease-independent",
    workflow: "plugin-prerelease.yml",
  },
  {
    dispatchName: "Dispatch plugin prerelease candidate phase",
    displayName: "Plugin Prerelease",
    key: "pluginPrereleaseCandidate",
    parentJobName: "Run plugin prerelease candidate validation",
    rerunGroups: ["all", "plugin-prerelease"],
    suffix: "-plugin-prerelease-candidate",
    workflow: "plugin-prerelease.yml",
  },
  {
    dispatchName: "Dispatch release checks independent phase",
    displayName: "OpenClaw Release Checks",
    key: "releaseChecksIndependent",
    parentJobName: "Run release checks independent validation",
    rerunGroups: ["all", "install-smoke", "live-e2e", "qa-parity", "qa-live"],
    suffix: "-release-checks-independent",
    workflow: "openclaw-release-checks.yml",
  },
  {
    dispatchName: "Dispatch release checks candidate phase",
    displayName: "OpenClaw Release Checks",
    key: "releaseChecksCandidate",
    parentJobName: "Run release checks candidate validation",
    rerunGroups: ["all", "cross-os", "windows-node", "live-e2e", "package", "qualified-package"],
    suffix: "-release-checks-candidate",
    workflow: "openclaw-release-checks.yml",
  },
  {
    dispatchName: "Dispatch npm Telegram E2E",
    displayName: "NPM Telegram Beta E2E",
    key: "npmTelegram",
    parentJobName: "Run package Telegram E2E",
    rerunGroups: ["npm-telegram"],
    suffix: "-npm-telegram",
    workflow: "npm-telegram-beta-e2e.yml",
  },
  {
    dispatchName: "Dispatch OpenClaw Performance",
    displayName: "OpenClaw Performance",
    key: "productPerformance",
    parentJobName: "Run product performance evidence",
    rerunGroups: ["all", "performance"],
    suffix: "",
    workflow: "openclaw-performance.yml",
  },
]);
const UNPHASED_CHILD_SPECS = Object.freeze([
  CHILD_SPECS.find((spec) => spec.key === "normalCi"),
  ...LEGACY_CHILD_SPECS,
  CHILD_SPECS.find((spec) => spec.key === "npmTelegram"),
  CHILD_SPECS.find((spec) => spec.key === "productPerformance"),
]);
const HISTORICAL_EXECUTION_PLAN_KEYS = Object.freeze(
  [
    "blockers",
    "children",
    "errors",
    "evidenceReuse",
    "gates",
    "kind",
    "parentRunAttempt",
    "parentRunId",
    "releaseProfile",
    "rerunGroup",
    "sha256",
    "targetSha",
    "trustedWorkflow",
    "version",
    "workflowRef",
    "workflowSha",
  ].toSorted(),
);
const ATTEMPT_AWARE_V2_EXECUTION_PLAN_KEYS = Object.freeze(
  [
    ...HISTORICAL_EXECUTION_PLAN_KEYS,
    "attemptEvidenceVersion",
    "candidate",
    "candidateRequest",
    "repository",
  ].toSorted((left, right) => left.localeCompare(right)),
);
const HISTORICAL_EXECUTION_PLAN_CHILD_KEYS = Object.freeze(
  [
    "dispatchName",
    "displayTitle",
    "key",
    "required",
    "result",
    "runAttempt",
    "runId",
    "selected",
    "source",
    "url",
    "workflow",
    "workflowRef",
    "workflowSha",
  ].toSorted(),
);
const ATTEMPT_AWARE_EXECUTION_PLAN_CHILD_KEYS = Object.freeze(
  [...HISTORICAL_EXECUTION_PLAN_CHILD_KEYS, "sourceParentAttempt"].toSorted((left, right) =>
    left.localeCompare(right),
  ),
);

function releaseGhTransportErrorText(error) {
  const values = [error];
  const seen = new Set();
  const parts = [];
  while (values.length > 0) {
    const value = values.shift();
    if (value && typeof value === "object") {
      if (seen.has(value)) {
        continue;
      }
      seen.add(value);
      if (value instanceof Error) {
        parts.push(value.name, value.message);
      }
      for (const key of ["stderr", "stdout", "code", "signal", "cause"]) {
        if (key in value && value[key] !== undefined) {
          values.push(value[key]);
        }
      }
      continue;
    }
    if (value !== undefined && value !== null) {
      parts.push(String(value));
    }
  }
  return parts.join("\n");
}

export function releaseGhRateLimitRetryAt(error, now = Date.now(), failures = 0) {
  // gh retains successful pages before the failed response. Its final frame owns
  // the throttle deadline; earlier quota headers must not override that failure.
  const output = String(error?.stdout ?? "");
  const response = parseGithubResponse(
    output.split(/(?=^HTTP\/\d+(?:\.\d+)? [1-5]\d{2}\b)/mu).at(-1),
  );
  const text = releaseGhTransportErrorText(error);
  const limited =
    response.status === "429" ||
    (response.status === "403" &&
      (response.remaining === 0 || response.retryAfter !== undefined)) ||
    RATE_LIMITED_403_PATTERN.test(text) ||
    /HTTP 429\b|secondary rate limit|API rate limit|abuse detection/iu.test(text);
  if (!limited || (response.status && !["403", "429"].includes(response.status))) {
    return undefined;
  }
  const reset = response.remaining === 0 ? Date.parse(response.resetUtc) : Number.NaN;
  const delay =
    response.retryAfter === undefined
      ? Math.min(60_000 * 2 ** failures, 15 * 60_000)
      : response.retryAfter * 1000;
  return Math.max(now + delay, Number.isFinite(reset) ? reset : 0);
}

export function classifyReleaseGhTransportError(error) {
  const text = releaseGhTransportErrorText(error);
  if (releaseGhRateLimitRetryAt(error) !== undefined) {
    return "transient";
  }
  if (HARD_GH_TRANSPORT_PATTERN.test(text)) {
    return "hard";
  }
  return TRANSIENT_GH_TRANSPORT_PATTERN.test(text) ? "transient" : "ambiguous";
}

export function evidenceReadRetryDelay(args, error, attempt) {
  // Only these argument shapes are GETs; fields, input, methods, and GraphQL
  // can mutate state and must never acquire retries through this read wrapper.
  const isGet =
    args[0] === "api" &&
    /^(?:repos\/|rate_limit$)/u.test(args[1] ?? "") &&
    (args.length === 2 || (args.length === 3 && args[2] === "--allow-escape-sequences"));
  const diagnostic = `${error?.message ?? ""}\n${error?.stderr ?? ""}`;
  if (
    !isGet ||
    attempt >= 3 ||
    /HTTP [1-4][0-9]{2}\b/u.test(diagnostic) ||
    classifyReleaseGhTransportError(error) !== "transient"
  ) {
    throw error;
  }
  return 2_000 * 2 ** attempt;
}

// GitHub can persistently 5xx one page size of an attempt-jobs listing (for example a
// rerun attempt carrying forward hundreds of jobs) while smaller pages of the same
// listing succeed. Each size reads the complete paginated listing, so results never
// mix page sizes; only the final size spends its caller's full transient-retry budget.
const RELEASE_JOB_LISTING_PAGE_SIZES = [100, 50, 30];
const GH_SERVER_ERROR_PATTERN = /\(HTTP 5[0-9][0-9]\)|^HTTP\/\d+(?:\.\d+)? 5[0-9][0-9]\b/mu;

export function isReleaseGhServerError(error) {
  return GH_SERVER_ERROR_PATTERN.test(releaseGhTransportErrorText(error));
}

export function releaseWatcherJobName(name) {
  switch (name) {
    case "Release Decision / Watch":
      return "Release Decision";
    case "Diagnostic Drain / Watch":
      return "Diagnostic Drain";
    default:
      return name;
  }
}

export async function readReleaseJobListing(
  readListing,
  pageSizes = RELEASE_JOB_LISTING_PAGE_SIZES,
) {
  if (
    !pageSizes.length ||
    pageSizes.some((size) => !RELEASE_JOB_LISTING_PAGE_SIZES.includes(size))
  ) {
    throw new Error("Invalid release job page size");
  }
  for (const [index, perPage] of pageSizes.entries()) {
    const smallerPageFallback = index < pageSizes.length - 1;
    try {
      return await readListing(perPage, { smallerPageFallback });
    } catch (error) {
      if (!smallerPageFallback || !isReleaseGhServerError(error)) {
        throw error;
      }
    }
  }
  throw new Error("release job listing page sizes exhausted");
}

export function isReleaseGhArtifactMissingError(error) {
  if (classifyReleaseGhTransportError(error) !== "ambiguous") {
    return false;
  }
  const text = releaseGhTransportErrorText(error);
  if (RELEASE_GH_ARTIFACT_CONTENT_ERROR_PATTERN.test(text)) {
    return false;
  }
  return text
    .split(/\r?\n/u)
    .some((line) => RELEASE_GH_ARTIFACT_MISSING_LINE_PATTERN.test(line.trim()));
}

function stringValue(value, fallback = "") {
  return typeof value === "string" ? value : fallback;
}

function boundedString(value, maxLength) {
  return stringValue(value)
    .replaceAll(/[\r\n\t]+/gu, " ")
    .trim()
    .slice(0, maxLength);
}

function positiveInteger(value) {
  const normalized = Number(value);
  return Number.isSafeInteger(normalized) && normalized > 0 ? normalized : undefined;
}

function booleanValue(value) {
  return value === true || value === "true";
}

// Qualification and receipt recovery must derive the same scope from the
// original version/context, not confuse a validation profile with a track.
export function resolveReleaseQualificationScope(input) {
  const version = parseReleaseVersion(input.targetVersion);
  if (!version) {
    throw new Error("Invalid release package version.");
  }
  const train = classifyReleaseTrain(version);
  if (train === "unsupported-extended-stable-correction") {
    throw new Error("Extended-stable releases do not allow correction suffixes.");
  }
  if (train === "alpha") {
    throw new Error("Alpha releases are retired; use a beta prerelease.");
  }
  const context = resolveReleaseContextIdentity(input.targetContextRef || "", version.version);
  const releaseContext = ["release branch", "release tag"].includes(context?.kind);
  const beta =
    input.releaseProfile === "beta" &&
    !booleanValue(input.runReleaseSoak) &&
    input.rerunGroup === "all";
  const stable =
    input.releaseProfile === "stable" &&
    booleanValue(input.runReleaseSoak) &&
    input.rerunGroup === "all";
  const coveragePolicy = normalizeReleaseCoveragePolicy({
    ...input,
    coveragePolicy:
      releaseContext && beta && train === "beta"
        ? "npm-beta-v1"
        : releaseContext && stable && train === "stable"
          ? "npm-stable-v1"
          : undefined,
  });
  return {
    coveragePolicy,
    ciReleaseScope:
      coveragePolicy === "npm-beta-v1"
        ? "npm-beta"
        : coveragePolicy === "npm-stable-v1"
          ? "npm-stable"
          : "full",
    skipPackageTelegramE2e: beta || booleanValue(input.skipPackageTelegramE2e),
    npmDistTag: train === "stable" ? "beta" : train,
    releaseCandidateBranch:
      train === "extended-stable" ? `extended-stable/${version.year}.${version.month}.33` : "",
  };
}

// Omission retains the historical full inventory. Reduced coverage is an
// explicit release decision, bound to the exact version and sealed plan.
export function normalizeReleaseCoveragePolicy({
  coveragePolicy,
  releaseProfile,
  rerunGroup,
  runReleaseSoak,
  targetVersion,
  candidateVersion,
  crossOsSuiteFilter = "",
}) {
  // Full qualification requires install and upgrade proof on every supported OS.
  if (rerunGroup === "all" && !hasRequiredCrossOsSuites(crossOsSuiteFilter)) {
    throw new Error(
      "release coverage policy requires all Linux, Windows, and macOS cross-OS suites",
    );
  }
  if (coveragePolicy === undefined) {
    return undefined;
  }
  const target = parseReleaseVersion(stringValue(targetVersion));
  const beta =
    coveragePolicy === "npm-beta-v1" &&
    releaseProfile === "beta" &&
    (runReleaseSoak === false || runReleaseSoak === "false") &&
    target?.channel === "beta";
  const stable =
    coveragePolicy === "npm-stable-v1" &&
    releaseProfile === "stable" &&
    (runReleaseSoak === true || runReleaseSoak === "true") &&
    target !== null &&
    classifyReleaseTrain(target) === "stable";
  if (
    (!beta && !stable) ||
    rerunGroup !== "all" ||
    target?.version !== targetVersion ||
    (candidateVersion !== undefined && candidateVersion !== targetVersion)
  ) {
    throw new Error(
      "release coverage policy requires an exact beta without soak or regular stable with soak, the matching profile, and all group",
    );
  }
  return coveragePolicy;
}

export function validateReleaseCoveragePolicyBinding(plan, validationInputs = {}) {
  const coveragePolicy = plan?.qualificationCoverage
    ? validationInputs.coveragePolicy
    : normalizeReleaseCoveragePolicy({
        ...validationInputs,
        releaseProfile: plan?.releaseProfile,
        rerunGroup: plan?.rerunGroup,
        runReleaseSoak: plan?.candidateRequest?.releaseSoak,
      });
  if (
    coveragePolicy !== plan?.coveragePolicy ||
    (coveragePolicy && validationInputs.targetVersion !== plan?.targetVersion)
  ) {
    throw new Error("release coverage policy differs from the immutable execution plan");
  }
}

export function releaseChildSpecs() {
  return [...CHILD_SPECS, ...LEGACY_CHILD_SPECS];
}

export function releaseChildSpec(key) {
  const spec = releaseChildSpecs().find((entry) => entry.key === key);
  if (!spec) {
    throw new Error(`release child key is invalid: `);
  }
  return spec;
}

function normalizedAttemptJob(job, runAttempt) {
  const name = boundedString(job?.name, MAX_LABEL_LENGTH);
  if (!name) {
    throw new Error(`release child attempt ${runAttempt} contains an unnamed job`);
  }
  const step = isFailedJob(job) && firstIncompleteReleaseStep(job.steps);
  return {
    acceptedRunAttempt: runAttempt,
    ...(step ? { firstIncompleteStep: step } : {}),
    completedAt: stringValue(job?.completed_at ?? job?.completedAt),
    conclusion: boundedString(job?.conclusion, MAX_LABEL_LENGTH),
    name,
    startedAt: stringValue(job?.started_at ?? job?.startedAt),
    status: boundedString(job?.status, MAX_LABEL_LENGTH),
    url: boundedString(job?.html_url ?? job?.url, MAX_URL_LENGTH),
  };
}

export function compareReleaseJobsByName(left, right) {
  // Composite evidence is hashed and revalidated across runners, so its order
  // must not depend on the host's locale collation.
  return left.name === right.name ? 0 : left.name < right.name ? -1 : 1;
}

export function validateReleaseChildRunProvenance(run, expected = {}) {
  const plannedRunAttempt = positiveInteger(expected.plannedRunAttempt);
  const effectiveRunAttempt = positiveInteger(run?.run_attempt);
  const path = stringValue(run?.path).split("@", 1)[0];
  const dispatchActor = boundedString(run?.actor?.login, MAX_LABEL_LENGTH);
  const triggeringActor = boundedString(run?.triggering_actor?.login, MAX_LABEL_LENGTH);
  if (
    plannedRunAttempt === undefined ||
    effectiveRunAttempt === undefined ||
    effectiveRunAttempt < plannedRunAttempt ||
    String(run?.id ?? "") !== String(expected.runId ?? "") ||
    run?.event !== "workflow_dispatch" ||
    path !== `.github/workflows/${expected.workflow}` ||
    run?.display_title !== expected.displayTitle ||
    run?.head_branch !== expected.workflowRef ||
    run?.head_sha !== expected.workflowSha ||
    (expected.repository !== undefined &&
      run?.repository?.full_name !== String(expected.repository)) ||
    dispatchActor !== "github-actions[bot]" ||
    !triggeringActor ||
    (effectiveRunAttempt === plannedRunAttempt && triggeringActor !== "github-actions[bot]")
  ) {
    throw new Error(`release child provenance changed: ${expected.key ?? expected.runId}`);
  }
  return {
    dispatchActor,
    effectiveRunAttempt,
    repository: stringValue(run?.repository?.full_name, stringValue(expected.repository)),
    triggeringActor,
  };
}

function jsonSha256(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function releaseCompositeJobsSha256(value) {
  const { effectiveRunAttempt, jobs, plannedRunAttempt } = value;
  return jsonSha256(sortJsonValueKeys({ effectiveRunAttempt, jobs, plannedRunAttempt }));
}

// A frozen v1 producer may have sealed the same complete job inventory before
// it carried step evidence. Accept that exact projection without changing the
// original hash, and keep using the live jobs for policy evaluation.
export function matchesReleaseChildAttemptEvidence(sealed, live) {
  const matches = (candidate) =>
    Object.entries(candidate).every(([key, value]) =>
      isDeepStrictEqual(sortJsonValueKeys(sealed[key]), sortJsonValueKeys(value)),
    );
  if (matches(live)) {
    return true;
  }
  if (!live.jobs.some((job) => job.firstIncompleteStep)) {
    return false;
  }
  const legacy = {
    ...live,
    jobs: live.jobs.map(({ firstIncompleteStep: _step, ...job }) => job),
  };
  legacy.compositeJobsSha256 = releaseCompositeJobsSha256(legacy);
  return matches(legacy);
}

// GitHub may expose runnerless queued projections beside a single real execution.
// Only that unambiguous execution can replace prior evidence; queued-only sets and
// two actual executions are still conflicts, regardless of their conclusions.
export function resolveReleaseAttemptJobs(jobs, runAttempt, { allowRunning = false } = {}) {
  const groups = new Map();
  for (const job of jobs) {
    if (job?.status === "completed" && job?.conclusion === "skipped") {
      continue;
    }
    const name = boundedString(job?.name, MAX_LABEL_LENGTH);
    if (!name) {
      throw new Error(`release child attempt ${runAttempt} contains an unnamed job`);
    }
    const group = groups.get(name) ?? [];
    group.push(job);
    groups.set(name, group);
  }
  return [...groups.entries()].map(([name, group]) => {
    if (group.length === 1) {
      return group[0];
    }
    const executions = group.filter(
      (job) =>
        !(
          job.status === "queued" &&
          !job.conclusion &&
          !job.completed_at &&
          !job.runner_id &&
          !job.runner_name
        ),
    );
    const [execution] = executions;
    if (
      executions.length === 1 &&
      (execution.runner_id || execution.runner_name) &&
      (execution.status === "completed" || (allowRunning && execution.status === "in_progress"))
    ) {
      return execution;
    }
    throw Object.assign(
      new Error(
        `release child attempt ${runAttempt} is unsealable due to duplicate job identity: ${name}; ${GHOST_JOBS_ADVICE}`,
      ),
      { code: "FRV_DUPLICATE_JOB_IDENTITY", runAttempt, jobNames: [name] },
    );
  });
}

export function composeReleaseAttemptJobs(attempts, expected = {}) {
  const plannedRunAttempt = positiveInteger(expected.plannedRunAttempt);
  const effectiveRunAttempt = positiveInteger(expected.effectiveRunAttempt);
  if (
    plannedRunAttempt === undefined ||
    effectiveRunAttempt === undefined ||
    effectiveRunAttempt < plannedRunAttempt
  ) {
    throw new Error("release child attempt range is invalid");
  }
  if (!Array.isArray(attempts)) {
    throw new Error("release child attempt evidence is invalid");
  }
  const normalizedAttempts = attempts.map((attempt) => ({
    jobs: Array.isArray(attempt?.jobs) ? attempt.jobs : [],
    runAttempt: positiveInteger(attempt?.runAttempt),
  }));
  const expectedCount = effectiveRunAttempt - plannedRunAttempt + 1;
  if (normalizedAttempts.length !== expectedCount) {
    throw new Error("release child attempt evidence is gapped");
  }

  const accepted = new Map();
  for (let index = 0; index < normalizedAttempts.length; index += 1) {
    const attempt = normalizedAttempts[index];
    const expectedAttempt = plannedRunAttempt + index;
    if (attempt.runAttempt !== expectedAttempt || attempt.jobs.length === 0) {
      throw new Error("release child attempt evidence is gapped");
    }
    const allowRunning =
      expectedAttempt === effectiveRunAttempt &&
      ["queued", "in_progress"].includes(expected.effectiveRunStatus);
    for (const rawJob of resolveReleaseAttemptJobs(attempt.jobs, expectedAttempt, {
      allowRunning,
    })) {
      const prior = accepted.get(rawJob.name);
      // A rerun listing re-IDs retained jobs. Keep the authenticated execution's
      // original URL/attempt, not the later API projection of identical work.
      if (prior && sameJobExecution(prior.rawJob, rawJob)) {
        continue;
      }
      accepted.set(rawJob.name, { rawJob, job: normalizedAttemptJob(rawJob, expectedAttempt) });
    }
  }

  // Existing sealed receipts can name a later API projection of the same execution.
  // Preserve that exact authenticated identity only after matching every recorded
  // field and the execution timestamps/steps; never substitute another execution.
  for (const recorded of expected.recordedJobs ?? []) {
    const selected = accepted.get(recorded.name);
    const attempt = normalizedAttempts.find(
      (entry) => entry.runAttempt === recorded.acceptedRunAttempt,
    );
    const raw = attempt?.jobs.find((job) => {
      const normalized = normalizedAttemptJob(job, attempt.runAttempt);
      return Object.entries(normalized).every(([key, value]) => recorded[key] === value);
    });
    if (selected && raw && sameJobExecution(selected.rawJob, raw)) {
      accepted.set(recorded.name, {
        rawJob: raw,
        job: normalizedAttemptJob(raw, attempt.runAttempt),
      });
    }
  }
  const composite = {
    effectiveRunAttempt,
    jobs: [...accepted.values()].map(({ job }) => job).toSorted(compareReleaseJobsByName),
    plannedRunAttempt,
  };
  return { ...composite, sha256: releaseCompositeJobsSha256(composite) };
}

export function composeReleaseChildAttemptEvidence({ attempts, expected, run, recordedJobs }) {
  const provenance = validateReleaseChildRunProvenance(run, expected);
  const composite = composeReleaseAttemptJobs(attempts, {
    effectiveRunAttempt: provenance.effectiveRunAttempt,
    effectiveRunStatus: run.status,
    plannedRunAttempt: expected.plannedRunAttempt,
    recordedJobs,
  });
  return {
    compositeJobsSha256: composite.sha256,
    dispatchActor: provenance.dispatchActor,
    effectiveRunAttempt: composite.effectiveRunAttempt,
    jobs: composite.jobs,
    observedRunAttempts: attempts.map((attempt) => attempt.runAttempt),
    plannedRunAttempt: composite.plannedRunAttempt,
    repository: provenance.repository,
    runId: String(run.id),
    triggeringActor: provenance.triggeringActor,
  };
}

export function validateReleaseChildDispatchBinding({
  child,
  childReuse,
  coveragePolicy,
  log,
  plannedRunAttempt,
  repository,
  targetSha,
}) {
  if (childReuse) {
    const witnesses = [...String(log).matchAll(/\bFRV_CHILD_REUSE_SHA256=([a-f0-9]{64})\b/gu)];
    if (witnesses.length !== 1 || witnesses[0][1] !== releaseChildReuseSha256(childReuse)) {
      throw new Error(`release child reuse adoption witness mismatch: ${child.key}`);
    }
  }
  const escapedRepo = String(repository).replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const exactPattern = new RegExp(
    `https://github\\.com/${escapedRepo}/actions/runs/([1-9][0-9]*) \\(attempt ([1-9][0-9]*)\\)`,
    "gu",
  );
  const urlPattern = new RegExp(
    `https://github\\.com/${escapedRepo}/actions/runs/([1-9][0-9]*)`,
    "gu",
  );
  const exact = Array.from(String(log).matchAll(exactPattern), (match) => ({
    runAttempt: Number(match[2]),
    runId: match[1],
  }));
  const runIds = [...new Set(Array.from(String(log).matchAll(urlPattern), (match) => match[1]))];
  const exactBound =
    exact.length === 1 &&
    exact[0].runId === String(child.runId) &&
    exact[0].runAttempt === Number(plannedRunAttempt);
  const historicalUrlBound =
    exact.length === 0 && runIds.length === 1 && runIds[0] === String(child.runId);
  if (!exactBound && !historicalUrlBound) {
    throw new Error(`release child is not uniquely emitted by its parent job: ${child.key}`);
  }
  if (child.key !== "npmTelegram" && !String(log).includes(`TARGET_SHA: ${targetSha}`)) {
    throw new Error(`release child parent target SHA changed: ${child.key}`);
  }
  if (child.key === "productPerformance" && !String(log).includes("-f publish_reports=false")) {
    throw new Error("release performance child is not dispatched in artifact-only mode");
  }
  if (child.key === "normalCi") {
    const scopes = [...String(log).matchAll(/\bCI_RELEASE_SCOPE: ([^\s]+)/gu)].map(
      (match) => match[1],
    );
    const expectedScope =
      coveragePolicy === "npm-beta-v1"
        ? "npm-beta"
        : coveragePolicy === "npm-stable-v1"
          ? "npm-stable"
          : "full";
    if (
      scopes.some((scope) => scope !== expectedScope) ||
      (coveragePolicy !== undefined && scopes.length === 0)
    ) {
      throw new Error("release normal CI dispatch scope differs from its coverage policy");
    }
  }
}

function candidatePreparationRequired(input) {
  if (
    booleanValue(input.evidenceReuse) ||
    stringValue(input.releasePackageSpec).trim() ||
    stringValue(input.packageAcceptancePackageSpec).trim()
  ) {
    return false;
  }
  if (
    [
      "all",
      "plugin-prerelease",
      "cross-os",
      "windows-node",
      "package",
      "qualified-package",
    ].includes(input.rerunGroup)
  ) {
    return true;
  }
  return input.rerunGroup === "live-e2e" && !stringValue(input.liveSuiteFilter).trim();
}

function releaseExecutionChildRequired(spec, input, npmTelegramForAll) {
  if (
    input.coveragePolicy === "npm-beta-v1" &&
    ["productPerformance", "npmTelegram"].includes(spec.key)
  ) {
    return false;
  }
  switch (spec.key) {
    case "npmTelegram":
      return input.rerunGroup === "npm-telegram" || npmTelegramForAll;
    case "releaseChecksCandidate":
      return (
        ["all", "cross-os", "windows-node", "package", "qualified-package"].includes(
          input.rerunGroup,
        ) ||
        (input.rerunGroup === "live-e2e" && !stringValue(input.liveSuiteFilter).trim())
      );
    default:
      return spec.rerunGroups.includes(input.rerunGroup);
  }
}

function canonicalSkippedPlanChild(spec, { evidenceReuse, expected }) {
  return {
    dispatchName: spec.dispatchName,
    displayTitle: `${spec.displayName} full-release-validation-${expected.parentRunId}-${expected.parentRunAttempt}${spec.suffix}`,
    key: spec.key,
    required: false,
    result: "skipped",
    runAttempt: null,
    runId: "",
    selected: false,
    source: evidenceReuse.requested ? "reused" : "fresh",
    sourceParentAttempt: null,
    url: "",
    workflow: spec.workflow,
    workflowRef: stringValue(expected.workflowRef).trim(),
    workflowSha: stringValue(expected.workflowSha).trim(),
  };
}

function executionPlanChildRequired(spec, rerunGroup) {
  if (spec.key !== "npmTelegram") {
    return spec.rerunGroups.includes(rerunGroup);
  }
  return rerunGroup === "all" || rerunGroup === "npm-telegram";
}

export function buildReleaseExecutionPlan(input) {
  if (!input.qualificationCoverage) {
    normalizeReleaseCoveragePolicy({
      ...input,
      runReleaseSoak: input.runReleaseSoak ?? input.candidateRequestInput?.releaseSoak,
    });
  }
  const parentRunId = stringValue(input.parentRunId).trim();
  const parentRunAttempt = positiveInteger(input.parentRunAttempt);
  const rerunGroup = stringValue(input.rerunGroup).trim();
  if (!parentRunId || parentRunAttempt === undefined || !rerunGroup) {
    throw new Error("release execution plan identity is invalid");
  }
  const reused = booleanValue(input.evidenceReuse);
  const buildOnly = rerunGroup === "build-only";
  if (buildOnly && (reused || !input.qualificationCoverage)) {
    throw new Error("Build-only requires direct admitted qualification, not reused evidence");
  }
  const childInputs =
    input.children && typeof input.children === "object" && !Array.isArray(input.children)
      ? input.children
      : {};
  const npmTelegramForAll =
    rerunGroup === "all" &&
    Boolean(
      stringValue(input.npmTelegramPackageSpec).trim() ||
      stringValue(input.releasePackageSpec).trim(),
    );
  const phasedChildren = Number(input.childPhaseVersion) === 3;
  const frozenCoverage =
    input.qualificationCoverage === undefined
      ? undefined
      : validateQualificationCoverage(input.qualificationCoverage);
  const childSpecs = frozenCoverage
    ? frozenCoverage.children.map((child) => ({ ...child, displayName: child.name }))
    : phasedChildren
      ? CHILD_SPECS
      : UNPHASED_CHILD_SPECS;
  const children = childSpecs.map((spec) => {
    const raw = childInputs[spec.key] ?? {};
    const required =
      !buildOnly &&
      (frozenCoverage ? true : releaseExecutionChildRequired(spec, input, npmTelegramForAll));
    const dispatchId = `full-release-validation-${parentRunId}-${parentRunAttempt}${spec.suffix}`;
    return {
      dispatchName: spec.dispatchName,
      displayTitle: `${spec.displayName} ${dispatchId}`,
      key: spec.key,
      required,
      result: stringValue(raw.result, "skipped"),
      runAttempt: positiveInteger(raw.runAttempt) ?? null,
      runId: stringValue(raw.runId).trim(),
      selected: required,
      source: reused ? "reused" : "fresh",
      sourceParentAttempt: null,
      url: stringValue(raw.url).trim(),
      workflow: spec.workflow,
      workflowRef: stringValue(input.workflowRef).trim(),
      workflowSha: stringValue(input.workflowSha).trim(),
    };
  });
  const gates = [
    {
      name: "Resolve target ref",
      required: true,
      result: stringValue(input.resolveTargetResult, "missing"),
    },
    {
      name: npmPreparationJobName(input.qualificationInputs),
      required:
        buildOnly || rerunGroup === "all" || (!reused && booleanValue(input.candidateRequired)),
      result: stringValue(input.npmPreparationResult, "skipped"),
    },
    {
      name: "Qualify release npm artifacts",
      required: buildOnly || rerunGroup === "all",
      result: stringValue(input.npmQualificationResult, "skipped"),
    },
    {
      name: "Prepare exact plugin npm artifacts",
      required:
        (buildOnly || rerunGroup === "all") && booleanValue(input.pluginNpmPreflightRequired),
      result: stringValue(input.pluginNpmPreparationResult, "skipped"),
    },
    {
      name: "Prepare release Docker artifacts",
      required: buildOnly || rerunGroup === "all",
      result: stringValue(input.dockerPreparationResult, "skipped"),
    },
    {
      name: phasedChildren ? "Acquire full release candidate" : "Prepare shared release candidate",
      required:
        buildOnly ||
        (phasedChildren
          ? !reused && booleanValue(input.candidateRequired)
          : candidatePreparationRequired(input)),
      result: stringValue(
        phasedChildren ? input.candidateAcquisitionResult : input.candidateBindingResult,
        "skipped",
      ),
    },
  ];
  return { children, gates };
}

function normalizedGate(gate) {
  return {
    name: boundedString(gate?.name, MAX_LABEL_LENGTH),
    required: gate?.required === true,
    result: boundedString(gate?.result, MAX_LABEL_LENGTH),
  };
}

function normalizedEvidenceReuse(evidenceReuse) {
  if (!evidenceReuse || evidenceReuse.requested !== true) {
    return { requested: false };
  }
  const sourceArtifact = normalizedEvidenceReuseArtifact(
    evidenceReuse.sourceArtifact,
    evidenceReuse.rootRunId,
  );
  const sourceWorkflow = normalizedEvidenceReuseWorkflow(evidenceReuse.sourceWorkflow);
  return {
    changedPaths: Array.isArray(evidenceReuse.changedPaths)
      ? evidenceReuse.changedPaths
          .map((value) => boundedString(value, MAX_LABEL_LENGTH))
          .filter(Boolean)
      : [],
    evidenceSha: boundedString(evidenceReuse.evidenceSha, MAX_LABEL_LENGTH),
    policy: boundedString(evidenceReuse.policy, MAX_LABEL_LENGTH),
    requested: true,
    rootRunId: boundedString(evidenceReuse.rootRunId, MAX_LABEL_LENGTH),
    runUrl: boundedString(evidenceReuse.runUrl, MAX_URL_LENGTH),
    selectedRunId: boundedString(evidenceReuse.selectedRunId, MAX_LABEL_LENGTH),
    ...(sourceArtifact || Object.hasOwn(evidenceReuse, "sourceArtifact") ? { sourceArtifact } : {}),
    ...(sourceWorkflow ? { sourceWorkflow } : {}),
    ...(!sourceArtifact &&
    evidenceReuse.sourceManifest &&
    typeof evidenceReuse.sourceManifest === "object" &&
    !Array.isArray(evidenceReuse.sourceManifest)
      ? { sourceManifest: structuredClone(evidenceReuse.sourceManifest) }
      : {}),
  };
}

function normalizedEvidenceReuseWorkflow(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const ref = boundedString(value.ref, MAX_LABEL_LENGTH);
  const sha = boundedString(value.sha, MAX_LABEL_LENGTH);
  return ref && /^[a-f0-9]{40}$/u.test(sha) ? { ref, sha } : null;
}

function normalizedEvidenceReuseArtifact(value, rootRunId) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const runAttempt = positiveInteger(value.runAttempt);
  const id = boundedString(value.id, MAX_LABEL_LENGTH);
  const name = boundedString(value.name, MAX_LABEL_LENGTH);
  const digest = boundedString(value.digest, MAX_LABEL_LENGTH);
  const sizeInBytes = Number(value.sizeInBytes);
  const canonicalName = `full-release-validation-${rootRunId}-${runAttempt}`;
  const legacyName = `full-release-validation-${rootRunId}`;
  if (
    !/^[1-9][0-9]*$/u.test(id) ||
    !/^sha256:[a-f0-9]{64}$/u.test(digest) ||
    runAttempt === undefined ||
    (name !== canonicalName && !(runAttempt === 1 && name === legacyName)) ||
    !Number.isSafeInteger(sizeInBytes) ||
    sizeInBytes < 1
  ) {
    return null;
  }
  return { digest, id, name, runAttempt, sizeInBytes };
}

function validEvidenceReuseIdentity(evidenceReuse, targetVersion, allowPendingArtifact = false) {
  if (!evidenceReuse.requested) {
    return true;
  }
  const validChangedPaths =
    (evidenceReuse.policy === BETA_FINAL_EVIDENCE_REUSE_POLICY &&
      evidenceReuse.changedPaths.includes("package.json") &&
      evidenceReuse.changedPaths.every((path) => isBetaPromotionPath(path, targetVersion))) ||
    (evidenceReuse.policy === EXACT_TARGET_EVIDENCE_REUSE_POLICY &&
      evidenceReuse.changedPaths.length === 0) ||
    (evidenceReuse.policy === CHANGELOG_ONLY_EVIDENCE_REUSE_POLICY &&
      evidenceReuse.changedPaths.length === 1 &&
      evidenceReuse.changedPaths[0] === "CHANGELOG.md") ||
    (evidenceReuse.policy === SPLIT_CHANGELOG_EVIDENCE_REUSE_POLICY &&
      isSplitChangelogEvidenceDelta(evidenceReuse.changedPaths, targetVersion));
  return (
    /^[a-f0-9]{40}$/u.test(evidenceReuse.evidenceSha) &&
    /^[1-9][0-9]*$/u.test(evidenceReuse.rootRunId) &&
    /^[1-9][0-9]*$/u.test(evidenceReuse.selectedRunId) &&
    (evidenceReuse.sourceArtifact != null ||
      evidenceReuse.sourceManifest ||
      allowPendingArtifact) &&
    (evidenceReuse.sourceArtifact == null || evidenceReuse.sourceWorkflow) &&
    validChangedPaths
  );
}

function normalizedTrustedWorkflow(identity) {
  const ref = boundedString(identity?.ref, MAX_LABEL_LENGTH);
  const fullRef = boundedString(identity?.fullRef, MAX_LABEL_LENGTH);
  const sha = boundedString(identity?.sha, MAX_LABEL_LENGTH);
  if (
    !ref ||
    !/^[a-f0-9]{40}$/u.test(sha) ||
    (fullRef !== `refs/heads/${ref}` && fullRef !== `refs/tags/${ref}`)
  ) {
    throw new Error("release execution plan trusted workflow identity is invalid");
  }
  return { fullRef, ref, sha };
}

function hasExactKeys(value, expectedKeys) {
  return (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    JSON.stringify(Object.keys(value).toSorted()) === JSON.stringify(expectedKeys)
  );
}

// Published validation artifacts contain empty retired retry metadata. Preserve
// those bytes for digest verification without accepting a retry allowance.
export function validateRetiredReleaseRetryFields(value) {
  for (const key of ["knownFlakyJobs", "automaticRetries"]) {
    if (Object.hasOwn(value, key) && (!Array.isArray(value[key]) || value[key].length !== 0)) {
      throw new Error(`release artifact ${key} must be empty; automatic retries are disabled`);
    }
  }
}

function releaseExecutionPlanShape(payload) {
  validateRetiredReleaseRetryFields(payload);
  const hasAttemptEvidence = Object.hasOwn(payload, "attemptEvidenceVersion");
  const attemptEvidenceVersion = hasAttemptEvidence ? payload.attemptEvidenceVersion : undefined;
  const basePlanKeys = hasAttemptEvidence
    ? ATTEMPT_AWARE_V2_EXECUTION_PLAN_KEYS
    : HISTORICAL_EXECUTION_PLAN_KEYS;
  const expectedPlanKeys = [
    ...new Set([
      ...basePlanKeys,
      ...(Object.hasOwn(payload, "knownFlakyJobs") ? ["knownFlakyJobs"] : []),
      ...(Object.hasOwn(payload, "childReuse") ? ["childReuse"] : []),
      ...(Object.hasOwn(payload, "publicationArtifactSource") ? ["publicationArtifactSource"] : []),
      ...(Object.hasOwn(payload, "qualificationCoverage")
        ? ["qualificationCoverage", "qualificationInputs"]
        : []),
      ...(Object.hasOwn(payload, "targetVersion") ? ["targetVersion"] : []),
      ...(Object.hasOwn(payload, "coveragePolicy") ? ["targetVersion", "coveragePolicy"] : []),
      ...(Object.hasOwn(payload, "sourceAdmissionContract")
        ? ["sourceAdmissionContract", "sourceAdmission"]
        : []),
      ...(Object.hasOwn(payload, "publicationAdmissionContract")
        ? ["publicationAdmissionContract", "publicationAdmission"]
        : []),
      ...(Object.hasOwn(payload, "sealParentRunAttempt") ? ["sealParentRunAttempt"] : []),
    ]),
  ].toSorted((left, right) => (left === right ? 0 : left < right ? -1 : 1));
  const expectedChildKeys = hasAttemptEvidence
    ? ATTEMPT_AWARE_EXECUTION_PLAN_CHILD_KEYS
    : HISTORICAL_EXECUTION_PLAN_CHILD_KEYS;
  if (
    (hasAttemptEvidence && ![2, 3].includes(attemptEvidenceVersion)) ||
    (Object.hasOwn(payload, "sealParentRunAttempt") && !hasAttemptEvidence) ||
    (Object.hasOwn(payload, "knownFlakyJobs") && !hasAttemptEvidence) ||
    (Object.hasOwn(payload, "coveragePolicy") && attemptEvidenceVersion !== 3) ||
    !hasExactKeys(payload, expectedPlanKeys) ||
    !Array.isArray(payload.children) ||
    payload.children.some((child) => !hasExactKeys(child, expectedChildKeys))
  ) {
    throw new Error("release execution plan artifact schema is invalid");
  }
  return hasAttemptEvidence ? `attempt-aware-v${attemptEvidenceVersion}` : "historical";
}

function executionPlanDigestPayload(plan) {
  const source = Object.hasOwn(plan, "sourceAdmissionContract")
    ? {
        sourceAdmissionContract: plan.sourceAdmissionContract,
        sourceAdmission: plan.sourceAdmission,
      }
    : {};
  const publication = Object.hasOwn(plan, "publicationAdmissionContract")
    ? {
        publicationAdmissionContract: plan.publicationAdmissionContract,
        publicationAdmission: plan.publicationAdmission,
      }
    : {};
  // JSON insertion order is part of the sealed coverage-plan digest.
  const coverage = Object.hasOwn(plan, "coveragePolicy")
    ? { targetVersion: plan.targetVersion, coveragePolicy: plan.coveragePolicy }
    : {};
  const attemptAware = Object.hasOwn(plan, "attemptEvidenceVersion");
  return {
    ...source,
    ...publication,
    ...(attemptAware
      ? {
          ...coverage,
          ...(plan.qualificationCoverage
            ? {
                qualificationCoverage: plan.qualificationCoverage,
                qualificationInputs: plan.qualificationInputs,
              }
            : {}),
          ...(plan.childReuse !== undefined ? { childReuse: plan.childReuse } : {}),
          ...(plan.publicationArtifactSource !== undefined
            ? { publicationArtifactSource: plan.publicationArtifactSource }
            : {}),
          ...(Object.hasOwn(plan, "knownFlakyJobs") ? { knownFlakyJobs: plan.knownFlakyJobs } : {}),
          attemptEvidenceVersion: plan.attemptEvidenceVersion,
          ...(Object.hasOwn(plan, "sealParentRunAttempt")
            ? { sealParentRunAttempt: plan.sealParentRunAttempt }
            : {}),
        }
      : {}),
    blockers: plan.blockers,
    ...(attemptAware ? { candidate: plan.candidate, candidateRequest: plan.candidateRequest } : {}),
    children: plan.children,
    errors: plan.errors,
    evidenceReuse: plan.evidenceReuse,
    gates: plan.gates,
    kind: plan.kind,
    parentRunAttempt: plan.parentRunAttempt,
    parentRunId: plan.parentRunId,
    releaseProfile: plan.releaseProfile,
    ...(attemptAware ? { repository: plan.repository } : {}),
    rerunGroup: plan.rerunGroup,
    targetSha: plan.targetSha,
    targetVersion: plan.targetVersion,
    trustedWorkflow: plan.trustedWorkflow,
    version: plan.version,
    workflowRef: plan.workflowRef,
    workflowSha: plan.workflowSha,
  };
}

export function releaseExecutionPlanSha256(plan) {
  return jsonSha256(executionPlanDigestPayload(plan));
}

export function buildReleaseExecutionPlanArtifact({
  attemptEvidenceVersion,
  blockers = [],
  candidate = null,
  coveragePolicy,
  children,
  childReuse,
  errors = [],
  evidenceReuse,
  expected,
  gates,
  releaseProfile,
  rerunGroup,
  sourceAdmissionContract,
  sourceAdmission,
  publicationAdmissionContract,
  publicationAdmission,
  publicationArtifactSource,
  pendingEvidenceReuse = false,
  qualificationCoverage,
  qualificationInputs,
  sealParentRunAttempt,
  targetVersion,
  trustedWorkflow,
}) {
  const attemptAware = attemptEvidenceVersion !== undefined;
  const normalizedAttemptEvidenceVersion = attemptAware
    ? Number(attemptEvidenceVersion)
    : undefined;
  if (attemptAware && ![2, 3].includes(normalizedAttemptEvidenceVersion)) {
    throw new Error("release execution plan attempt evidence version is invalid");
  }
  const normalizedParentRunAttempt = positiveInteger(expected.parentRunAttempt);
  const normalizedSealParentRunAttempt =
    sealParentRunAttempt === undefined ? undefined : positiveInteger(sealParentRunAttempt);
  if (
    normalizedParentRunAttempt === undefined ||
    (sealParentRunAttempt !== undefined &&
      (normalizedSealParentRunAttempt === undefined ||
        normalizedSealParentRunAttempt <= normalizedParentRunAttempt))
  ) {
    throw new Error("release execution plan seal attempt is invalid");
  }
  const normalizedReuse = normalizedEvidenceReuse(evidenceReuse);
  const normalizedBlockers = normalizeIssues(blockers, "release_blocker");
  const normalizedErrors = normalizeIssues(errors, "orchestration_error");
  const normalizedTargetVersion = boundedString(
    targetVersion ?? candidate?.package?.version ?? sourceAdmission?.projection?.version,
    MAX_LABEL_LENGTH,
  );
  if (
    !validEvidenceReuseIdentity(
      normalizedReuse,
      normalizedTargetVersion,
      pendingEvidenceReuse || normalizedBlockers.length > 0 || normalizedErrors.length > 0,
    )
  ) {
    throw new Error("release execution plan evidence reuse binding is invalid");
  }
  const frozenCoverage =
    qualificationCoverage === undefined
      ? undefined
      : validateQualificationCoverage(qualificationCoverage);
  const normalizedChildren = children.map((child) => {
    const spec = frozenCoverage
      ? frozenCoverage.children.find((entry) => entry.key === child.key)
      : releaseChildSpec(child.key);
    if (!spec) {
      throw new Error("Execution plan contains a child outside frozen qualification coverage");
    }
    return normalizedPlanChild(
      { ...child, dispatchName: spec.dispatchName },
      { sourceParentAttempt: attemptAware },
    );
  });
  const artifactSpecs = frozenCoverage
    ? []
    : normalizedAttemptEvidenceVersion === 3
      ? CHILD_SPECS.filter(
          (spec) =>
            spec.key !== "stableClientCompatibility" ||
            normalizedChildren.some((child) => child.key === spec.key),
        )
      : UNPHASED_CHILD_SPECS;
  for (const spec of artifactSpecs) {
    if (
      !normalizedChildren.some((child) => child.key === spec.key) &&
      !executionPlanChildRequired(spec, rerunGroup)
    ) {
      normalizedChildren.push(
        normalizedPlanChild(
          canonicalSkippedPlanChild(spec, {
            evidenceReuse: normalizedReuse,
            expected,
          }),
          { sourceParentAttempt: attemptAware },
        ),
      );
    }
  }
  const basePlan = {
    ...(publicationArtifactSource === undefined ? {} : { publicationArtifactSource }),
    ...(frozenCoverage ? { qualificationCoverage: frozenCoverage, qualificationInputs } : {}),
    ...(sourceAdmissionContract !== undefined ? { sourceAdmissionContract, sourceAdmission } : {}),
    ...(publicationAdmissionContract !== undefined
      ? { publicationAdmissionContract, publicationAdmission }
      : {}),
    ...(coveragePolicy !== undefined ? { coveragePolicy } : {}),
    ...(childReuse !== undefined ? { childReuse: structuredClone(childReuse) } : {}),
    version: 1,
    kind: "openclaw.full-release-execution-plan",
    parentRunId: String(expected.parentRunId),
    parentRunAttempt: normalizedParentRunAttempt,
    ...(sealParentRunAttempt === undefined
      ? {}
      : { sealParentRunAttempt: normalizedSealParentRunAttempt }),
    workflowRef: boundedString(expected.workflowRef, MAX_LABEL_LENGTH),
    workflowSha: boundedString(expected.workflowSha, MAX_LABEL_LENGTH),
    targetSha: boundedString(expected.targetSha, MAX_LABEL_LENGTH),
    targetVersion: normalizedTargetVersion,
    trustedWorkflow: normalizedTrustedWorkflow(trustedWorkflow),
    releaseProfile: boundedString(releaseProfile, MAX_LABEL_LENGTH),
    rerunGroup: boundedString(rerunGroup, MAX_LABEL_LENGTH),
    evidenceReuse: normalizedReuse,
    gates: gates.map(normalizedGate),
    children: normalizedChildren,
    blockers: normalizedBlockers,
    errors: normalizedErrors,
  };
  validatePlanSourceAdmission(basePlan, expected);
  validatePlanPublicationAdmission(basePlan, expected);
  if (!attemptAware) {
    if (coveragePolicy !== undefined || childReuse !== undefined) {
      throw new Error(
        "release coverage policy and child reuse require an attempt-aware execution plan",
      );
    }
    const result = { ...basePlan, sha256: releaseExecutionPlanSha256(basePlan) };
    serializeReleaseArtifact(result);
    return result;
  }
  const repository = boundedString(expected.repository, MAX_LABEL_LENGTH);
  const normalizedCandidateRequest = validateFullReleaseCandidateRequest(expected.candidateRequest);
  const plan = {
    ...basePlan,
    attemptEvidenceVersion: normalizedAttemptEvidenceVersion,
    repository,
    candidateRequest: normalizedCandidateRequest,
    candidate: candidate === null ? null : validateFullReleaseCandidateBinding(candidate),
  };
  validateCandidatePlanBinding(plan, expected.candidateRequest);
  validateChildReuseBindings(plan);
  const result = { ...plan, sha256: releaseExecutionPlanSha256(plan) };
  serializeReleaseArtifact(result);
  return result;
}

function validatePlanPublicationAdmission(plan, expected) {
  if (
    plan.publicationAdmissionContract === FULL_RELEASE_PUBLICATION_ADMISSION_CONTRACT &&
    plan.publicationAdmission === null &&
    plan.gates.some(
      (gate) => gate.name === "Resolve target ref" && gate.required && gate.result !== "success",
    )
  ) {
    if (
      expected.publicationAdmissionContract !== undefined &&
      expected.publicationAdmissionContract !== plan.publicationAdmissionContract
    ) {
      throw new Error("publication admission contract mismatch");
    }
    return;
  }
  validatePublicationAdmissionBinding(plan, expected);
}

function validatePlanSourceAdmission(plan, expected) {
  // Failed resolution still seals an honest failure plan, never successful source evidence.
  if (
    plan.sourceAdmissionContract === FULL_RELEASE_SOURCE_ADMISSION_CONTRACT &&
    plan.sourceAdmission === null &&
    plan.gates.some(
      (gate) => gate.name === "Resolve target ref" && gate.required && gate.result !== "success",
    )
  ) {
    if (
      expected.sourceAdmissionContract !== undefined &&
      expected.sourceAdmissionContract !== plan.sourceAdmissionContract
    ) {
      throw new Error("source admission contract mismatch");
    }
    return;
  }
  validatePublicationSourceBinding(plan, expected);
}

function validateCandidatePlanBinding(plan, expectedCandidateRequest) {
  const request = validateRecordedFullReleaseCandidateRequest(plan.candidateRequest);
  if (plan.qualificationCoverage) {
    const baselines = validateQualificationBaselines(
      JSON.parse(plan.sourceAdmission.coverage.qualification_baselines_json),
      {
        candidateVersion: plan.candidate?.package.version ?? plan.targetVersion,
        targetContextRef: plan.sourceAdmission.targetContextRef,
      },
    );
    if (
      !isDeepStrictEqual(
        request.upgradeSurvivorBaselines,
        baselines.upgradeSurvivorBaselines.toSorted(compareAscii),
      )
    ) {
      throw new Error("Candidate package request changed the admitted frozen baselines");
    }
    if (
      request.schema === "openclaw.full-release-candidate-request/v3" &&
      request.upgradeBaseline !== baselines.upgradeBaseline
    ) {
      throw new Error("Candidate package request changed the admitted primary baseline");
    }
  }
  if (plan.coveragePolicy !== undefined && plan.attemptEvidenceVersion !== 3) {
    throw new Error("release coverage policy requires a phase-three execution plan");
  }
  if (!plan.qualificationCoverage) {
    normalizeReleaseCoveragePolicy({
      ...plan,
      runReleaseSoak: request.releaseSoak,
      candidateVersion: plan.candidate?.package.version,
    });
  }
  if (
    request.repository !== plan.repository ||
    request.targetSha !== plan.targetSha ||
    request.toolingSha !== plan.workflowSha ||
    request.toolingSha !== plan.trustedWorkflow.sha ||
    request.releaseProfile !== plan.releaseProfile
  ) {
    throw new Error("release candidate request differs from the execution plan identity");
  }
  if (
    expectedCandidateRequest !== undefined &&
    JSON.stringify(request) !==
      JSON.stringify(validateRecordedFullReleaseCandidateRequest(expectedCandidateRequest))
  ) {
    throw new Error("release candidate request differs from the expected plan inputs");
  }
  if (plan.candidate !== null) {
    const candidate = validateFullReleaseCandidateBinding(plan.candidate);
    if (
      JSON.stringify(candidate.request) !==
        JSON.stringify({
          ...request,
          toolingSha: retainedPublicationArtifactSource(plan)?.workflow.sha ?? request.toolingSha,
        }) ||
      // Historical strict plans omitted targetVersion; absence grants no waiver.
      (Object.hasOwn(plan, "targetVersion") && plan.targetVersion !== candidate.package.version)
    ) {
      throw new Error("release candidate binding request differs from the execution plan");
    }
  }
}

export function validateReleaseExecutionPlanArtifact(payload, expected = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("release execution plan artifact is invalid");
  }
  const shape = releaseExecutionPlanShape(payload);
  serializeReleaseArtifact(payload);
  validatePlanSourceAdmission(payload, expected);
  validatePlanPublicationAdmission(payload, expected);
  const sha256 = releaseExecutionPlanSha256(payload);
  if (payload.sha256 !== sha256) {
    throw new Error("release execution plan artifact digest is invalid");
  }
  if (
    Object.hasOwn(expected, "coveragePolicy") &&
    payload.coveragePolicy !== expected.coveragePolicy
  ) {
    throw new Error("release coverage policy differs from the expected execution plan");
  }
  if (
    payload.version !== 1 ||
    payload.kind !== "openclaw.full-release-execution-plan" ||
    !/^[1-9][0-9]*$/u.test(String(payload.parentRunId ?? "")) ||
    positiveInteger(payload.parentRunAttempt) === undefined ||
    (Object.hasOwn(payload, "sealParentRunAttempt") &&
      (positiveInteger(payload.sealParentRunAttempt) === undefined ||
        Number(payload.sealParentRunAttempt) <= Number(payload.parentRunAttempt))) ||
    !/^[a-f0-9]{40}$/u.test(String(payload.workflowSha ?? "")) ||
    (payload.targetSha !== "" && !/^[a-f0-9]{40}$/u.test(String(payload.targetSha ?? ""))) ||
    (expected.parentRunId !== undefined &&
      String(payload.parentRunId) !== String(expected.parentRunId)) ||
    (expected.sourceParentRunAttempt !== undefined &&
      Number(payload.parentRunAttempt) !== Number(expected.sourceParentRunAttempt)) ||
    (expected.maxParentRunAttempt !== undefined &&
      Number(payload.parentRunAttempt) > Number(expected.maxParentRunAttempt)) ||
    (expected.workflowRef !== undefined && payload.workflowRef !== expected.workflowRef) ||
    (expected.workflowSha !== undefined && payload.workflowSha !== expected.workflowSha) ||
    (expected.releaseProfile !== undefined && payload.releaseProfile !== expected.releaseProfile) ||
    (expected.rerunGroup !== undefined && payload.rerunGroup !== expected.rerunGroup) ||
    (expected.targetSha !== undefined && payload.targetSha !== expected.targetSha) ||
    (shape !== "historical" &&
      expected.repository !== undefined &&
      payload.repository !== expected.repository)
  ) {
    throw new Error("release execution plan artifact binding is invalid");
  }
  const evidenceReuse = normalizedEvidenceReuse(payload.evidenceReuse);
  if (
    !validEvidenceReuseIdentity(
      evidenceReuse,
      payload.targetVersion ??
        evidenceReuse.sourceManifest?.candidateBinding?.package?.version ??
        evidenceReuse.sourceManifest?.validationInputs?.targetVersion,
      (payload.blockers?.length ?? 0) > 0 || (payload.errors?.length ?? 0) > 0,
    )
  ) {
    throw new Error("release execution plan evidence reuse binding is invalid");
  }
  const trustedWorkflow = normalizedTrustedWorkflow(payload.trustedWorkflow);
  const children = validatePlan(payload.children, {
    sourceParentAttempt: shape !== "historical",
  });
  validateExecutionPlanChildBindings(children, payload, expected.qualificationCoverage);
  validateChildReuseBindings(payload);
  const plan = {
    ...payload,
    parentRunAttempt: positiveInteger(payload.parentRunAttempt),
    ...(Object.hasOwn(payload, "sealParentRunAttempt")
      ? { sealParentRunAttempt: positiveInteger(payload.sealParentRunAttempt) }
      : {}),
    parentRunId: String(payload.parentRunId),
    children,
    blockers: normalizeIssues(payload.blockers, "release_blocker"),
    errors: normalizeIssues(payload.errors, "orchestration_error"),
    evidenceReuse,
    gates: Array.isArray(payload.gates) ? payload.gates.map(normalizedGate) : [],
    trustedWorkflow,
    ...(shape !== "historical"
      ? {
          attemptEvidenceVersion: payload.attemptEvidenceVersion,
          repository: String(payload.repository),
          candidateRequest: validateRecordedFullReleaseCandidateRequest(payload.candidateRequest),
          candidate:
            payload.candidate === null
              ? null
              : validateFullReleaseCandidateBinding(payload.candidate),
        }
      : {}),
  };
  if (shape !== "historical") {
    validateCandidatePlanBinding(plan, expected.candidateRequest);
  }
  return { ...plan, sha256 };
}

function normalizeIssue(issue, fallbackKind) {
  return {
    child: boundedString(issue?.child, MAX_LABEL_LENGTH),
    conclusion: boundedString(issue?.conclusion, MAX_LABEL_LENGTH),
    job: boundedString(issue?.job, MAX_LABEL_LENGTH),
    kind: boundedString(issue?.kind, MAX_LABEL_LENGTH) || fallbackKind,
    message: boundedString(issue?.message, MAX_MESSAGE_LENGTH),
    runId: boundedString(issue?.runId, MAX_LABEL_LENGTH),
    url: boundedString(issue?.url, MAX_URL_LENGTH),
  };
}

function normalizeIssues(issues, fallbackKind) {
  return (Array.isArray(issues) ? issues : [])
    .slice(0, MAX_REPORTED_ISSUES)
    .map((issue) => normalizeIssue(issue, fallbackKind));
}

function blockerEvidence(issue) {
  const { message: _message, ...compact } = normalizeIssue(issue, "release_blocker");
  return Object.fromEntries(Object.entries(compact).filter(([, value]) => value));
}

function blockerIndex(issues) {
  return issues.map((issue) => jsonSha256(blockerEvidence(issue))).toSorted();
}

export function terminalPolicyPass(child, targetVersion, targetSha, waiverPolicy, requiredJobs) {
  return terminalChildPass(
    child,
    evaluateReleaseChildPolicy({ child, targetVersion, targetSha, waiverPolicy, requiredJobs }),
  );
}

function terminalChildPass(child, policy) {
  if (policy.workflowWaived) {
    return true;
  }
  if (child.status !== "completed") {
    return false;
  }
  const permittedConclusion =
    child.conclusion === "success" ||
    (child.conclusion === "failure" && policy.advisoryJobs.some(isFailedJob)) ||
    policy.waivedWorkDidNotPass;
  return (
    permittedConclusion &&
    (child.key !== "stableClientCompatibility" ||
      (child.jobs.filter((job) => job.name === "Verify stable client compatibility").length === 1 &&
        child.jobs.some(
          (job) =>
            job.name === "Verify stable client compatibility" &&
            job.status === "completed" &&
            (job.conclusion === "success" ||
              (job.conclusion === "failure" && policy.waivedJobNames.has(job.name))),
        ))) &&
    child.jobs.every((job) => job.status === "completed" || policy.waivedJobNames.has(job.name)) &&
    policy.advisoryFailureAllowed &&
    policy.blockingJobs.length === 0 &&
    policy.missingRequiredJobs.length === 0
  );
}

export function planReleaseChildRerun({ childKey, jobs }) {
  const { blockingJobs } = evaluateReleaseChildPolicy({ child: { key: childKey, jobs } });
  const failed = blockingJobs.map((job) => job.name).toSorted();
  if (failed.length === 0) {
    throw new Error(`${childKey} has no blocking failed job to rerun`);
  }
  // Plugin packs and their readback evidence are attempt-bound. The planning
  // root owns every pack/verification/seal dependency, so rerun it rather than
  // mixing a retried leaf with packages from the original attempt.
  if (childKey === "artifact:plugin-npm") {
    const root = jobs.filter((job) => job.name === "preview_plugins_npm");
    if (
      root.length !== 1 ||
      root[0].status !== "completed" ||
      !["success", "failure"].includes(root[0].conclusion)
    ) {
      throw new Error("Plugin artifact planning root is missing or ambiguous");
    }
    return { failed, mode: "producer", producer: "preview_plugins_npm" };
  }
  // Receipt publication is best-effort at the workflow boundary. A green child
  // can therefore need only this failed metadata job, never its passing workloads.
  if (failed.length === 1 && failed[0] === FULL_RELEASE_CHILD_EVIDENCE_JOB) {
    return { failed, mode: "receipt", producer: FULL_RELEASE_CHILD_EVIDENCE_JOB };
  }
  // openclaw-npm-preflight.yml seals source evidence after all matrix stages;
  // full-release-artifacts.yml then seals the producer receipt after npm. One
  // worker retry reruns both dependents without rebuilding the prepared package.
  const artifactSeal = "Seal artifact producer receipt";
  if (
    childKey === "artifact:npm" &&
    failed.length === 3 &&
    ["Prepare npm artifacts / Check npm release source", artifactSeal].every((name) =>
      blockingJobs.some((job) => job.name === name && job.conclusion === "failure"),
    )
  ) {
    const worker = failed.find((name) =>
      /^Prepare npm artifacts \/ Check npm source \((?:guards|types|lint-core|lint-extensions|lintformat)\)$/u.test(
        name,
      ),
    );
    if (worker) {
      return { failed, jobName: worker, mode: "single-job" };
    }
  }
  // The artifact seal depends on the entire npm stage. Retrying its one failed
  // leaf also reruns the seal; neither failure is waived or posted separately.
  const npmLeaf = failed.filter((name) => name.startsWith("Prepare npm artifacts / "));
  if (
    childKey === "artifact:npm" &&
    failed.length === 2 &&
    npmLeaf.length === 1 &&
    failed.includes(artifactSeal)
  ) {
    return { failed, jobName: npmLeaf[0], mode: "single-job" };
  }
  if (failed.length !== 1) {
    throw new Error(
      `${childKey} has ${failed.length} blocking failed jobs; refusing a multi-job rerun because GitHub can create persistent duplicate jobs. Start a fresh all-group FRV instead`,
    );
  }
  return { failed, jobName: failed[0], mode: "single-job" };
}

function dispatchBlockers(children) {
  return children.flatMap((child) => {
    if (!child.required || !child.selected) {
      return [];
    }
    const missing =
      !/^[1-9][0-9]*$/u.test(String(child.runId ?? "")) ||
      positiveInteger(child.runAttempt) === undefined;
    if (!missing && (child.source !== "fresh" || child.result === "success")) {
      return [];
    }
    const kind = missing ? "dispatch_missing" : "dispatch_failed";
    return [
      {
        child: child.key,
        conclusion: stringValue(child.result, "missing"),
        job: child.dispatchName || `Dispatch ${child.key}`,
        kind,
        message: missing
          ? `${child.key} required dispatch did not record an exact run ID and attempt`
          : `${child.key} required dispatch ended with ${stringValue(child.result, "missing")}`,
        runId: stringValue(child.runId),
        url: stringValue(child.url),
      },
    ];
  });
}

function releaseState(cancelled, activeRunIds, blockers, errors) {
  const active = activeRunIds.length > 0;
  return (
    (cancelled && active && "cancelled_with_children") ||
    (errors.length > 0 && "orchestration_error") ||
    (blockers.length > 0 && (active ? "blocked_diagnostics_running" : "blocked_complete")) ||
    (active ? "qualifying" : "passed")
  );
}

function releaseChildBlockers(selected, policies) {
  return selected.flatMap((child) => {
    const policy = policies.get(child.key);
    const binding = { child: child.key, runId: child.runId, url: child.url };
    const blockers = policy.blockingJobs.map((job) =>
      Object.assign({}, binding, {
        conclusion: job.conclusion,
        job: job.name,
        kind: "job_failure",
        message: `${child.key} job failed policy`,
        primaryAt: stringValue(
          job.completed_at ?? job.completedAt ?? job.started_at ?? job.startedAt,
        ),
        url: job.html_url ?? job.url ?? child.url,
      }),
    );
    for (const job of policy.missingRequiredJobs) {
      blockers.push({
        ...binding,
        conclusion: "missing",
        job,
        kind: "job_missing",
        message: "Required release job is missing: " + job,
        primaryAt: "",
      });
    }
    if (
      !blockers.length &&
      child.runId &&
      child.runAttempt &&
      child.status === "completed" &&
      !terminalChildPass(child, policy)
    ) {
      blockers.push({
        ...binding,
        conclusion: child.conclusion,
        job: "<workflow>",
        kind: "workflow_failure",
        message: `${child.key} workflow failed release policy`,
        primaryAt: stringValue(child.updatedAt ?? child.createdAt),
      });
    }
    return blockers;
  });
}

function releaseSnapshotPolicies(children, { targetVersion, targetSha, qualificationCoverage }) {
  const requiredJobsByChild = new Map(
    qualificationCoverage?.children.map(({ key, requiredJobs }) => [key, requiredJobs]),
  );
  return new Map(
    children.map((child) => [
      child.key,
      evaluateReleaseChildPolicy({
        child,
        targetVersion,
        targetSha,
        requiredJobs: requiredJobsByChild.get(child.key),
      }),
    ]),
  );
}

export function classifyReleaseSnapshot({
  cancelled = false,
  children,
  extraBlockers = [],
  extraErrors = [],
  localFailures = [],
  targetVersion,
  targetSha,
  qualificationCoverage,
}) {
  const selected = children.filter((child) => child.selected);
  const policies = releaseSnapshotPolicies(selected, {
    targetVersion,
    targetSha,
    qualificationCoverage,
  });
  const active = selected.filter(
    (child) =>
      !policies.get(child.key).workflowWaived &&
      child.runId &&
      child.runAttempt &&
      child.status !== "completed",
  );
  const childErrors = selected.flatMap((child) =>
    (child.errors ?? []).filter((error) => error.kind !== "dispatch_missing"),
  );
  const childBlockers = releaseChildBlockers(selected, policies);
  const rawBlockers = [
    ...localFailures,
    ...extraBlockers,
    ...dispatchBlockers(selected).filter((issue) => !policies.get(issue.child).workflowWaived),
    ...childBlockers,
  ];
  const blockers = normalizeIssues(rawBlockers, "release_blocker");
  const errors = normalizeIssues([...extraErrors, ...childErrors], "orchestration_error");

  const activeRunIds = active.map((child) => String(child.runId)).toSorted();
  const primary = childBlockers
    .filter((issue) => issue.primaryAt)
    .toSorted((left, right) => String(left.primaryAt).localeCompare(String(right.primaryAt), "en"));
  return {
    activeRunIds,
    advisoryJobs: selected.flatMap(releaseChildAdvisories),
    waivers: selected.flatMap((child) =>
      policies
        .get(child.key)
        .waivers.map((waiver) =>
          Object.assign({}, waiver, { runId: child.runId, runAttempt: child.runAttempt }),
        ),
    ),
    blockerCount: rawBlockers.length,
    blockerIndex: blockerIndex(rawBlockers),
    blockers,
    errors,
    firstPrimaryFailure: primary[0] ? blockerEvidence(primary[0]) : null,
    state: releaseState(cancelled, activeRunIds, blockers, errors),
  };
}

function childTiming(child) {
  const started = Date.parse(child.createdAt);
  const updated = Date.parse(child.updatedAt);
  return {
    durationMinutes:
      Number.isFinite(started) && Number.isFinite(updated)
        ? Math.round(((updated - started) / 60_000) * 10) / 10
        : null,
    jobs: child.jobs.map((job) => {
      const startedAt = stringValue(job.started_at ?? job.startedAt);
      const completedAt = stringValue(job.completed_at ?? job.completedAt);
      const jobStarted = Date.parse(startedAt);
      const jobCompleted = Date.parse(completedAt);
      return {
        acceptedRunAttempt: positiveInteger(job.acceptedRunAttempt),
        completedAt,
        ...(job.firstIncompleteStep ? { firstIncompleteStep: job.firstIncompleteStep } : {}),
        conclusion: stringValue(job.conclusion),
        durationMinutes:
          Number.isFinite(jobStarted) && Number.isFinite(jobCompleted)
            ? Math.round(((jobCompleted - jobStarted) / 60_000) * 10) / 10
            : null,
        name: boundedString(job.name, MAX_LABEL_LENGTH),
        startedAt,
        status: stringValue(job.status),
        url: boundedString(job.html_url ?? job.url, MAX_URL_LENGTH),
      };
    }),
  };
}

function normalizedPlanChild(child, options = {}) {
  const normalized = {
    dispatchName: boundedString(child.dispatchName, MAX_LABEL_LENGTH),
    displayTitle: boundedString(child.displayTitle, MAX_LABEL_LENGTH),
    key: boundedString(child.key, MAX_LABEL_LENGTH),
    required: child.required === true,
    result: boundedString(child.result, MAX_LABEL_LENGTH),
    runAttempt: positiveInteger(child.runAttempt) ?? null,
    runId: boundedString(child.runId, MAX_LABEL_LENGTH),
    selected: child.selected === true,
    source: child.source === "reused" ? "reused" : "fresh",
    url: boundedString(child.url, MAX_URL_LENGTH),
    workflow: boundedString(child.workflow, MAX_LABEL_LENGTH),
    workflowRef: boundedString(child.workflowRef, MAX_LABEL_LENGTH),
    workflowSha: boundedString(child.workflowSha, MAX_LABEL_LENGTH),
  };
  return options.sourceParentAttempt === false
    ? normalized
    : {
        ...normalized,
        sourceParentAttempt: positiveInteger(child.sourceParentAttempt) ?? null,
      };
}

export function buildReleaseStateArtifact({
  cancellation = {},
  children,
  decision,
  executionPlan,
  expected,
  mode,
  releaseProfile,
  rerunGroup,
  transport = { status: "certain" },
}) {
  const activeRunIds = (decision.activeRunIds ?? []).map(String);
  if (
    activeRunIds.some((runId) => !/^[1-9][0-9]*$/u.test(runId)) ||
    new Set(activeRunIds).size !== activeRunIds.length ||
    JSON.stringify(activeRunIds) !== JSON.stringify(activeRunIds.toSorted())
  ) {
    throw new Error("release state active run IDs are malformed, duplicated, or unordered");
  }
  const completeBlockerIndex = decision.blockerIndex ?? blockerIndex(decision.blockers ?? []);
  const { deadlineMonotonicMs: _deadline, error: _error, ...transportEvidence } = transport;
  return {
    version: 2,
    kind:
      mode === "decision"
        ? "openclaw.full-release-decision"
        : "openclaw.full-release-diagnostic-drain",
    mode,
    parentRunId: expected.parentRunId,
    parentRunAttempt: expected.parentRunAttempt,
    sourceParentRunAttempt: executionPlan.parentRunAttempt,
    workflowRef: expected.workflowRef,
    workflowSha: expected.workflowSha,
    targetSha: expected.targetSha,
    releaseProfile,
    rerunGroup,
    executionPlanSha256: executionPlan.sha256,
    state: decision.state,
    advisoryJobs: decision.advisoryJobs ?? [],
    waivers: decision.waivers ?? [],
    activeRunIds,
    blockerCount: decision.blockerCount ?? completeBlockerIndex.length,
    blockerIndex: completeBlockerIndex,
    blockers: decision.blockers,
    errors: decision.errors,
    firstPrimaryFailure: decision.firstPrimaryFailure ?? null,
    transport: transportEvidence,
    cancellation: {
      cancelledRunIds: [...(cancellation.cancelledRunIds ?? [])].map(String),
      requested: cancellation.requested === true,
    },
    children: Object.fromEntries(
      children
        .filter((child) => child.selected && child.runId && child.runAttempt)
        .map((child) => [
          child.key,
          {
            compositeJobsSha256: boundedString(child.compositeJobsSha256, MAX_LABEL_LENGTH),
            conclusion: stringValue(child.conclusion),
            dispatchActor: boundedString(child.dispatchActor, MAX_LABEL_LENGTH),
            displayTitle: boundedString(child.displayTitle, MAX_LABEL_LENGTH),
            errors: normalizeIssues(child.errors, "orchestration_error"),
            observedRunAttempts: Array.isArray(child.observedRunAttempts)
              ? child.observedRunAttempts.map((value) => {
                  const attempt = positiveInteger(value);
                  if (attempt === undefined) {
                    throw new Error(`release state child attempt is invalid: ${child.key}`);
                  }
                  return attempt;
                })
              : [],
            plannedRunAttempt: positiveInteger(child.plannedRunAttempt ?? child.runAttempt),
            runAttempt: positiveInteger(child.runAttempt),
            runId: String(child.runId),
            repository: boundedString(child.repository, MAX_LABEL_LENGTH),
            status: stringValue(child.status),
            timing: childTiming(child),
            url: boundedString(child.url, MAX_URL_LENGTH),
            workflow: boundedString(child.workflow, MAX_LABEL_LENGTH),
            workflowRef: boundedString(child.workflowRef, MAX_LABEL_LENGTH),
            workflowSha: boundedString(child.workflowSha, MAX_LABEL_LENGTH),
            triggeringActor: boundedString(child.triggeringActor, MAX_LABEL_LENGTH),
          },
        ]),
    ),
  };
}

function validatePlan(value, options = {}) {
  if (!Array.isArray(value)) {
    throw new Error("release state plan is invalid");
  }
  const keys = new Set();
  return value.map((child) => {
    const normalized = normalizedPlanChild(child, options);
    if (
      !normalized.key ||
      !normalized.workflow ||
      !normalized.displayTitle ||
      !normalized.dispatchName ||
      keys.has(normalized.key) ||
      (normalized.required && !normalized.selected)
    ) {
      throw new Error("release state child plan is invalid");
    }
    keys.add(normalized.key);
    return normalized;
  });
}

function validateExecutionPlanChildBindings(children, payload, expectedCoverage) {
  const buildOnly = payload.rerunGroup === "build-only";
  if (
    buildOnly &&
    (!payload.qualificationCoverage ||
      payload.evidenceReuse?.requested ||
      payload.coveragePolicy !== undefined)
  ) {
    throw new Error("Build-only requires direct admitted qualification, not reused evidence");
  }
  if (payload.qualificationCoverage !== undefined) {
    const coverage = validateQualificationCoverage(payload.qualificationCoverage);
    if (
      expectedCoverage !== undefined &&
      !isDeepStrictEqual(coverage, validateQualificationCoverage(expectedCoverage))
    ) {
      throw new Error("Execution plan differs from independently admitted qualification coverage");
    }
    if (
      payload.attemptEvidenceVersion !== 3 ||
      payload.releaseProfile !== coverage.profile ||
      !["all", "build-only"].includes(payload.rerunGroup) ||
      !payload.sourceAdmission?.qualificationAdmission ||
      !payload.qualificationInputs ||
      typeof payload.qualificationInputs !== "object" ||
      Array.isArray(payload.qualificationInputs) ||
      !isDeepStrictEqual(
        children.map((child) => child.key).toSorted(compareAscii),
        coverage.children.map((child) => child.key).toSorted(compareAscii),
      )
    ) {
      throw new Error("Invalid frozen qualification execution plan binding");
    }
    const reusedRoot = payload.evidenceReuse?.requested
      ? payload.evidenceReuse.sourceManifest
      : undefined;
    const reusedProducer = payload.evidenceReuse?.requested
      ? (payload.evidenceReuse.sourceWorkflow ?? reusedRoot)
      : undefined;
    if (
      reusedRoot?.qualificationCoverage &&
      !isDeepStrictEqual(reusedRoot.qualificationCoverage, coverage)
    ) {
      throw new Error("Reused root qualification coverage differs from the admitted candidate");
    }
    for (const spec of coverage.children) {
      const child = children.find((entry) => entry.key === spec.key);
      // Reuse retains the original producer. Strict validation authenticates
      // either its sealed child evidence or the whole-root changelog delta.
      const producer =
        child.source === "reused"
          ? (payload.childReuse?.[spec.key] ?? reusedProducer ?? payload)
          : payload;
      if (
        (buildOnly
          ? child.required ||
            child.selected ||
            child.runId ||
            child.runAttempt ||
            child.url ||
            child.result !== "skipped" ||
            child.source !== "fresh"
          : !child.required || !child.selected) ||
        child.dispatchName !== spec.dispatchName ||
        child.workflow !== spec.workflow ||
        child.workflowSha !== (producer.sha ?? producer.workflowSha) ||
        (child.source === "fresh" && child.workflowRef !== producer.workflowRef) ||
        (child.source === "fresh" &&
          child.displayTitle !==
            spec.name +
              " full-release-validation-" +
              payload.parentRunId +
              "-" +
              payload.parentRunAttempt +
              spec.suffix)
      ) {
        throw new Error(
          "Frozen qualification child identity or required coverage changed: " + spec.key,
        );
      }
    }
    return;
  }
  if (expectedCoverage !== undefined || payload.qualificationInputs !== undefined) {
    throw new Error("Execution plan omitted admitted frozen qualification coverage");
  }
  const expectedKeys = (payload.attemptEvidenceVersion === 3 ? CHILD_SPECS : UNPHASED_CHILD_SPECS)
    // Older phase-three receipts predate this additive child inventory.
    .filter(
      (spec) =>
        spec.key !== "stableClientCompatibility" ||
        children.some((child) => child.key === spec.key),
    )
    .map((spec) => spec.key)
    .toSorted();
  if (
    JSON.stringify(children.map((child) => child.key).toSorted()) !== JSON.stringify(expectedKeys)
  ) {
    throw new Error("release execution plan child inventory is invalid");
  }
  for (const child of children) {
    const spec = releaseChildSpec(child.key);
    if (child.dispatchName !== spec.dispatchName || child.workflow !== spec.workflow) {
      throw new Error(`release execution plan child identity is invalid: ${child.key}`);
    }
    if (
      payload.coveragePolicy === "npm-beta-v1" &&
      ["productPerformance", "npmTelegram"].includes(child.key) &&
      (child.required ||
        child.selected ||
        child.runId ||
        child.runAttempt ||
        child.url ||
        child.result !== "skipped")
    ) {
      throw new Error("release coverage policy requires unrun confidence children");
    }
    if (
      child.source === "fresh" &&
      (child.displayTitle !==
        `${spec.displayName} full-release-validation-${payload.parentRunId}-${payload.parentRunAttempt}${spec.suffix}` ||
        child.workflowRef !== payload.workflowRef ||
        child.workflowSha !== payload.workflowSha)
    ) {
      throw new Error(`release execution plan child identity is invalid: ${child.key}`);
    }
  }
}

function validateChildReuseBindings(plan) {
  if (plan.childReuse === undefined) {
    return;
  }
  if (
    plan.attemptEvidenceVersion !== 3 ||
    plan.evidenceReuse.requested ||
    !plan.childReuse ||
    typeof plan.childReuse !== "object" ||
    Array.isArray(plan.childReuse)
  ) {
    throw new Error("release child reuse requires an independent phase-three plan");
  }
  for (const [role, selection] of Object.entries(plan.childReuse)) {
    const child = plan.children.find((entry) => entry.key === role);
    const spec = releaseChildSpec(role);
    if (
      !child?.selected ||
      child.source !== "reused" ||
      child.result !== "success" ||
      selection?.role !== role ||
      selection.repository !== plan.repository ||
      selection.targetSha !== plan.targetSha ||
      child.runId !== selection.runId ||
      child.runAttempt !== 1 ||
      child.workflowSha !== selection.workflowSha ||
      child.workflowRef !== selection.workflowRef ||
      child.displayTitle !== selection.displayTitle ||
      child.url !== selection.url ||
      child.sourceParentAttempt !== selection.sourceParentAttempt ||
      !/^[1-9][0-9]*$/u.test(selection.sourceParentRunId) ||
      !Number.isSafeInteger(selection.sourceParentAttempt) ||
      selection.sourceParentAttempt < 1 ||
      child.displayTitle !==
        `${spec.displayName} full-release-validation-${selection.sourceParentRunId}-${selection.sourceParentAttempt}${spec.suffix}` ||
      !Number.isSafeInteger(selection.runAttempt) ||
      selection.runAttempt < 1 ||
      !/^[a-f0-9]{40}$/u.test(selection.workflowSha) ||
      !/^[a-f0-9]{64}$/u.test(selection.receiptSha256) ||
      !selection.inputs ||
      typeof selection.inputs !== "object" ||
      Array.isArray(selection.inputs) ||
      Object.values(selection.inputs).some((value) => typeof value !== "string") ||
      Object.hasOwn(selection.inputs, "dispatch_id")
    ) {
      throw new Error(`release child reuse differs from its immutable plan: ${role}`);
    }
    const targetKey =
      role === "stableClientCompatibility"
        ? "target_sha"
        : role === "npmTelegram"
          ? "harness_ref"
          : role.startsWith("releaseChecks")
            ? "ref"
            : "target_ref";
    if (
      selection.inputs[targetKey] !== plan.targetSha ||
      (role.endsWith("Candidate") && selection.inputs.phase !== "candidate") ||
      (role.endsWith("Independent") && selection.inputs.phase !== "independent") ||
      (selection.inputs.candidate_artifact_json &&
        (!plan.candidate ||
          selection.inputs.candidate_artifact_json !==
            candidateArtifactJsonFromBinding(plan.candidate)))
    ) {
      throw new Error(`release child reuse target or candidate changed: ${role}`);
    }
  }
  if (
    plan.children.some(
      (child) =>
        child.selected && child.source === "reused" && !Object.hasOwn(plan.childReuse, child.key),
    )
  ) {
    throw new Error("release child reuse omitted a selected receipt");
  }
}

function validateTransport(value) {
  const affected = value?.affected;
  if (
    (value?.status === "certain" && Object.keys(value).length !== 1) ||
    (value?.status !== "certain" &&
      (!["uncertain", "expired"].includes(value?.status) ||
        !Array.isArray(affected) ||
        affected.length === 0 ||
        affected.some(
          (entry) =>
            !entry?.child ||
            entry.errorClass !== "transient" ||
            !positiveInteger(entry.runAttempt) ||
            !/^[1-9][0-9]*$/u.test(String(entry.runId)),
        ) ||
        !Number.isFinite(Date.parse(value.startedAt)) ||
        !Number.isFinite(Date.parse(value.deadlineAt))))
  ) {
    throw new Error("release state transport is invalid");
  }
  return value;
}

export function validateReleaseStateArtifact(payload, expected, expectedMode) {
  const expectedValues = expected ?? {};
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("release state artifact is invalid");
  }
  validateRetiredReleaseRetryFields(payload);
  const mode = expectedMode ?? payload.mode;
  const expectedKind =
    mode === "decision"
      ? "openclaw.full-release-decision"
      : "openclaw.full-release-diagnostic-drain";
  if (
    payload.version !== 2 ||
    payload.mode !== mode ||
    payload.kind !== expectedKind ||
    !RELEASE_DECISION_STATE_SET.has(stringValue(payload.state)) ||
    typeof payload.cancellation?.requested !== "boolean" ||
    !Array.isArray(payload.cancellation?.cancelledRunIds) ||
    !/^[a-f0-9]{64}$/u.test(String(payload.executionPlanSha256 ?? "")) ||
    positiveInteger(payload.parentRunAttempt) === undefined ||
    positiveInteger(payload.sourceParentRunAttempt) === undefined ||
    (expectedValues.parentRunId !== undefined &&
      String(payload.parentRunId) !== String(expectedValues.parentRunId)) ||
    (expectedValues.parentRunAttempt !== undefined &&
      Number(payload.parentRunAttempt) !== Number(expectedValues.parentRunAttempt)) ||
    (expectedValues.maxParentRunAttempt !== undefined &&
      Number(payload.parentRunAttempt) > Number(expectedValues.maxParentRunAttempt)) ||
    (expectedValues.workflowRef !== undefined &&
      payload.workflowRef !== expectedValues.workflowRef) ||
    (expectedValues.workflowSha !== undefined &&
      payload.workflowSha !== expectedValues.workflowSha) ||
    (expectedValues.targetSha !== undefined && payload.targetSha !== expectedValues.targetSha) ||
    (expectedValues.releaseProfile !== undefined &&
      payload.releaseProfile !== expectedValues.releaseProfile) ||
    (expectedValues.rerunGroup !== undefined && payload.rerunGroup !== expectedValues.rerunGroup)
  ) {
    throw new Error("release state artifact binding is invalid");
  }
  const executionPlan = expectedValues.executionPlan;
  if (
    executionPlan &&
    (payload.executionPlanSha256 !== executionPlan.sha256 ||
      payload.parentRunId !== executionPlan.parentRunId ||
      payload.sourceParentRunAttempt !== executionPlan.parentRunAttempt ||
      payload.targetSha !== executionPlan.targetSha)
  ) {
    throw new Error("release decision and diagnostic drain execution plans differ");
  }
  const blockers = normalizeIssues(payload.blockers, "release_blocker");
  const errors = normalizeIssues(payload.errors, "orchestration_error");
  const machineFields = ["blockerCount", "blockerIndex", "firstPrimaryFailure", "transport"];
  const machineEvidence = Object.hasOwn(payload, "transport");
  if (machineFields.some((key) => Object.hasOwn(payload, key) !== machineEvidence)) {
    throw new Error("release state machine evidence is incomplete");
  }
  const completeBlockerIndex =
    machineEvidence && Array.isArray(payload.blockerIndex)
      ? payload.blockerIndex.map(String).toSorted()
      : blockerIndex(blockers);
  const firstFailure = machineEvidence ? payload.firstPrimaryFailure : null;
  const transport = machineEvidence
    ? validateTransport(payload.transport)
    : payload.state === "passed"
      ? { status: "certain" }
      : null;
  if (
    (machineEvidence &&
      (!Number.isSafeInteger(payload.blockerCount) ||
        payload.blockerCount < 0 ||
        payload.blockerCount !== completeBlockerIndex.length ||
        completeBlockerIndex.some((value) => !/^[a-f0-9]{64}$/u.test(value)) ||
        JSON.stringify(payload.blockerIndex) !== JSON.stringify(completeBlockerIndex) ||
        (firstFailure !== null &&
          (JSON.stringify(firstFailure) !== JSON.stringify(blockerEvidence(firstFailure)) ||
            !completeBlockerIndex.includes(blockerIndex([firstFailure])[0]))))) ||
    (payload.state === "passed" && transport?.status !== "certain") ||
    (transport?.status === "expired" &&
      !errors.some(({ kind }) => kind === "transport_deadline_exceeded"))
  ) {
    throw new Error("release state machine evidence is invalid");
  }
  if (!Array.isArray(payload.activeRunIds)) {
    throw new Error("release state active run IDs are invalid");
  }
  const activeRunIds = payload.activeRunIds.map(String);
  if (
    activeRunIds.some((runId) => !/^[1-9][0-9]*$/u.test(runId)) ||
    new Set(activeRunIds).size !== activeRunIds.length ||
    JSON.stringify(activeRunIds) !== JSON.stringify(activeRunIds.toSorted())
  ) {
    throw new Error("release state active run IDs are malformed, duplicated, or unordered");
  }
  const children =
    payload.children && typeof payload.children === "object" && !Array.isArray(payload.children)
      ? Object.fromEntries(
          Object.entries(payload.children).map(([key, child]) => {
            if (!child || typeof child !== "object" || Array.isArray(child)) {
              throw new Error(`release state child snapshot is invalid: ${key}`);
            }
            if (!Array.isArray(child.timing?.jobs)) {
              throw new Error(`release state child jobs are invalid: ${key}`);
            }
            const plannedRunAttempt = positiveInteger(child.plannedRunAttempt);
            const runAttempt = positiveInteger(child.runAttempt);
            const observedRunAttempts = Array.isArray(child.observedRunAttempts)
              ? child.observedRunAttempts.map((value) => positiveInteger(value))
              : undefined;
            const expectedRunAttempts =
              plannedRunAttempt === undefined || runAttempt === undefined
                ? []
                : Array.from(
                    { length: runAttempt - plannedRunAttempt + 1 },
                    (_, index) => plannedRunAttempt + index,
                  );
            if (
              (child.compositeJobsSha256 || (observedRunAttempts?.length ?? 0) > 0) &&
              (plannedRunAttempt === undefined ||
                runAttempt === undefined ||
                !observedRunAttempts ||
                observedRunAttempts.some((value) => value === undefined) ||
                JSON.stringify(observedRunAttempts) !== JSON.stringify(expectedRunAttempts))
            ) {
              throw new Error(`release state child attempt evidence is invalid: ${key}`);
            }
            const timingJobs = child.timing.jobs.map((job) => ({
              acceptedRunAttempt: positiveInteger(job?.acceptedRunAttempt),
              completedAt: stringValue(job?.completedAt),
              ...(typeof job?.firstIncompleteStep === "string" && job.firstIncompleteStep
                ? { firstIncompleteStep: job.firstIncompleteStep }
                : {}),
              conclusion: stringValue(job?.conclusion),
              durationMinutes:
                typeof job?.durationMinutes === "number" ? job.durationMinutes : null,
              name: boundedString(job?.name, MAX_LABEL_LENGTH),
              startedAt: stringValue(job?.startedAt),
              status: stringValue(job?.status),
              url: boundedString(job?.url, MAX_URL_LENGTH),
            }));
            const jobNames = timingJobs.map((job) => job.name);
            const canonicalJobNames = timingJobs
              .toSorted(compareReleaseJobsByName)
              .map((job) => job.name);
            if (
              child.compositeJobsSha256 &&
              (timingJobs.length === 0 ||
                timingJobs.some(
                  (job) =>
                    !job.name ||
                    job.acceptedRunAttempt === undefined ||
                    job.acceptedRunAttempt < plannedRunAttempt ||
                    job.acceptedRunAttempt > runAttempt,
                ) ||
                new Set(jobNames).size !== jobNames.length ||
                JSON.stringify(jobNames) !== JSON.stringify(canonicalJobNames))
            ) {
              throw new Error(`release state child composite jobs are invalid: ${key}`);
            }
            return [
              key,
              {
                compositeJobsSha256: boundedString(child.compositeJobsSha256, MAX_LABEL_LENGTH),
                conclusion: stringValue(child.conclusion),
                dispatchActor: boundedString(child.dispatchActor, MAX_LABEL_LENGTH),
                displayTitle: boundedString(child.displayTitle, MAX_LABEL_LENGTH),
                errors: normalizeIssues(child.errors, "orchestration_error"),
                observedRunAttempts: observedRunAttempts ?? [],
                plannedRunAttempt,
                runAttempt,
                runId: String(child.runId ?? ""),
                repository: boundedString(child.repository, MAX_LABEL_LENGTH),
                status: stringValue(child.status),
                timing: {
                  durationMinutes:
                    typeof child.timing?.durationMinutes === "number"
                      ? child.timing.durationMinutes
                      : null,
                  jobs: timingJobs,
                },
                url: boundedString(child.url, MAX_URL_LENGTH),
                workflow: boundedString(child.workflow, MAX_LABEL_LENGTH),
                workflowRef: boundedString(child.workflowRef, MAX_LABEL_LENGTH),
                workflowSha: boundedString(child.workflowSha, MAX_LABEL_LENGTH),
                triggeringActor: boundedString(child.triggeringActor, MAX_LABEL_LENGTH),
              },
            ];
          }),
        )
      : {};
  return {
    ...payload,
    activeRunIds,
    advisoryJobs: validateReleaseAdvisoryJobs(
      payload.advisoryJobs,
      Object.entries(children).flatMap(([key, child]) =>
        releaseChildAdvisories({ ...child, key, jobs: child.timing.jobs }),
      ),
    ),
    waivers: payload.waivers ?? [],
    blockerCount: machineEvidence ? payload.blockerCount : null,
    blockerIndex: completeBlockerIndex,
    blockers,
    children,
    errors,
    firstPrimaryFailure: firstFailure,
    parentRunAttempt: positiveInteger(payload.parentRunAttempt),
    sourceParentRunAttempt: positiveInteger(payload.sourceParentRunAttempt),
    transport,
  };
}

export function releasePlanGateFailures(gates) {
  return gates
    .filter((gate) => gate.required && gate.result !== "success")
    .map((gate) => ({
      child: "<parent>",
      conclusion: stringValue(gate.result, "missing"),
      job: stringValue(gate.name, "parent gate"),
      kind: "parent_gate_failure",
      message: `${stringValue(gate.name, "parent gate")} did not succeed`,
    }));
}

function releaseStateChildEvidence(child) {
  return sortJsonValueKeys({
    ...releaseManifestChildEvidence(child),
    conclusion: child.conclusion,
    status: child.status,
    workflow: child.workflow,
    workflowRef: child.workflowRef,
    workflowSha: child.workflowSha,
  });
}

function effectiveStateGates(executionPlan, expected) {
  if (expected.effectiveGates === undefined) {
    return executionPlan.gates;
  }
  const effectiveGates = Array.isArray(expected.effectiveGates)
    ? expected.effectiveGates.map(normalizedGate)
    : [];
  if (
    effectiveGates.length !== executionPlan.gates.length ||
    effectiveGates.some(
      (gate, index) =>
        gate.name !== executionPlan.gates[index]?.name ||
        gate.required !== executionPlan.gates[index]?.required,
    )
  ) {
    throw new Error("effective release gates differ from the immutable execution plan");
  }
  return effectiveGates;
}

function verifyStateStructure(state, executionPlan, label, effectiveGates) {
  const selected = executionPlan.children.filter((entry) => entry.selected);
  const expectedKeys = selected
    .filter((child) => child.runId && child.runAttempt)
    .map((child) => child.key)
    .toSorted();
  if (JSON.stringify(Object.keys(state.children).toSorted()) !== JSON.stringify(expectedKeys)) {
    throw new Error(`${label} child set differs from the immutable execution plan`);
  }
  const snapshots = selected.map((child) => {
    if (!child.runId || !child.runAttempt) {
      // No child evidence exists; re-evaluate the sealed dispatch slot.
      return Object.assign({}, child, { jobs: [], status: "missing" });
    }
    const snapshot = state.children[child.key];
    if (
      !snapshot ||
      snapshot.runId !== child.runId ||
      snapshot.plannedRunAttempt !== child.runAttempt ||
      snapshot.runAttempt < child.runAttempt ||
      snapshot.displayTitle !== child.displayTitle ||
      snapshot.workflow !== child.workflow ||
      snapshot.workflowRef !== child.workflowRef ||
      snapshot.workflowSha !== child.workflowSha
    ) {
      throw new Error(`${label} child provenance differs from the immutable plan: ${child.key}`);
    }
    if (executionPlan.attemptEvidenceVersion !== undefined) {
      if (
        snapshot.dispatchActor !== "github-actions[bot]" ||
        !snapshot.triggeringActor ||
        !snapshot.repository
      ) {
        throw new Error(`${label} child rerun provenance is invalid: ${child.key}`);
      }
      const expectedAttempts = Array.from(
        { length: snapshot.runAttempt - child.runAttempt + 1 },
        (_, index) => child.runAttempt + index,
      );
      if (JSON.stringify(snapshot.observedRunAttempts) !== JSON.stringify(expectedAttempts)) {
        throw new Error(`${label} child attempt evidence is gapped: ${child.key}`);
      }
      const composite = {
        effectiveRunAttempt: snapshot.runAttempt,
        jobs: snapshot.timing.jobs.map((job) => {
          const acceptedRunAttempt = positiveInteger(job.acceptedRunAttempt);
          if (
            acceptedRunAttempt === undefined ||
            acceptedRunAttempt < child.runAttempt ||
            acceptedRunAttempt > snapshot.runAttempt
          ) {
            throw new Error(`${label} child job attempt is invalid: ${child.key}`);
          }
          return {
            acceptedRunAttempt,
            completedAt: job.completedAt,
            ...(job.firstIncompleteStep ? { firstIncompleteStep: job.firstIncompleteStep } : {}),
            conclusion: job.conclusion,
            name: job.name,
            startedAt: job.startedAt,
            status: job.status,
            url: job.url,
          };
        }),
        plannedRunAttempt: child.runAttempt,
      };
      if (
        snapshot.compositeJobsSha256 !== releaseCompositeJobsSha256(composite) ||
        new Set(composite.jobs.map((job) => job.name)).size !== composite.jobs.length
      ) {
        throw new Error(`${label} child composite job evidence is invalid: ${child.key}`);
      }
    }
    return Object.assign({}, child, snapshot, {
      jobs: snapshot.timing.jobs.map((job) => ({
        acceptedRunAttempt: job.acceptedRunAttempt,
        conclusion: job.conclusion,
        firstIncompleteStep: job.firstIncompleteStep,
        html_url: job.url,
        name: job.name,
        status: job.status,
        url: job.url,
      })),
    });
  });
  const { cancelledRunIds, requested } = state.cancellation;
  const affectedRunIds = new Set(affectedActiveRunIds(snapshots, state.blockers));
  if (
    (requested &&
      !state.errors.some(
        ({ child, kind }) => child === "<collector>" && kind === "collector_cancelled",
      )) ||
    new Set(cancelledRunIds).size !== cancelledRunIds.length ||
    cancelledRunIds.some((runId) => !/^[1-9][0-9]*$/u.test(runId) || !affectedRunIds.has(runId))
  ) {
    throw new Error(`${label} cancellation differs from exact child state`);
  }
  const baseline = classifyReleaseSnapshot({
    children: snapshots,
    extraBlockers: executionPlan.blockers,
    extraErrors: executionPlan.errors,
    localFailures: releasePlanGateFailures(effectiveGates),
    targetVersion: executionPlan.targetVersion,
    targetSha: executionPlan.targetSha,
    qualificationCoverage: executionPlan.qualificationCoverage,
  });
  if (!isDeepStrictEqual(state.waivers, baseline.waivers)) {
    throw new Error(`${label} waivers differ from checked-in release tooling policy`);
  }
  if (JSON.stringify(state.activeRunIds) !== JSON.stringify(baseline.activeRunIds)) {
    throw new Error(`${label} activeRunIds differs from canonical release policy`);
  }
  const snapshotsByKey = new Map(snapshots.map((snapshot) => [snapshot.key, snapshot]));
  if (
    state.transport?.affected?.some(({ child, runAttempt, runId }) => {
      const snapshot = snapshotsByKey.get(child);
      return snapshot?.runId !== runId || snapshot.runAttempt !== runAttempt;
    })
  ) {
    throw new Error(`${label} transport provenance differs from exact child state`);
  }
  for (const key of ["blockers", "errors"]) {
    const indexed = key === "blockers" && state.blockerCount !== null;
    const claimed = new Set(
      (indexed ? state.blockerIndex : state[key]).map((issue) => JSON.stringify(issue)),
    );
    const required = indexed ? baseline.blockerIndex : baseline[key];
    if (required.some((issue) => !claimed.has(JSON.stringify(issue)))) {
      throw new Error(`${label} omits baseline ${key}`);
    }
  }
  if (releaseState(requested, state.activeRunIds, state.blockers, state.errors) !== state.state) {
    throw new Error(`${label} state differs from canonical release policy`);
  }
}

function acceptedJobBlockerAttempt(state, blocker) {
  const child = state.children[blocker.child];
  if (blocker.kind !== "job_failure" || !child || child.runId !== blocker.runId) {
    return undefined;
  }
  return child.timing.jobs.find(
    (job) =>
      job.name === blocker.job &&
      job.url === blocker.url &&
      job.conclusion === blocker.conclusion &&
      job.status === "completed",
  )?.acceptedRunAttempt;
}

function verifyStateTransition(decision, drain, executionPlan) {
  const reuseRecovery =
    ["blocked_complete", "blocked_diagnostics_running"].includes(decision.state) &&
    drain.state === "passed" &&
    decision.errors.length === 0 &&
    decision.blockers.length > 0 &&
    decision.blockers.every(
      ({ child, kind }) =>
        child === "<evidence>" && ["reused_evidence_invalid", "provenance_mismatch"].includes(kind),
    );
  if (
    drain.transport?.status === "uncertain" ||
    ["qualifying", "blocked_diagnostics_running"].includes(drain.state) ||
    decision.state === "qualifying" ||
    (decision.state === "passed" && drain.state === "blocked_complete") ||
    (decision.state.startsWith("blocked_") && drain.state === "passed" && !reuseRecovery)
  ) {
    throw new Error(
      "release decision and diagnostic drain transition is invalid: " +
        `decision(parentRunAttempt=${decision.parentRunAttempt}, state=${decision.state}), ` +
        `drain(parentRunAttempt=${drain.parentRunAttempt}, state=${drain.state}); ` +
        `executionPlan(originalParentRunAttempt=${executionPlan.parentRunAttempt}, sha256=${executionPlan.sha256}); ` +
        "compatible collector evidence for the same execution plan is required",
    );
  }
  if (decision.state.startsWith("blocked_") && drain.state === "blocked_complete") {
    // Display rows are capped and can shift as earlier-sorted jobs finish. The
    // complete index owns retention; child evidence owns permitted replacements.
    const transitionBlockers = (state) => {
      const children = Object.entries(state.children).map(([key, child]) =>
        Object.assign({}, child, { key, jobs: child.timing.jobs }),
      );
      return [
        ...state.blockers,
        ...releaseChildBlockers(children, releaseSnapshotPolicies(children, executionPlan)).map(
          (issue) => normalizeIssue(issue, "release_blocker"),
        ),
      ];
    };
    const previous = new Map(
      transitionBlockers(decision).map((blocker) => [blockerIndex([blocker])[0], blocker]),
    );
    const current = transitionBlockers(drain);
    const currentIndex = new Set(drain.blockerIndex);
    const inconsistentDisplay = [decision, drain].some(
      (state) =>
        state.blockerCount !== null &&
        blockerIndex(state.blockers).some((hash) => !state.blockerIndex.includes(hash)),
    );
    if (
      inconsistentDisplay ||
      !decision.blockerIndex.every((hash) => {
        if (currentIndex.has(hash)) {
          return true;
        }
        const blocker = previous.get(hash);
        return (
          blocker &&
          current.some(
            (candidate) =>
              // A verified newer attempt can replace a job URL while retaining
              // the same blocker. Both URLs belong to accepted job evidence.
              (executionPlan.attemptEvidenceVersion !== undefined &&
                JSON.stringify({ ...candidate, url: blocker.url }) === JSON.stringify(blocker) &&
                acceptedJobBlockerAttempt(drain, candidate) >
                  acceptedJobBlockerAttempt(decision, blocker)) ||
              (blocker.kind === "workflow_failure" &&
                candidate.kind === "job_failure" &&
                ["child", "runId"].every((key) => candidate[key] === blocker[key])),
          )
        );
      })
    ) {
      throw new Error("diagnostic drain changed or removed a release decision blocker");
    }
  }
}

function verifyReleaseStatePair(planPayload, decisionPayload, drainPayload, expected = {}) {
  const executionPlan = validateReleaseExecutionPlanArtifact(planPayload, expected);
  const stateExpected = { ...expected, executionPlan };
  const decision = validateReleaseStateArtifact(decisionPayload, stateExpected, "decision");
  const drain = validateReleaseStateArtifact(drainPayload, stateExpected, "drain");
  if (
    decision.executionPlanSha256 !== executionPlan.sha256 ||
    drain.executionPlanSha256 !== executionPlan.sha256 ||
    decision.sourceParentRunAttempt !== executionPlan.parentRunAttempt ||
    drain.sourceParentRunAttempt !== executionPlan.parentRunAttempt
  ) {
    throw new Error("release decision and diagnostic drain execution plans differ");
  }
  const effectiveGates = effectiveStateGates(executionPlan, expected);
  verifyStateStructure(decision, executionPlan, "release decision", effectiveGates);
  verifyStateStructure(drain, executionPlan, "diagnostic drain", effectiveGates);
  verifyStateTransition(decision, drain, executionPlan);
  return {
    decision,
    drain,
    executionPlan,
    sourceAttempts: {
      decision: decision.parentRunAttempt,
      drain: drain.parentRunAttempt,
      executionPlan: executionPlan.parentRunAttempt,
    },
  };
}

export function verifyReleaseStateArtifacts(plan, decision, drain, expected = {}) {
  const verified = verifyReleaseStatePair(plan, decision, drain, expected);
  if (verified.decision.state !== "passed" || verified.drain.state !== "passed") {
    const outcome = verified.drain.state === "passed" ? verified.decision : verified.drain;
    throw new Error(formatReleaseStateOutcome(outcome));
  }
  for (const child of verified.executionPlan.children.filter(
    (entry) => entry.selected && entry.runId && entry.runAttempt,
  )) {
    if (
      JSON.stringify(releaseStateChildEvidence(verified.decision.children[child.key])) !==
      JSON.stringify(releaseStateChildEvidence(verified.drain.children[child.key]))
    ) {
      throw new Error(`release decision and diagnostic drain child evidence differ: ${child.key}`);
    }
  }
  return verified;
}

function newestStateCandidate(candidates, mode, runId, expected) {
  const prefix = mode === "decision" ? "full-release-decision" : "full-release-diagnostics";
  const pattern = new RegExp(`^${prefix}-${runId}-([1-9][0-9]*)$`, "u");
  const maxParentRunAttempt = Number(expected.maxParentRunAttempt ?? Number.POSITIVE_INFINITY);
  const sorted = candidates
    .map((candidate) => {
      const match = pattern.exec(String(candidate.name ?? ""));
      return match ? { ...candidate, attempt: Number(match[1]) } : undefined;
    })
    .filter(Boolean)
    .filter((candidate) => candidate.attempt <= maxParentRunAttempt)
    .toSorted((left, right) => right.attempt - left.attempt);
  const newest = sorted[0];
  if (!newest) {
    throw new Error(`no ${mode} artifact exists at or before the current parent attempt`);
  }
  const payload = validateReleaseStateArtifact(newest.payload, expected, mode);
  if (payload.parentRunAttempt !== newest.attempt) {
    throw new Error(`${mode} artifact name and source attempt differ`);
  }
  return payload;
}

export function selectReleaseStateArtifacts(
  executionPlanPayload,
  decisionCandidates,
  drainCandidates,
  expected = {},
) {
  const executionPlan = validateReleaseExecutionPlanArtifact(executionPlanPayload, expected);
  const selectionExpected = {
    ...expected,
    executionPlan,
    parentRunAttempt: undefined,
  };
  const decision = newestStateCandidate(
    decisionCandidates,
    "decision",
    executionPlan.parentRunId,
    selectionExpected,
  );
  const drain = newestStateCandidate(
    drainCandidates,
    "drain",
    executionPlan.parentRunId,
    selectionExpected,
  );
  return verifyReleaseStatePair(executionPlan, decision, drain, selectionExpected);
}

function issueSummary(prefix, issue) {
  const label =
    issue.job || issue.message || issue.child || issue.kind || `${prefix.toLowerCase()} detail`;
  const result = issue.conclusion ? ` (${issue.conclusion})` : "";
  const url = issue.url ? ` ${issue.url}` : "";
  return `- ${prefix}: ${label}${result}${url}`;
}

function releaseStateDetailLines(payload, maxItems = MAX_SUMMARY_ISSUES) {
  const normalizedMax = Math.max(1, Math.min(maxItems || MAX_SUMMARY_ISSUES, 10));
  const lines = [];
  for (const blocker of payload.blockers.slice(0, normalizedMax)) {
    lines.push(issueSummary("Blocker", blocker));
  }
  for (const error of payload.errors.slice(0, normalizedMax)) {
    lines.push(issueSummary("Collector error", error));
  }
  for (const advisory of payload.advisoryJobs ?? []) {
    lines.push(issueSummary(`Advisory [${advisory.class}]`, advisory));
  }
  for (const waiver of payload.waivers ?? []) {
    lines.push(
      `- Waived (not a test pass): ${waiver.childRole} / ${waiver.jobName ?? "whole child"}; ${waiver.reason}`,
    );
  }
  const omitted =
    Math.max(0, payload.blockers.length - normalizedMax) +
    Math.max(0, payload.errors.length - normalizedMax);
  if (omitted > 0) {
    lines.push(`- ${omitted} additional blocker/error item(s) omitted`);
  }
  return lines;
}

export function formatReleaseStateOutcome(payload, { observedDrainStatus } = {}) {
  const label =
    observedDrainStatus === undefined
      ? "Full Release Validation state"
      : "Release Decision snapshot";
  const lines = [`${label}: ${payload.state}`];
  lines.push(...releaseStateDetailLines(payload));
  if (
    payload.state === "blocked_diagnostics_running" &&
    (observedDrainStatus === undefined || observedDrainStatus === "in_progress")
  ) {
    lines.push(
      "Diagnostic Drain is still collecting terminal evidence; diagnose now, retry later.",
    );
  } else if (payload.state === "orchestration_error") {
    lines.push("Recover the collector against the same exact child runs; do not redispatch tests.");
  } else if (payload.state === "cancelled_with_children") {
    lines.push("The collector stopped while exact child runs remained active.");
  }
  return lines.join("\n");
}

export function affectedActiveRunIds(children, blockers, cancelledRunIds = new Set()) {
  const affected = new Set(
    blockers.map((blocker) => String(blocker.runId ?? "")).filter((runId) => runId),
  );
  return children
    .filter(
      (child) =>
        child.source !== "reused" &&
        child.status !== "completed" &&
        affected.has(String(child.runId)) &&
        !cancelledRunIds.has(String(child.runId)),
    )
    .map((child) => String(child.runId));
}

export function resolveAdmittedQualificationScope(admission) {
  const input = admission.request.inputs;
  const releaseProfile = input.release_profile;
  const runReleaseSoak =
    input.run_release_soak === "true" || ["stable", "full"].includes(releaseProfile);
  return {
    releaseProfile,
    runReleaseSoak,
    ...resolveReleaseQualificationScope({
      releaseProfile,
      runReleaseSoak,
      rerunGroup: input.rerun_group,
      targetVersion: admission.baselinePolicy.candidateVersion,
      targetContextRef: input.target_context_ref || input.ref,
      crossOsSuiteFilter: input.cross_os_suite_filter,
      skipPackageTelegramE2e: input.skip_package_telegram_e2e,
    }),
  };
}

function normalCiAndroidOverride(parentWorkflowSource, ciReleaseScope) {
  const blocks = [...(parentWorkflowSource ?? "").matchAll(/^ +ci\)\r?\n([\s\S]*?)^ +;; *$/gmu)];
  const lines = blocks[0]?.[1]
    .trim()
    .split(/\r?\n/u)
    .map((line) => line.trim());
  const dispatch = 'dispatch_child ci.yml "$dispatch_run_name" "${args[@]}"';
  const argsPrefix = 'args=(-f target_ref="$TARGET_SHA" -f release_scope="$ci_release_scope"';
  const argsSuffix = ' -f dispatch_id="$dispatch_id")';
  const args = lines?.filter((line) => line.startsWith("args=("));
  if (blocks.length !== 1 || lines?.at(-1) !== dispatch || args?.length !== 1) {
    throw new Error("Unrecognized frozen Normal CI dispatch");
  }
  const androidLines = lines.filter((line) => line.includes("include_android"));
  if (args[0] === argsPrefix + argsSuffix && androidLines.length === 0) {
    return undefined; // Gateway FRV omitted this input; use frozen ci.yml's default.
  }
  const legacyArgs = argsPrefix + ' -f include_android="$include_android"' + argsSuffix;
  if (
    args[0] === legacyArgs &&
    isDeepStrictEqual(androidLines, [
      "include_android=true",
      'if [[ "$ci_release_scope" == "npm-beta" || "$ci_release_scope" == "npm-stable" ]]; then include_android=false; fi',
      legacyArgs,
    ])
  ) {
    return ciReleaseScope !== "npm-beta" && ciReleaseScope !== "npm-stable";
  }
  throw new Error("Unrecognized frozen Normal CI Android dispatch");
}

// Derive operands from the independently admitted request, not caller-supplied
// receipt.inputs. The immutable Q workflow supplies all unsupplied defaults.
export function qualificationChildDispatchInputs(
  role,
  admission,
  binding,
  workflowSource,
  parentWorkflowSource,
) {
  const input = admission.request.inputs;
  const lane = JSON.parse(input.trusted_workflow_json).laneInputs ?? {};
  const target = admission.request.candidateSha;
  const context = input.target_context_ref || "";
  const scope = resolveAdmittedQualificationScope(admission);
  const args = [];
  const add = (key, value) => args.push("-f", key + "=" + String(value));
  const optional = (key, value) => {
    if (value) {
      add(key, value);
    }
  };
  if (role === "normalCi") {
    add("target_ref", target);
    add("release_scope", scope.ciReleaseScope);
    const android = normalCiAndroidOverride(parentWorkflowSource, scope.ciReleaseScope);
    if (android !== undefined) {
      add("include_android", android);
    }
    const ref = (context || input.ref).replace(/^refs\/(?:heads|tags)\//u, "");
    if (/^v[0-9]{4}\.[0-9]+\.[0-9]+(?:-beta\.[0-9]+|-[1-9][0-9]*)?$/u.test(ref)) {
      add("historical_target_tag", ref);
    } else if (
      /^(?:release\/[0-9]{4}\.[0-9]+\.[0-9]+(?:-[1-9][0-9]*)?|extended-stable\/[0-9]{4}\.[0-9]+\.33)$/u.test(
        ref,
      )
    ) {
      add("target_context_ref", ref);
    }
  } else if (role === "stableClientCompatibility") {
    add("target_sha", target);
    return releaseChildDispatchInputs(workflowSource, args);
  } else if (role === "productPerformance") {
    add("target_ref", target);
    add("profile", "release");
    add("repeat", 3);
    add("deep_profile", false);
    add("live_openai_candidate", false);
    add("fail_on_regression", scope.releaseProfile !== "beta");
    add("publish_reports", false);
    return releaseChildDispatchInputs(workflowSource, args);
  } else {
    const phase = role.endsWith("Independent") ? "independent" : "candidate";
    if (role.startsWith("pluginPrerelease")) {
      add("target_ref", target);
      add("expected_sha", target);
      add("full_release_validation", true);
      add("phase", phase);
      add("node_test_exclude_patterns_json", input.plugin_prerelease_node_exclude_patterns_json);
      add(
        "extension_test_exclude_patterns_json",
        lane.extension_test_exclude_patterns_json ?? "[]",
      );
    } else {
      add("ref", target);
      add("expected_sha", target);
      add("provider", input.provider);
      add("mode", input.mode);
      add("release_profile", scope.releaseProfile);
      add("run_release_soak", scope.runReleaseSoak);
      add("fail_fast", input.fail_fast);
      add("phase", phase);
      add("allow_unreleased_changelog", input.allow_unreleased_changelog);
      add("skip_package_telegram_e2e", scope.skipPackageTelegramE2e);
      add("rerun_group", "all");
      for (const key of [
        "live_suite_filter",
        "cross_os_suite_filter",
        "release_package_spec",
        "package_acceptance_package_spec",
        "codex_plugin_spec",
      ]) {
        optional(key, input[key]);
      }
    }
    optional("target_context_ref", context);
    if (phase === "candidate") {
      add("candidate_artifact_json", candidateArtifactJsonFromBinding(binding));
    }
  }
  optional("qualification_baselines_json", lane.qualification_baselines_json);
  return releaseChildDispatchInputs(workflowSource, args);
}
