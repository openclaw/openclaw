import {
  gitIsAncestor,
  inspectCandidateChangelogRange,
} from "./lib/release-candidate-changelog.mts";
import { classifyReleaseTrain, parseReleaseVersion } from "./lib/release-version.mjs";
import {
  loadPublicationReleaseNotes,
  parseContributionRecordProvenance,
} from "./render-github-release-notes.mts";

export function checkFinalReleaseNotes({
  rootDir,
  repository,
  tag,
  targetSha,
  toolingRoot,
}: Record<"rootDir" | "repository" | "tag" | "targetSha", string> & { toolingRoot?: string }) {
  const release = parseReleaseVersion(tag.slice(1));
  if (!release) {
    throw new Error("Invalid release tag: " + tag);
  }
  if (classifyReleaseTrain(release) !== "stable") {
    return;
  }
  const notes = loadPublicationReleaseNotes({ rootDir, targetSha, tag, toolingRoot });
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
  const [tag, targetSha, repository, toolingRoot] = process.argv.slice(2);
  if (!tag || !targetSha || !repository) {
    throw new Error("Expected tag, release SHA and repository.");
  }
  checkFinalReleaseNotes({ rootDir: process.cwd(), tag, targetSha, repository, toolingRoot });
}
