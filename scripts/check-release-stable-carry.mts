import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  validatePublicationAdmissionBinding,
  type PublicationSourceFact,
} from "./full-release-publication-contract.mjs";
import { isRecord } from "./lib/record-shared.mjs";
import { frozenStableBaseline, validateStableCarry } from "./lib/release-stable-carry.mts";
import {
  classifyReleaseTrain,
  parseReleaseVersion,
  resolveReleaseTagPackageIdentity,
} from "./lib/release-version.mjs";
import { runReleaseToolingGh } from "./release-tooling-identity.mjs";
import { loadPublicationReleaseNotes } from "./render-github-release-notes.mts";

function resolveStableTagSha(tag: string) {
  const ref = encodeURIComponent("refs/tags/" + tag);
  const sha = runReleaseToolingGh([
    "api",
    "repos/" + process.env.GITHUB_REPOSITORY + "/commits/" + ref,
    "--jq",
    ".sha",
  ]).trim();
  if (!/^[a-f0-9]{40}$/u.test(sha)) {
    throw new Error("The stable tag " + tag + " did not resolve to an exact commit.");
  }
  return sha;
}

function checkStableCarry(
  evidence: unknown,
  tag: string,
  targetSha: string,
  currentLatest: string | null,
  historyRoot = process.cwd(),
  toolingRoot?: string,
  candidateRoot = historyRoot,
  fetchHistory = false,
  packageVersion = tag.slice(1),
) {
  if (currentLatest === tag) {
    return;
  }
  const admission = isRecord(evidence) && evidence.publicationAdmission;
  const observations = isRecord(admission) && admission.observations;
  const rows = isRecord(observations) && observations.npm;
  const core = Array.isArray(rows)
    ? rows
        .filter(isRecord)
        .find(
          (row) =>
            row.name === "openclaw" &&
            row.required === true &&
            row.version === packageVersion &&
            row.outcome === "observed",
        )
    : undefined;
  const latest = isRecord(core?.state) ? core.state.latestVersion : undefined;
  const parsed = typeof latest === "string" ? parseReleaseVersion(latest) : null;
  if (!parsed || classifyReleaseTrain(parsed) !== "stable") {
    throw new Error("Publication evidence has no observed previous stable for openclaw@latest.");
  }
  const previous = "v" + parsed.version;
  let previousSha: string | undefined;
  if (currentLatest === null) {
    previousSha = resolveStableTagSha(previous);
    if (previous === "v" + packageVersion) {
      if (previousSha !== targetSha) {
        throw new Error("The already-promoted stable tag does not match the exact candidate.");
      }
      return;
    }
  } else if (currentLatest !== previous) {
    throw new Error(
      `npm latest moved from ${previous} to ${currentLatest}. Refresh publication evidence.`,
    );
  }
  const notes = loadPublicationReleaseNotes({
    rootDir: candidateRoot,
    targetSha,
    tag,
    toolingRoot,
  });
  const record = notes.record ?? notes.section;
  frozenStableBaseline(tag, record, previous);
  for (const warning of validateStableCarry({
    rootDir: historyRoot,
    tag,
    targetSha,
    previous,
    previousSha,
    record,
    fetchHistory,
  })) {
    console.warn(warning);
  }
}

export { checkStableCarry as checkPublishedStableCarry };

function checkQualificationStableCarry(
  record: { sourceAdmission: PublicationSourceFact },
  tag: string,
  targetSha: string,
  root: string,
) {
  const admission = validatePublicationAdmissionBinding(record, {
    publicationAdmissionContract: "1",
    targetSha,
  });
  const { repository, publicationSelection, projection, workflow } = record.sourceAdmission;
  if (publicationSelection?.npmDistTag !== "latest" || !publicationSelection.publishOpenclawNpm) {
    return;
  }
  if (
    !admission ||
    !projection ||
    repository !== process.env.GITHUB_REPOSITORY ||
    workflow.sha !== process.env.GITHUB_SHA
  ) {
    throw new Error(
      "Stable carry requires publication admission bound to this repository and workflow.",
    );
  }
  const { baseTag } = resolveReleaseTagPackageIdentity(tag, projection.version);
  if (baseTag && resolveStableTagSha(baseTag) !== targetSha) {
    throw new Error("Correction source " + targetSha + " must match base release tag " + baseTag);
  }
  checkStableCarry(
    record,
    tag,
    targetSha,
    null,
    root,
    process.cwd(),
    root,
    true,
    projection.version,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  const [path, tag, sha, latestOrRoot, historyRoot, toolingRoot, candidateRoot] =
    process.argv.slice(mode === "--qualify" || mode === "--fetch-history" ? 3 : 2);
  if (!path || !tag || !sha || !latestOrRoot) {
    throw new Error(
      "Pass publication evidence, release tag, target SHA and npm latest tag (or FRV target root with --qualify).",
    );
  }
  const record = JSON.parse(readFileSync(path, "utf8"));
  if (mode === "--qualify") {
    checkQualificationStableCarry(record, tag, sha, latestOrRoot);
  } else {
    checkStableCarry(
      record,
      tag,
      sha,
      latestOrRoot,
      historyRoot,
      toolingRoot,
      candidateRoot,
      mode === "--fetch-history",
    );
  }
}
