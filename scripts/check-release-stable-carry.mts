import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isRecord } from "./lib/record-shared.mjs";
import { frozenStableBaseline, validateStableCarry } from "./lib/release-stable-carry.mts";
import { classifyReleaseTrain, parseReleaseVersion } from "./lib/release-version.mjs";
import { loadReleaseNotesForPublication } from "./render-github-release-notes.mts";

// The caller has authenticated the publication manifest for this target. Recovery after
// promotion has no selector to move; never substitute the candidate as its own predecessor.
export function checkPublishedStableCarry(
  manifest: unknown,
  tag: string,
  targetSha: string,
  currentLatest: string,
  publisherSha: string,
  historyRoot = process.cwd(),
  publisherRoot = historyRoot,
) {
  if (currentLatest === tag) {
    return;
  }
  const admission = isRecord(manifest) && manifest.publicationAdmission;
  const observations = isRecord(admission) && admission.observations;
  const rows = isRecord(observations) && observations.npm;
  const core = Array.isArray(rows)
    ? rows
        .filter(isRecord)
        .find(
          (row) =>
            row.name === "openclaw" &&
            row.required === true &&
            row.version === tag.slice(1) &&
            row.outcome === "observed",
        )
    : undefined;
  const latest = isRecord(core?.state) ? core.state.latestVersion : undefined;
  const parsed = typeof latest === "string" ? parseReleaseVersion(latest) : null;
  if (!parsed || classifyReleaseTrain(parsed) !== "stable") {
    throw new Error("Publication evidence has no observed previous stable for openclaw@latest.");
  }
  const previous = `v${parsed.version}`;
  if (currentLatest !== previous) {
    throw new Error(
      `npm latest moved from ${previous} to ${currentLatest}. Refresh publication evidence.`,
    );
  }
  const notes = loadReleaseNotesForPublication({
    rootDir: historyRoot,
    publisherRoot,
    publisherSha,
    targetSha,
    tag,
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
    record,
  })) {
    console.warn(warning);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [path, tag, sha, latest, publisherSha, historyRoot, publisherRoot] = process.argv.slice(2);
  if (!path || !tag || !sha || !latest || !publisherSha) {
    throw new Error(
      "Pass the manifest, release tag, target SHA, current npm latest tag and publisher SHA.",
    );
  }
  checkPublishedStableCarry(
    JSON.parse(readFileSync(path, "utf8")),
    tag,
    sha,
    latest,
    publisherSha,
    historyRoot,
    publisherRoot,
  );
}
