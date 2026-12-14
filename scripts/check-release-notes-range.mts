import { execFileSync, spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import { isCodeFile } from "./check-file-utils.ts";
import { getChangedPathFacts } from "./lib/changed-path-facts.mjs";
import { assertReleaseVersionStamps, isBetaPromotionPath } from "./lib/release-beta-promotion.mjs";
import { gitIsAncestor } from "./lib/release-candidate-changelog.mts";
import { isReleaseChangelogPath } from "./lib/release-changelog.mjs";
import { isShippedStablePath, recordedReleaseDecisions } from "./lib/release-stable-carry.mts";
import { classifyReleaseTrain, parseReleaseVersion } from "./lib/release-version.mjs";
import { findTypecheckInertSources } from "./lib/typecheck-inert.mts";
import { MACOS_INFO_PLIST, stampMacosInfoPlist } from "./release-version.ts";
import {
  loadPublicationReleaseNotes,
  loadReleaseNotesForTag,
  parseContributionRecordProvenance,
} from "./render-github-release-notes.mts";

type ReleaseNotesRange = Record<"rootDir" | "repository" | "tag" | "targetSha", string>;

export function checkCandidateNotesCoverage(input: ReleaseNotesRange) {
  const { rootDir, tag, targetSha } = input;
  checkNotesCoverage(input, loadReleaseNotesForTag({ rootDir, ref: targetSha, tag }));
}

export function checkFinalReleaseNotes(
  input: ReleaseNotesRange & { toolingRoot?: string; deepenFromOrigin?: boolean },
) {
  const release = parseReleaseVersion(input.tag.slice(1));
  if (!release) {
    throw new Error("Invalid release tag: " + input.tag);
  }
  if (classifyReleaseTrain(release) === "stable") {
    checkNotesCoverage(input, loadPublicationReleaseNotes(input), input.deepenFromOrigin);
  }
}

function provePublicationAncestry(rootDir: string, recordedTarget: string, targetSha: string) {
  if (!/^[0-9a-f]{40}$/u.test(targetSha)) {
    throw new Error("Expected the exact release commit SHA for publication history fetch.");
  }
  const provesAncestry = () =>
    spawnSync("git", ["cat-file", "-e", recordedTarget + "^{commit}"], {
      cwd: rootDir,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
      stdio: "ignore",
    }).status === 0 && gitIsAncestor(recordedTarget, targetSha, rootDir);
  // Fetch only the pinned release's history, not the SHA named by its notes.
  for (const deepen of [50, 100, 200, 400]) {
    if (provesAncestry()) {
      return true;
    }
    const shallow = execFileSync("git", ["rev-parse", "--is-shallow-repository"], {
      cwd: rootDir,
      encoding: "utf8",
    }).trim();
    if (shallow !== "true") {
      return false;
    }
    execFileSync(
      "git",
      [
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        "--filter=blob:none",
        "--deepen=" + deepen,
        "origin",
        targetSha,
      ],
      { cwd: rootDir, stdio: "inherit" },
    );
  }
  return provesAncestry();
}

function checkNotesCoverage(
  { rootDir, repository, tag, targetSha }: ReleaseNotesRange,
  notes: ReturnType<typeof loadReleaseNotesForTag>,
  deepenFromOrigin = false,
) {
  const release = parseReleaseVersion(tag.slice(1));
  if (!release) {
    throw new Error("Invalid release tag: " + tag);
  }
  const record = notes.record ?? notes.section;
  const recordedTarget = parseContributionRecordProvenance(record)?.target;
  if (
    !recordedTarget ||
    !/^[0-9a-f]{40}$/u.test(recordedTarget) ||
    !(deepenFromOrigin
      ? provePublicationAncestry(rootDir, recordedTarget, targetSha)
      : gitIsAncestor(recordedTarget, targetSha, rootDir))
  ) {
    throw new Error("The release notes need an audited record on the final release's history.");
  }
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: rootDir,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  const readSourceFile = (sha: string, path: string) =>
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      git("show", sha + ":" + path),
    );
  const changes = (base: string, head: string) => {
    const entries = git("diff", "--raw", "--no-renames", "-z", base, head).toString().split("\0");
    const files = [];
    for (let i = 0; i < entries.length - 1; i += 2) {
      const meta = entries[i]!.slice(1).split(" ");
      const [before, after] = meta;
      const status = meta[4];
      files.push({
        filename: entries[i + 1]!,
        status:
          after === "100644" && status === "A"
            ? "added"
            : after === "100644" && before === after && status === "M"
              ? "modified"
              : "other",
      });
    }
    return files;
  };
  const final = changes(recordedTarget, targetSha);
  for (const { filename, status } of final) {
    if (
      isReleaseChangelogPath(filename) &&
      ((filename === "CHANGELOG.md" && status !== "modified") ||
        (filename !== "CHANGELOG.md" &&
          ((filename !== notes.sourcePath && filename !== notes.recordPath) || status === "other")))
    ) {
      throw new Error("Unexpected release changelog delta after the notes audit: " + filename);
    }
  }
  const review = new Map<string, string>();
  for (const file of final) {
    const { filename } = file;
    const facts = getChangedPathFacts(filename);
    if (
      isReleaseChangelogPath(filename) ||
      facts.isTestOnly ||
      facts.isChangedLaneTest ||
      facts.surface === "testFixture" ||
      filename.startsWith("scripts/e2e/") ||
      filename === "config/test-mock-exports-baseline.txt"
    ) {
      continue;
    }
    if (
      file.status !== "other" &&
      (filename === MACOS_INFO_PLIST || isBetaPromotionPath(filename, release.baseVersion))
    ) {
      try {
        if (filename === MACOS_INFO_PLIST) {
          if (
            file.status !== "modified" ||
            stampMacosInfoPlist(readSourceFile(recordedTarget, filename), release) !==
              readSourceFile(targetSha, filename)
          ) {
            throw new Error("non-version change: " + filename);
          }
        } else {
          const sourcePackage = readSourceFile(recordedTarget, "package.json");
          assertReleaseVersionStamps([file], {
            baseSha: recordedTarget,
            headSha: targetSha,
            version: release.channel === "stable" ? release.baseVersion : release.version,
            sourcePackage,
            sourceVersion: JSON.parse(sourcePackage).version,
            readSourceFile,
            readSourceFiles: undefined,
          });
        }
        continue;
      } catch (error) {
        review.set(filename, error instanceof Error ? error.message : String(error));
      }
    } else {
      review.set(filename, "");
    }
  }
  if (!review.size) {
    return;
  }
  const packaged = new Set<string>(JSON.parse(readSourceFile(targetSha, "package.json")).files);
  const scope = "Not noted for " + tag;
  const named = recordedReleaseDecisions(record, scope);
  const ids: string[] = [];
  const shipped: string[] = [];
  const other: string[] = [];
  const range = recordedTarget + ".." + targetSha;
  let before = recordedTarget;
  // Attribute the actual delta introduced on the release line, including merge resolutions.
  for (const line of git(
    "log",
    "--first-parent",
    "--ancestry-path",
    "--reverse",
    "--format=%H %s",
    range,
  )
    .toString()
    .trimEnd()
    .split("\n")) {
    const sha = line.slice(0, 40);
    const parent = before;
    before = sha;
    const files = changes(parent, sha).filter(({ filename }) => review.has(filename));
    if (!files.length) {
      continue;
    }
    if (
      files.every(
        ({ filename, status }) =>
          status === "modified" &&
          isCodeFile(filename) &&
          findTypecheckInertSources(
            [
              {
                path: filename,
                before: readSourceFile(parent, filename),
                after: readSourceFile(sha, filename),
              },
            ],
            true,
          ).length > 0,
      )
    ) {
      continue;
    }
    const reason = files.map(({ filename }) => review.get(filename)).find(Boolean);
    ids.push(sha);
    const group = files.some(({ filename }) => isShippedStablePath(filename, packaged))
      ? shipped
      : other;
    group.push(
      "- " +
        line +
        (reason ? " (" + reason + ")" : "") +
        (named.has(sha) ? " (decision recorded)" : ""),
    );
  }
  if (!ids.length) {
    return;
  }
  const set = "set-" + hash("sha256", JSON.stringify(ids.toSorted()));
  const setLine = scope + " " + set + ": ";
  const reason = named.get(set);
  const acceptedSet = reason && reason !== "<reason>";
  const missing = acceptedSet ? 0 : ids.filter((sha) => !named.has(sha)).length;
  const report = [
    ...(shipped.length
      ? ["Review these changes to shipped code for missing release notes:", ...shipped]
      : []),
    ...(other.length ? ["Other changes to review for release notes:", ...other] : []),
    "https://github.com/" + repository + "/compare/" + recordedTarget + "..." + targetSha,
  ].join("\n");
  if (!missing) {
    console.warn(
      report +
        "\n" +
        (acceptedSet ? setLine + reason : "Individual decisions cover every listed change."),
    );
    return;
  }
  throw new Error(
    [
      report,
      missing +
        " of " +
        ids.length +
        ' changes still need a decision. Refresh the notes, or record individual decisions as "' +
        scope +
        ' <full commit SHA>: <reason>".',
      "To acknowledge this exact list, copy this line into the contribution record and replace <reason>:",
      setLine + "<reason>",
    ].join("\n"),
  );
}

if (import.meta.main) {
  const [tag, targetSha, repository, toolingRoot, historyMode, ...extra] = process.argv.slice(2);
  if (
    !tag ||
    !targetSha ||
    !repository ||
    extra.length ||
    (historyMode && historyMode !== "--deepen-from-origin")
  ) {
    throw new Error("Expected tag, release SHA and repository.");
  }
  const candidate = { rootDir: process.cwd(), tag, targetSha, repository };
  if (toolingRoot) {
    checkFinalReleaseNotes({
      ...candidate,
      toolingRoot,
      deepenFromOrigin: historyMode === "--deepen-from-origin",
    });
  } else {
    checkCandidateNotesCoverage(candidate);
  }
}
