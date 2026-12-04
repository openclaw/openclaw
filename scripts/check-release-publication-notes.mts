import { classifyReleaseTrain, parseReleaseVersion } from "./lib/release-version.mjs";
import { loadReleaseNotesForPublication } from "./render-github-release-notes.mts";

const [tag, targetSha, publisherSha] = process.argv.slice(2);
const release = tag && parseReleaseVersion(tag.slice(1));
if (!release || !targetSha || !publisherSha) {
  throw new Error("Expected a release tag, release SHA and publisher SHA.");
}
if (classifyReleaseTrain(release) === "stable") {
  loadReleaseNotesForPublication({ rootDir: process.cwd(), tag, targetSha, publisherSha });
}
