import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  validatePublicationAdmissionBinding,
  type PublicationSourceFact,
} from "./full-release-publication-contract.mjs";
import { isRecord } from "./lib/record-shared.mjs";
import { frozenStableBaseline, validateStableCarry } from "./lib/release-stable-carry.mts";
import { classifyReleaseTrain, parseReleaseVersion } from "./lib/release-version.mjs";
import { runReleaseToolingGh } from "./release-tooling-identity.mjs";
import { loadPublicationReleaseNotes } from "./render-github-release-notes.mts";

function observedStableTag(observations: unknown, version: string) {
  const rows = isRecord(observations) && observations.npm;
  const core = Array.isArray(rows)
    ? rows
        .filter(isRecord)
        .find(
          (row) =>
            row.name === "openclaw" &&
            row.required === true &&
            row.version === version &&
            row.outcome === "observed",
        )
    : undefined;
  const latest = isRecord(core?.state) ? core.state.latestVersion : undefined;
  const parsed = typeof latest === "string" ? parseReleaseVersion(latest) : null;
  if (!parsed || classifyReleaseTrain(parsed) !== "stable") {
    throw new Error("Publication evidence has no observed previous stable for openclaw@latest.");
  }
  return `v${parsed.version}`;
}

function checkStableCarry({
  tag,
  targetSha,
  previous,
  previousSha,
  historyRoot,
  toolingRoot,
  candidateRoot,
  fetchHistory,
}: Record<"tag" | "targetSha" | "previous" | "historyRoot" | "candidateRoot", string> & {
  previousSha?: string;
  toolingRoot?: string;
  fetchHistory: boolean;
}) {
  const notes = loadPublicationReleaseNotes({
    rootDir: candidateRoot,
    targetSha,
    tag,
    toolingRoot,
    allowLazyFetch: previousSha !== undefined,
  });
  const record = notes.record ?? notes.section;
  if (frozenStableBaseline(tag, record) !== previous) {
    throw new Error(
      `The contribution record does not name ${previous}, the stable observed at publication. Refresh the record before promotion.`,
    );
  }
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

export function checkPublishedStableCarry(
  manifest: unknown,
  tag: string,
  targetSha: string,
  currentLatest: string,
  historyRoot = process.cwd(),
  toolingRoot?: string,
  candidateRoot = historyRoot,
  fetchHistory = false,
) {
  if (currentLatest === tag) {
    return;
  }
  const admission = isRecord(manifest) && manifest.publicationAdmission;
  const previous = observedStableTag(isRecord(admission) && admission.observations, tag.slice(1));
  if (currentLatest !== previous) {
    throw new Error(
      `npm latest moved from ${previous} to ${currentLatest}. Refresh publication evidence.`,
    );
  }
  checkStableCarry({
    tag,
    targetSha,
    previous,
    historyRoot,
    toolingRoot,
    candidateRoot,
    fetchHistory,
  });
}

function checkQualificationStableCarry(path: string, tag: string, targetSha: string, root: string) {
  const record: { sourceAdmission: PublicationSourceFact } = JSON.parse(readFileSync(path, "utf8"));
  const admission = validatePublicationAdmissionBinding(record, {
    publicationAdmissionContract: "1",
    targetSha,
  });
  const { repository, publicationSelection, projection } = record.sourceAdmission;
  if (publicationSelection?.npmDistTag !== "latest" || !publicationSelection.publishOpenclawNpm) {
    return;
  }
  if (!admission || !projection || repository !== process.env.GITHUB_REPOSITORY) {
    throw new Error("Stable carry requires bound publication source and observations.");
  }
  const previous = observedStableTag(admission.observations, projection.version);
  const ref = encodeURIComponent("refs/tags/" + previous);
  const previousSha = runReleaseToolingGh([
    "api",
    "repos/" + repository + "/commits/" + ref,
    "--jq",
    ".sha",
  ]).trim();
  if (!/^[a-f0-9]{40}$/u.test(previousSha)) {
    throw new Error("The observed stable tag " + previous + " did not resolve to an exact commit.");
  }
  if (previous === "v" + projection.version) {
    if (previousSha !== targetSha) {
      throw new Error("The already-promoted stable tag does not match the exact candidate.");
    }
    return;
  }
  checkStableCarry({
    tag,
    targetSha,
    previous,
    previousSha,
    historyRoot: root,
    candidateRoot: root,
    toolingRoot: process.cwd(),
    fetchHistory: true,
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] === "--qualify") {
    const [, path, tag, sha, root] = args;
    if (!path || !tag || !sha || !root) {
      throw new Error("Pass the publication admission, release tag, target SHA and target root.");
    }
    checkQualificationStableCarry(path, tag, sha, root);
  } else {
    const fetchHistory = args[0] === "--fetch-history";
    const [path, tag, sha, latest, historyRoot, toolingRoot, candidateRoot] = args.slice(
      fetchHistory ? 1 : 0,
    );
    if (!path || !tag || !sha || !latest) {
      throw new Error("Pass the manifest, release tag, target SHA and current npm latest tag.");
    }
    checkPublishedStableCarry(
      JSON.parse(readFileSync(path, "utf8")),
      tag,
      sha,
      latest,
      historyRoot,
      toolingRoot,
      candidateRoot,
      fetchHistory,
    );
  }
}
