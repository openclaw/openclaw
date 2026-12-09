import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isRecord } from "./lib/record-shared.mjs";
import { frozenStableBaseline, validateStableCarry } from "./lib/release-stable-carry.mts";
import { classifyReleaseTrain, parseReleaseVersion } from "./lib/release-version.mjs";
import { loadPublicationReleaseNotes } from "./render-github-release-notes.mts";

// The caller has authenticated the publication manifest for this target. Recovery after
// promotion has no selector to move; never substitute the candidate as its own predecessor.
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
  const notes = loadPublicationReleaseNotes({
    rootDir: candidateRoot,
    targetSha,
    tag,
    toolingRoot,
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
    fetchHistory,
  })) {
    console.warn(warning);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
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
