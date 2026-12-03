import {
  gitIsAncestor,
  inspectCandidateChangelogRange,
} from "./lib/release-candidate-changelog.mts";
import { classifyReleaseTrain, parseReleaseVersion } from "./lib/release-version.mjs";
import {
  loadReleaseNotesForTag,
  parseContributionRecordProvenance,
} from "./render-github-release-notes.mts";

export function checkFinalReleaseNotes({
  rootDir,
  repository,
  tag,
  targetSha,
}: Record<"rootDir" | "repository" | "tag" | "targetSha", string>) {
  const release = parseReleaseVersion(tag.slice(1));
  if (!release) {
    throw new Error("Invalid release tag: " + tag);
  }
  if (classifyReleaseTrain(release) !== "stable") {
    return;
  }
  const notes = loadReleaseNotesForTag({ rootDir, ref: targetSha, tag });
  const recordedTarget = parseContributionRecordProvenance(notes.record ?? notes.section)?.target;
  if (
    !recordedTarget ||
    !/^[0-9a-f]{40}$/u.test(recordedTarget) ||
    !gitIsAncestor(recordedTarget, targetSha, rootDir)
  ) {
    throw new Error("The release notes need an audited record on the final release's history.");
  }
  inspectCandidateChangelogRange({
    rootDir,
    repository,
    recordedTarget,
    targetSha,
    changelogPaths: [notes.sourcePath, ...(notes.recordPath ? [notes.recordPath] : [])],
    publication: { version: notes.version, release },
  });
}

if (import.meta.main) {
  const [tag, targetSha, repository] = process.argv.slice(2);
  if (!tag || !targetSha || !repository) {
    throw new Error("Expected tag, release SHA and repository.");
  }
  checkFinalReleaseNotes({ rootDir: process.cwd(), tag, targetSha, repository });
}
