#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  classifyReleaseTrain,
  parseReleaseVersion,
  validateRetiredLineReason,
} from "./lib/release-version.mjs";
import { decodePluginSdkApiArtifact } from "./plugin-sdk-api-release-evidence.mjs";

const SUPPORTED_DIST_TAGS = new Set(["beta", "latest", "extended-stable"]);

export function parseExtendedStableGuardBypass(value = "") {
  if (value === "" || value === "false") {
    return false;
  }
  if (value === "true") {
    return true;
  }
  throw new Error(`BYPASS_EXTENDED_STABLE_GUARD must be "true" or "false"; got "${value}".`);
}

function requireExtendedStableBypassTag(npmDistTag, bypassExtendedStableGuard) {
  if (bypassExtendedStableGuard && npmDistTag !== "extended-stable") {
    throw new Error(
      "BYPASS_EXTENDED_STABLE_GUARD may only be used with the extended-stable npm dist-tag.",
    );
  }
}

export function validateNpmPublishBoundary(
  packageVersion,
  npmDistTag,
  { bypassExtendedStableGuard = false } = {},
) {
  if (npmDistTag === "alpha" || parseReleaseVersion(packageVersion)?.channel === "alpha") {
    throw new Error("Alpha releases are retired; use a beta prerelease instead.");
  }
  if (!SUPPORTED_DIST_TAGS.has(npmDistTag)) {
    throw new Error(`Unsupported npm dist-tag "${npmDistTag}".`);
  }
  requireExtendedStableBypassTag(npmDistTag, bypassExtendedStableGuard);
  const parsed = parseReleaseVersion(packageVersion);
  if (parsed === null) {
    throw new Error(`Unsupported release version "${packageVersion}".`);
  }
  const releaseTrain = classifyReleaseTrain(parsed);

  if (releaseTrain === "beta") {
    if (npmDistTag !== "beta") {
      throw new Error("Beta prereleases must publish to the beta npm dist-tag.");
    }
    return parsed;
  }

  if (npmDistTag === "extended-stable") {
    if (parsed.correctionNumber !== undefined) {
      throw new Error("Extended-stable npm publication does not allow correction suffixes.");
    }
    if (!bypassExtendedStableGuard && releaseTrain !== "extended-stable") {
      throw new Error("Extended-stable npm publication requires release patch 33 or above.");
    }
    return parsed;
  }
  if (
    releaseTrain === "extended-stable" ||
    releaseTrain === "unsupported-extended-stable-correction"
  ) {
    throw new Error(
      `Final or correction release patch 33 and above must publish to the extended-stable npm dist-tag; got ${npmDistTag}.`,
    );
  }
  return parsed;
}

export function resolveNpmPreflightSdkSelectors(packageVersion, npmDistTag) {
  if (npmDistTag === "alpha" || parseReleaseVersion(packageVersion)?.channel === "alpha") {
    throw new Error("Alpha releases are retired; use a beta prerelease instead.");
  }
  const parsed = parseReleaseVersion(packageVersion);
  return parsed &&
    classifyReleaseTrain(parsed) === "stable" &&
    ["beta", "latest"].includes(npmDistTag)
    ? ["beta", "latest"]
    : [npmDistTag];
}

export function validateNpmPreflightDistTag({ manifest, npmDistTag }) {
  if (
    npmDistTag === "alpha" ||
    manifest?.npmDistTag === "alpha" ||
    parseReleaseVersion(manifest?.packageVersion ?? "")?.channel === "alpha"
  ) {
    throw new Error("Alpha releases are retired; use a beta prerelease instead.");
  }
  if (SUPPORTED_DIST_TAGS.has(npmDistTag) && manifest?.npmDistTag === npmDistTag) {
    return;
  }
  // Only the qualified package format proves both regular-release predecessors.
  // Historical receipts and prerelease/extended-stable packages retain exact channels.
  const pluginSdkApi = decodePluginSdkApiArtifact(manifest?.pluginSdkApi);
  const selectors = pluginSdkApi?.selectors;
  if (
    manifest?.version === 3 &&
    typeof manifest.packageVersion === "string" &&
    resolveNpmPreflightSdkSelectors(manifest.packageVersion, manifest.npmDistTag).length === 2 &&
    ["beta", "latest"].includes(npmDistTag) &&
    [
      "openclaw.plugin-sdk-api-release-evidence-set/v1",
      "openclaw.plugin-sdk-api-release-evidence-set/v2",
    ].includes(pluginSdkApi?.schema) &&
    selectors &&
    Object.keys(selectors).length === 2 &&
    ["beta", "latest"].every(
      (selector) => selectors[selector]?.schema === "openclaw.plugin-sdk-api-release-evidence/v1",
    )
  ) {
    return;
  }
  throw new Error(
    `npm preflight dist-tag mismatch: expected ${npmDistTag}, got ${manifest?.npmDistTag}`,
  );
}

export function validateExtendedStableNpmReleaseRequest(request) {
  if (
    request.npmDistTag === "alpha" ||
    request.releaseTag?.includes("-alpha.") ||
    parseReleaseVersion(request.packageVersion ?? "")?.channel === "alpha" ||
    request.npmWorkflowRef?.includes("tideclaw/alpha/")
  ) {
    throw new Error("Alpha releases are retired; use a beta prerelease instead.");
  }
  const bypassExtendedStableGuard = request.bypassExtendedStableGuard ?? false;
  requireExtendedStableBypassTag(request.npmDistTag, bypassExtendedStableGuard);
  const shaPreflight =
    request.preflightOnly === true && /^[0-9a-f]{40}$/iu.test(request.releaseTag);
  if (shaPreflight) {
    if (!/^[0-9a-f]{40}$/iu.test(request.checkoutSha)) {
      throw new Error("Validation-only SHA preflight requires the full checked-out commit SHA.");
    }
    if (request.releaseTag.toLowerCase() !== request.checkoutSha.toLowerCase()) {
      throw new Error("Validation-only SHA must match the checked-out commit exactly.");
    }
  }
  const effectiveReleaseTag = shaPreflight ? `v${request.packageVersion}` : request.releaseTag;
  const taggedVersion = effectiveReleaseTag.startsWith("v")
    ? parseReleaseVersion(effectiveReleaseTag.slice(1))
    : null;

  if (request.npmDistTag !== "extended-stable") {
    if (taggedVersion !== null) {
      validateNpmPublishBoundary(taggedVersion.version, request.npmDistTag, {
        bypassExtendedStableGuard,
      });
    } else if (!SUPPORTED_DIST_TAGS.has(request.npmDistTag)) {
      throw new Error(`Unsupported npm dist-tag "${request.npmDistTag}".`);
    }
    return { extendedStable: false };
  }

  if (
    taggedVersion === null ||
    effectiveReleaseTag !== `v${taggedVersion.version}` ||
    taggedVersion.channel !== "stable"
  ) {
    throw new Error(
      "Extended-stable npm publication requires an exact final vYYYY.M.P release tag.",
    );
  }
  validateNpmPublishBoundary(taggedVersion.version, request.npmDistTag, {
    bypassExtendedStableGuard,
  });

  const releaseVersion = taggedVersion.version;
  const extendedStableBranch = `extended-stable/${taggedVersion.year}.${taggedVersion.month}.33`;
  if (request.packageVersion !== releaseVersion) {
    throw new Error(
      `Extended-stable npm package version mismatch: expected ${releaseVersion}, got ${request.packageVersion}.`,
    );
  }

  if (!shaPreflight) {
    const expectedWorkflowRef = `refs/heads/${extendedStableBranch}`;
    if (request.npmWorkflowRef !== expectedWorkflowRef) {
      throw new Error(
        `Extended-stable npm workflow ref mismatch: expected ${expectedWorkflowRef}, got ${request.npmWorkflowRef}.`,
      );
    }
    const shaValues = [request.checkoutSha, request.tagSha, request.extendedStableBranchSha];
    if (shaValues.some((sha) => !/^[0-9a-f]{40}$/iu.test(sha))) {
      throw new Error("Extended-stable npm release identity requires full 40-character Git SHAs.");
    }
    if (new Set(shaValues.map((sha) => sha.toLowerCase())).size !== 1) {
      throw new Error("Extended-stable npm checkout, tag, and branch tip SHAs must match exactly.");
    }
  }

  if (bypassExtendedStableGuard) {
    return {
      extendedStable: true,
      releaseVersion,
      extendedStableBranch,
      bypassExtendedStableGuard: true,
    };
  }

  validateActiveExtendedStableLine(
    releaseVersion,
    request.mainPackageVersion,
    request.retiredLineReason,
  );
  return { extendedStable: true, releaseVersion, extendedStableBranch };
}

// After main advances a month, the newly retired line stays eligible this long so a
// delayed final patch can still validate and publish without a retirement decision.
const RETIREMENT_GRACE_DAYS = 14;

// Core admission, parent dispatch, and plugin mutation share one retirement policy.
export function validateActiveExtendedStableLine(
  releaseVersion,
  mainPackageVersion,
  retiredLineReason,
  now = Date.now(),
) {
  const releaseVersionParsed = validateNpmPublishBoundary(releaseVersion, "extended-stable");
  const mainVersion = parseReleaseVersion(mainPackageVersion);
  if (
    mainVersion === null ||
    mainVersion.channel !== "stable" ||
    mainVersion.correctionNumber !== undefined
  ) {
    throw new Error("Protected main package version must be an exact final YYYY.M.P version.");
  }
  const mainCalendarMonth = mainVersion.year * 12 + mainVersion.month;
  const releaseCalendarMonth = releaseVersionParsed.year * 12 + releaseVersionParsed.month;
  if (retiredLineReason !== undefined) {
    validateRetiredLineReason(retiredLineReason);
    if (mainCalendarMonth - releaseCalendarMonth <= 1) {
      throw new Error("A retired-line decision is only valid for an older extended-stable line.");
    }
  }
  // Keep one active trailing-month line; advancing main another month retires the older line
  // after the grace window measured from the start of main's month.
  const mainMonthStart = Date.UTC(mainVersion.year, mainVersion.month - 1, 1);
  const inRetirementGrace =
    mainCalendarMonth - releaseCalendarMonth === 2 &&
    now >= mainMonthStart &&
    now < mainMonthStart + RETIREMENT_GRACE_DAYS * 24 * 60 * 60 * 1000;
  if (
    mainCalendarMonth - releaseCalendarMonth !== 1 &&
    !inRetirementGrace &&
    retiredLineReason === undefined
  ) {
    const expectedYear = mainVersion.month === 1 ? mainVersion.year - 1 : mainVersion.year;
    const expectedMonth = mainVersion.month === 1 ? 12 : mainVersion.month - 1;
    throw new Error(
      `Extended-stable publishes only the trailing completed month: protected main ${mainPackageVersion} allows ${expectedYear}.${expectedMonth}.PATCH, not ${releaseVersion}. Retire the older line; publishing a retired line requires an explicit maintainer decision.`,
    );
  }
  if (classifyReleaseTrain(mainVersion) !== "stable") {
    throw new Error("Protected main must remain on a daily patch below 33.");
  }
}

// Retirement is authorized only by the existing human-approved parent receipt.
// Raw workflow inputs and the core testing bypass do not grant this right.
async function retiredLineReasonFromParent(releaseVersion, mainPackageVersion) {
  try {
    validateActiveExtendedStableLine(releaseVersion, mainPackageVersion);
    if (!process.env.RETIRED_LINE_PUBLICATION_REASON) {
      return undefined;
    }
  } catch (error) {
    const mainVersion = parseReleaseVersion(mainPackageVersion);
    const release = parseReleaseVersion(releaseVersion);
    if (
      !mainVersion ||
      !release ||
      mainVersion.year * 12 + mainVersion.month - (release.year * 12 + release.month) <= 1 ||
      !process.env.RELEASE_PUBLISH_RUN_ID
    ) {
      throw error;
    }
  }
  const { downloadReleaseApprovalReceipt } = await import("./release-approval-receipt.mjs");
  const env = process.env;
  const { receipt } = await downloadReleaseApprovalReceipt({
    expected: {
      repository: env.GITHUB_REPOSITORY,
      parentRunId: env.RELEASE_PUBLISH_RUN_ID,
      parentRunAttempt: env.RELEASE_PUBLISH_RUN_ATTEMPT,
      toolingRef: env.EXPECTED_WORKFLOW_BRANCH ?? env.GITHUB_REF_NAME,
      toolingFullRef: env.EXPECTED_WORKFLOW_FULL_REF ?? env.GITHUB_REF,
      toolingSha: env.EXPECTED_WORKFLOW_SHA ?? env.GITHUB_WORKFLOW_SHA,
      releaseTag: "v" + releaseVersion,
      targetSha: env.RELEASE_TARGET_SHA ?? git(["rev-parse", "HEAD"]),
      npmDistTag: "extended-stable",
      parentStatePolicy: "active",
    },
    token: env.GH_TOKEN,
  });
  validateActiveExtendedStableLine(releaseVersion, mainPackageVersion, receipt.retiredLineReason);
  return receipt.retiredLineReason;
}

export function validateExtendedStableRunIdentity({
  run,
  kind,
  npmDistTag,
  expectedBranch,
  expectedSha,
  preflightRunId = "",
  preflightRunAttempt = "",
  fullReleaseRunId = "",
  fullReleaseRunAttempt = "",
  workflowPath = "",
  expectedOrchestratorBranch = "",
  expectedOrchestratorSha = "",
  trustedPluginWorkflowSha = "",
}) {
  const fullReleasePreflight =
    kind === "preflight" && run.workflowName === "Full Release Validation";
  if (
    fullReleasePreflight &&
    (!/^[1-9][0-9]*$/u.test(preflightRunId) ||
      !/^[1-9][0-9]*$/u.test(preflightRunAttempt) ||
      preflightRunId !== fullReleaseRunId ||
      preflightRunAttempt !== fullReleaseRunAttempt ||
      String(run.databaseId) !== preflightRunId ||
      String(run.attempt) !== preflightRunAttempt ||
      workflowPath.split("@", 1)[0] !== ".github/workflows/full-release-validation.yml" ||
      run.status !== "completed")
  ) {
    throw new Error("FRV npm preflight must be the exact selected full release run and attempt.");
  }
  const expectedWorkflowName =
    kind === "preflight" && !fullReleasePreflight
      ? "OpenClaw NPM Release"
      : kind === "plugin"
        ? "Plugin NPM Release"
        : "Full Release Validation";
  const checks = [
    ["workflowName", expectedWorkflowName],
    ["event", "workflow_dispatch"],
    ...(kind === "validation" || kind === "plugin" ? [["status", "completed"]] : []),
    ["conclusion", "success"],
    ...(kind === "plugin" && npmDistTag === "extended-stable"
      ? [["displayTitle", `Plugin NPM Release [extended-stable] ${expectedSha}`]]
      : []),
  ];
  for (const [key, expected] of checks) {
    if (run[key] !== expected) {
      throw new Error(
        `Referenced ${kind} run must have ${key}=${expected}, got ${run[key] ?? "<missing>"}.`,
      );
    }
  }
  const directTargetIdentity = run.headBranch === expectedBranch && run.headSha === expectedSha;
  const orchestratedPluginIdentity =
    kind === "plugin" &&
    typeof expectedOrchestratorBranch === "string" &&
    expectedOrchestratorBranch.length > 0 &&
    typeof expectedOrchestratorSha === "string" &&
    expectedOrchestratorSha.length > 0 &&
    run.headBranch === expectedOrchestratorBranch &&
    run.headSha === expectedOrchestratorSha;
  // FRV runs trusted tooling against a separately pinned release source; its
  // qualified manifest, not the workflow head, binds that source SHA.
  // A main-branch plugin recovery likewise separates tooling from source. The
  // caller authenticates its tooling lineage; the immutable run title binds the
  // exact candidate checked by that trusted workflow.
  const trustedPluginRecovery =
    kind === "plugin" &&
    npmDistTag === "extended-stable" &&
    run.headBranch === "main" &&
    /^[0-9a-f]{40}$/u.test(trustedPluginWorkflowSha) &&
    run.headSha === trustedPluginWorkflowSha &&
    /^extended-stable\/[0-9]{4}\.(?:[1-9]|1[0-2])\.33$/u.test(expectedBranch ?? "") &&
    workflowPath.split("@", 1)[0] === ".github/workflows/plugin-npm-release.yml";
  if (
    !fullReleasePreflight &&
    !trustedPluginRecovery &&
    npmDistTag === "extended-stable" &&
    !directTargetIdentity &&
    !orchestratedPluginIdentity
  ) {
    throw new Error(
      `Referenced extended-stable ${kind} run must have headBranch=${expectedBranch} and headSha=${expectedSha}; got ${run.headBranch ?? "<missing>"} and ${run.headSha ?? "<missing>"}.`,
    );
  }
  return run;
}

export function validateFullReleaseValidationManifest({
  manifest,
  npmDistTag,
  expectedWorkflowRef,
  expectedSha,
  expectedRunId,
  expectedRunAttempt,
}) {
  if (manifest.workflowName !== "Full Release Validation") {
    throw new Error(
      `Full release validation manifest workflow mismatch: ${manifest.workflowName ?? "<missing>"}.`,
    );
  }
  if (manifest.targetSha !== expectedSha) {
    throw new Error(
      `Full release validation target SHA mismatch: expected ${expectedSha}, got ${manifest.targetSha ?? "<missing>"}.`,
    );
  }
  if (expectedRunId !== undefined && String(manifest.runId) !== String(expectedRunId)) {
    throw new Error(
      `Full release validation run ID mismatch: expected ${expectedRunId}, got ${manifest.runId ?? "<missing>"}.`,
    );
  }
  if (
    expectedRunAttempt !== undefined &&
    String(manifest.runAttempt) !== String(expectedRunAttempt)
  ) {
    throw new Error(
      `Full release validation run attempt mismatch: expected ${expectedRunAttempt}, got ${manifest.runAttempt ?? "<missing>"}.`,
    );
  }
  if (npmDistTag === "extended-stable" && manifest.workflowRef !== expectedWorkflowRef) {
    throw new Error(
      `Full release validation workflow ref mismatch: expected ${expectedWorkflowRef}, got ${manifest.workflowRef ?? "<missing>"}.`,
    );
  }
  return manifest;
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function packageVersionAt(ref) {
  return JSON.parse(git(["show", `${ref}:package.json`])).version;
}

async function validateRequestFromRepository() {
  const npmDistTag = process.env.RELEASE_NPM_DIST_TAG ?? "";
  const releaseTag = process.env.RELEASE_TAG ?? "";
  const npmWorkflowRef = process.env.NPM_WORKFLOW_REF ?? "";
  const preflightOnly = process.env.PREFLIGHT_ONLY === "true";
  const bypassExtendedStableGuard = parseExtendedStableGuardBypass(
    process.env.BYPASS_EXTENDED_STABLE_GUARD ?? "",
  );
  const packageVersion = JSON.parse(readFileSync("package.json", "utf8")).version;
  if (npmDistTag !== "extended-stable") {
    return validateExtendedStableNpmReleaseRequest({
      bypassExtendedStableGuard,
      npmDistTag,
      releaseTag,
      npmWorkflowRef,
      checkoutSha: "",
      tagSha: "",
      extendedStableBranchSha: "",
      packageVersion,
      mainPackageVersion: "",
    });
  }

  const shaPreflight = preflightOnly && /^[0-9a-f]{40}$/iu.test(releaseTag);
  const effectiveReleaseTag = shaPreflight ? `v${packageVersion}` : releaseTag;
  const parsed = effectiveReleaseTag.startsWith("v")
    ? parseReleaseVersion(effectiveReleaseTag.slice(1))
    : null;
  if (!parsed || parsed.channel !== "stable" || parsed.correctionNumber !== undefined) {
    return validateExtendedStableNpmReleaseRequest({
      npmDistTag,
      bypassExtendedStableGuard,
      releaseTag,
      preflightOnly,
      npmWorkflowRef,
      checkoutSha: "",
      tagSha: "",
      extendedStableBranchSha: "",
      packageVersion,
      mainPackageVersion: "",
    });
  }
  const extendedStableBranch = `extended-stable/${parsed.year}.${parsed.month}.33`;
  if (shaPreflight) {
    if (!bypassExtendedStableGuard) {
      execFileSync(
        "git",
        ["fetch", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main"],
        { stdio: "inherit" },
      );
    }
    const checkoutSha = git(["rev-parse", "HEAD"]);
    const mainPackageVersion = bypassExtendedStableGuard
      ? ""
      : packageVersionAt("refs/remotes/origin/main");
    return validateExtendedStableNpmReleaseRequest({
      npmDistTag,
      bypassExtendedStableGuard,
      releaseTag,
      preflightOnly,
      npmWorkflowRef,
      checkoutSha,
      tagSha: checkoutSha,
      extendedStableBranchSha: "",
      packageVersion,
      mainPackageVersion,
      retiredLineReason: bypassExtendedStableGuard
        ? undefined
        : await retiredLineReasonFromParent(packageVersion, mainPackageVersion),
    });
  }
  execFileSync(
    "git",
    [
      "fetch",
      "--no-tags",
      "origin",
      `+refs/heads/${extendedStableBranch}:refs/remotes/origin/${extendedStableBranch}`,
      ...(bypassExtendedStableGuard ? [] : ["+refs/heads/main:refs/remotes/origin/main"]),
    ],
    { stdio: "inherit" },
  );
  execFileSync(
    "git",
    ["fetch", "--no-tags", "origin", `+refs/tags/${releaseTag}:refs/tags/${releaseTag}`],
    { stdio: "inherit" },
  );
  const mainPackageVersion = bypassExtendedStableGuard
    ? ""
    : packageVersionAt("refs/remotes/origin/main");
  return validateExtendedStableNpmReleaseRequest({
    npmDistTag,
    bypassExtendedStableGuard,
    releaseTag,
    npmWorkflowRef,
    checkoutSha: git(["rev-parse", "HEAD"]),
    tagSha: git(["rev-parse", `${releaseTag}^{commit}`]),
    extendedStableBranchSha: git(["rev-parse", `refs/remotes/origin/${extendedStableBranch}`]),
    packageVersion,
    mainPackageVersion,
    retiredLineReason: bypassExtendedStableGuard
      ? undefined
      : await retiredLineReasonFromParent(packageVersion, mainPackageVersion),
  });
}

async function main() {
  const command = process.argv[2];
  if (command === "validate-active-line") {
    const repository = process.env.GITHUB_REPOSITORY ?? "";
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository)) {
      throw new Error("GITHUB_REPOSITORY must identify the publication repository.");
    }
    const content = execFileSync(
      "gh",
      ["api", `repos/${repository}/contents/package.json?ref=refs/heads/main`, "--jq", ".content"],
      { encoding: "utf8", timeout: 30_000 },
    );
    const mainPackageVersion = JSON.parse(Buffer.from(content, "base64").toString("utf8")).version;
    const version = process.env.PACKAGE_VERSION ?? "";
    validateActiveExtendedStableLine(
      version,
      mainPackageVersion,
      await retiredLineReasonFromParent(version, mainPackageVersion),
    );
    return;
  }
  if (command === "validate-request") {
    const result = await validateRequestFromRepository();
    console.log(
      result.extendedStable
        ? `Validated extended-stable npm release ${result.releaseVersion}.`
        : "Validated regular npm release request.",
    );
    return;
  }
  if (command === "publish-plan") {
    const npmDistTag = process.env.REQUESTED_PUBLISH_TAG ?? "";
    const bypassExtendedStableGuard = parseExtendedStableGuardBypass(
      process.env.BYPASS_EXTENDED_STABLE_GUARD ?? "",
    );
    const parsed = validateNpmPublishBoundary(process.env.PACKAGE_VERSION ?? "", npmDistTag, {
      bypassExtendedStableGuard,
    });
    console.log(parsed.channel);
    console.log(npmDistTag);
    return;
  }
  if (command === "verify-run") {
    const run = JSON.parse(readFileSync(0, "utf8"));
    validateExtendedStableRunIdentity({
      run,
      kind: process.env.RUN_KIND,
      npmDistTag: process.env.RELEASE_NPM_DIST_TAG,
      expectedBranch: process.env.EXPECTED_EXTENDED_STABLE_BRANCH,
      expectedSha: process.env.EXPECTED_RELEASE_SHA,
      preflightRunId: process.env.PREFLIGHT_RUN_ID,
      preflightRunAttempt: process.env.PREFLIGHT_RUN_ATTEMPT,
      fullReleaseRunId: process.env.FULL_RELEASE_VALIDATION_RUN_ID,
      fullReleaseRunAttempt: process.env.FULL_RELEASE_VALIDATION_RUN_ATTEMPT,
      workflowPath: process.env.RUN_WORKFLOW_PATH,
      expectedOrchestratorBranch: process.env.EXPECTED_ORCHESTRATOR_BRANCH,
      expectedOrchestratorSha: process.env.EXPECTED_ORCHESTRATOR_SHA,
      trustedPluginWorkflowSha: process.env.TRUSTED_PLUGIN_WORKFLOW_SHA,
    });
    console.log(`Verified referenced ${process.env.RUN_KIND} run.`);
    return;
  }
  if (command === "verify-preflight-channel") {
    validateNpmPreflightDistTag({
      manifest: JSON.parse(readFileSync(0, "utf8")),
      npmDistTag: process.env.RELEASE_NPM_DIST_TAG,
    });
    return;
  }
  if (command === "verify-manifest") {
    const manifest = JSON.parse(readFileSync(process.env.MANIFEST_FILE, "utf8"));
    validateFullReleaseValidationManifest({
      manifest,
      npmDistTag: process.env.RELEASE_NPM_DIST_TAG,
      expectedWorkflowRef: process.env.EXPECTED_WORKFLOW_REF,
      expectedSha: process.env.EXPECTED_RELEASE_SHA,
      expectedRunId: process.env.FULL_RELEASE_VALIDATION_RUN_ID,
      expectedRunAttempt: process.env.FULL_RELEASE_VALIDATION_RUN_ATTEMPT,
    });
    return;
  }
  throw new Error(`Unknown extended-stable npm release command: ${command ?? "<missing>"}.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    await main();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`openclaw-npm-extended-stable-release: ${message}`);
    process.exit(1);
  }
}
