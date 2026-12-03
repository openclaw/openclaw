// Owns the release-notes and contribution-record gates a candidate must pass
// before publication. pnpm release:candidate and the SHA-pinned Full Release
// Validation dispatch helper both run them; the helper runs under native Node,
// so this module must stay resolvable without workspace package aliases.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHANGELOG_ATTRIBUTION_NEXT_STEP,
  findChangelogAttributionViolations,
} from "../check-changelog-attributions.mts";
import {
  dedicatedSectionVersionForTag,
  extractChangelogSection,
  formatShippedBaselineExclusions,
  loadReleaseNotesForTag,
  parseContributionRecordProvenance,
  parseShippedBaselineExclusions,
  releaseNotesVersionForTag,
  renderGithubReleaseNotes,
} from "../render-github-release-notes.mts";
import { getChangedPathFacts } from "./changed-path-facts.mjs";
import {
  backportPullRequestOrigins,
  canonicalMainHistoryFor,
  cherryPickOrigins,
  loadChangelogShippedBaseline,
  loadShippedBaselineEvidencePullRequests,
} from "./release-changelog-baseline.mts";
import {
  classifyReleaseTrain,
  compareReleaseVersions,
  parseReleaseVersion,
} from "./release-version.mjs";

type StringFields<K extends string> = Record<K, string>;

export function gitIsAncestor(ancestor: string, target: string, cwd = process.cwd()) {
  const result = spawnSync(
    "git",
    ["merge-base", "--is-ancestor", `${ancestor}^{commit}`, `${target}^{commit}`],
    {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (result.status === 0) {
    return true;
  }
  if (result.status === 1) {
    return false;
  }
  throw new Error(
    `could not check git ancestry ${ancestor}..${target}: ${
      result.stderr?.trim() || result.signal || result.status
    }`,
  );
}

export function validateCandidateReleaseNotes({
  changelog,
  repository,
  tag,
  contributionRecordPath,
}: StringFields<"changelog" | "repository" | "tag"> & { contributionRecordPath?: string }) {
  if (/-beta\.[1-9][0-9]*$/u.test(tag)) {
    // New candidates cannot silently reuse cumulative or earlier-beta prose.
    extractChangelogSection(changelog, tag.slice(1));
  }
  const rendered = renderGithubReleaseNotes({
    changelog,
    version: releaseNotesVersionForTag(tag),
    tag,
    repository,
    contributionRecordPath,
  });
  return {
    status: "passed",
    mode: rendered.mode,
    characters: rendered.size.characters,
    bytes: rendered.size.bytes,
  };
}

export function validateCandidateChangelogProvenance({
  changelog,
  version,
  tag,
  targetSha,
  rootDir = process.cwd(),
  isAncestor = (ancestor, target) => gitIsAncestor(ancestor, target, rootDir),
  loadShippedBaseline,
  loadShippedHistoryPullRequests = (ref) => loadShippedBaselineEvidencePullRequests(ref, rootDir),
}: {
  changelog: string;
  version: string;
  tag: string;
  targetSha: string;
  rootDir?: string;
  isAncestor?: (ancestor: string, target: string) => boolean;
  loadShippedBaseline?: (ref: string) => { pullRequests: Set<number>; diagnostics?: string[] };
  loadShippedHistoryPullRequests?: (ref: string) => Set<number>;
}) {
  // Beta and correction tags may carry their own changelog heading.
  let section: string | undefined;
  let sectionVersion = version;
  const dedicatedVersion = dedicatedSectionVersionForTag(tag);
  if (typeof dedicatedVersion === "string" && dedicatedVersion !== version) {
    try {
      section = extractChangelogSection(changelog, dedicatedVersion);
      sectionVersion = dedicatedVersion;
    } catch {
      // No dedicated section; validate the base section.
    }
  }
  if (section === undefined) {
    section = extractChangelogSection(changelog, version);
  }
  const recordStart = section.search(/\n### Complete contribution record\r?$/m);
  if (recordStart < 0) {
    throw new Error(
      `CHANGELOG.md ## ${sectionVersion} is missing ### Complete contribution record`,
    );
  }
  const record = section.slice(recordStart);
  const recordedPullRequests = new Set(
    [...record.matchAll(/^- \*\*PR #(\d+)\*\*/gmu)].map((match) => Number(match[1])),
  );
  const provenance = parseContributionRecordProvenance(record);
  const base = provenance?.base;
  const recordedTarget = provenance?.target;
  if (!base || !recordedTarget || !/^[0-9a-f]{40}$/u.test(recordedTarget)) {
    throw new Error(
      `CHANGELOG.md ## ${sectionVersion} is missing exact complete contribution record provenance`,
    );
  }
  const canonicalMain = canonicalMainHistoryFor(record);
  if (canonicalMainHistoryFor(section) !== canonicalMain) {
    throw new Error("canonical main history must appear inside the complete contribution record");
  }
  const shippedBaselines = parseShippedBaselineExclusions(record);
  const sectionShippedBaselines = parseShippedBaselineExclusions(section);
  if (
    formatShippedBaselineExclusions(sectionShippedBaselines) !==
    formatShippedBaselineExclusions(shippedBaselines)
  ) {
    throw new Error(
      "shipped baseline exclusions must appear inside the complete contribution record",
    );
  }
  if (
    !isAncestor(base, recordedTarget) &&
    !shippedBaselines.some((baseline) => baseline.ref === base)
  ) {
    throw new Error(
      `CHANGELOG.md contribution record base ${base} is not an ancestor of recorded target ${recordedTarget}`,
    );
  }
  // The record is generated before its own changelog/finalization commit. Require
  // reachability so the tag can contain that bounded release-only follow-up.
  if (!isAncestor(recordedTarget, targetSha)) {
    throw new Error(
      `CHANGELOG.md contribution record target ${recordedTarget} is not reachable from release tag ${targetSha}`,
    );
  }
  // The verifier persists associated and text-linked PR exclusions together.
  // Revalidate that exact inventory here instead of rediscovering a narrower set from git text.
  const diagnostics: string[] = [];
  const excludedPullRequests = new Set<number>();
  let baselineEvidence: Set<number>[] | undefined;
  const shippedInAnyBaseline = (number: number) =>
    (baselineEvidence ??= shippedBaselines.map((entry) =>
      loadShippedHistoryPullRequests(entry.ref),
    )).some((evidence) => evidence.has(number));
  for (const baseline of shippedBaselines) {
    const loaded = loadShippedBaseline
      ? loadShippedBaseline(baseline.ref)
      : loadChangelogShippedBaseline(baseline.ref, rootDir, canonicalMain ?? recordedTarget);
    diagnostics.push(...(loaded.diagnostics ?? []));
    if (!(loaded.pullRequests instanceof Set)) {
      throw new Error(`shipped baseline ${baseline.ref} did not provide a PR inventory`);
    }
    const duplicateExclusions = baseline.pullRequests.filter((number) =>
      excludedPullRequests.has(number),
    );
    if (duplicateExclusions.length > 0) {
      throw new Error(
        `release contribution record repeats shipped PR exclusions across baselines: ${duplicateExclusions.map((number) => `#${number}`).join(", ")}`,
      );
    }
    // Stable records can omit work that reached a stable tag through a backport carrier.
    // Accept the exclusion only when a commit in one of the record's immutable stable
    // baseline tags cites the PR; the work then shipped and cannot vanish from notes.
    const absent = baseline.pullRequests.filter(
      (number) => !loaded.pullRequests.has(number) && !shippedInAnyBaseline(number),
    );
    if (absent.length > 0) {
      throw new Error(
        `release contribution record lists PRs absent from shipped baseline ${baseline.ref}: ${absent.map((number) => `#${number}`).join(", ")}`,
      );
    }
    const retained = [...recordedPullRequests].filter((number) => loaded.pullRequests.has(number));
    if (retained.length > 0) {
      throw new Error(
        `release contribution record still contains shipped PRs from ${baseline.ref}: ${retained.map((number) => `#${number}`).join(", ")}`,
      );
    }
    const credited = baseline.pullRequests.filter((number) => recordedPullRequests.has(number));
    if (credited.length > 0) {
      throw new Error(
        `release contribution record both credits and excludes PRs from shipped baseline ${baseline.ref}: ${credited.map((number) => `#${number}`).join(", ")}`,
      );
    }
    for (const number of baseline.pullRequests) {
      excludedPullRequests.add(number);
    }
  }
  return {
    status: "passed",
    base,
    target: recordedTarget,
    shippedBaselines,
    ...(diagnostics.length ? { diagnostics } : {}),
    reason: undefined,
  };
}

const NOT_CARRIED_LINE = /^Not carried from (?<ref>v\S+) #(?<number>[1-9][0-9]*): \S.*$/gmu;

// A stable candidate on a new release branch must carry every shipped-code change the
// previous stable had, judged by content, or name each missing PR in its record with a reason.
// The previous stable is the newest stable tag the record froze as its base or shipped baseline.
export function findDroppedStableFixes({
  rootDir,
  tag,
  targetSha,
  record,
  shippedRefs,
}: StringFields<"rootDir" | "tag" | "targetSha" | "record"> & { shippedRefs: string[] }) {
  const stable = (ref: string) => {
    const parsed = parseReleaseVersion(ref.replace(/^v/u, ""));
    return ref.startsWith("v") && parsed !== null && classifyReleaseTrain(parsed) === "stable";
  };
  const previous = stable(tag)
    ? shippedRefs
        .filter(stable)
        .toSorted((a, b) => compareReleaseVersions(b.slice(1), a.slice(1)) ?? 0)[0]
    : undefined;
  if (!previous || gitIsAncestor(previous, targetSha, rootDir)) {
    return;
  }
  const git = (args: string[], env?: NodeJS.ProcessEnv) =>
    execFileSync("git", args, {
      cwd: rootDir,
      encoding: "utf8",
      env: env ? { ...process.env, ...env } : undefined,
      maxBuffer: 512 * 1024 * 1024,
    });
  const packaged = new Set<string>(
    JSON.parse(git(["show", `refs/tags/${previous}:package.json`])).files,
  );
  const log = (range: string) => {
    const entries = git([
      "log",
      "--no-merges",
      "--topo-order",
      "--name-only",
      "--format=%x1e%H%x1f%s%x1f%B%x1f",
      range,
    ])
      .split("\x1e")
      .filter((entry) => entry.trim())
      .map((entry) => {
        const [hash = "", subject = "", body = "", names = ""] = entry.split("\x1f");
        // Tests, docs, CI and release tooling do not change what users run; packaged scripts do.
        const shipped = names.split("\n").filter((path) => {
          const facts = getChangedPathFacts(path);
          return (
            packaged.has(path) ||
            (path &&
              !facts.isTestOnly &&
              !/^qa\/|\/Tests\//u.test(path) &&
              !["docs", "rootTest", "testFixture", "rootTooling"].includes(facts.surface))
          );
        });
        return {
          hash,
          subject,
          body,
          shipped,
          number: Number(subject.match(/ \(#(\d+)\)$/u)?.[1]),
        };
      });
    // A reverted commit is in neither line's result; a reverted revert restores it.
    // An undo without git's revert trailer still counts and needs a "Not carried" line.
    const reverted = new Set<string>();
    for (const entry of entries) {
      if (!reverted.has(entry.hash)) {
        for (const match of entry.body.matchAll(/^This reverts commit ([0-9a-f]{40})/gmu)) {
          reverted.add(match[1]!);
        }
      }
    }
    return entries.filter((entry) => !reverted.has(entry.hash));
  };
  // Every numbered commit only the previous stable reached shipped there. Its
  // contribution record is not the inventory: picks after the audited target lack rows.
  const carriers = log(`${targetSha}..refs/tags/${previous}`).filter(
    (entry) => entry.number && entry.shipped.length > 0,
  );
  const targetNumbers = new Set<number>();
  const targetOrigins = new Set<string>();
  for (const entry of log(`refs/tags/${previous}..${targetSha}`)) {
    targetNumbers.add(entry.number);
    targetOrigins.add(entry.hash);
    backportPullRequestOrigins(entry.body).forEach((number) => targetNumbers.add(number));
    cherryPickOrigins(entry.body).forEach((origin) => targetOrigins.add(origin));
  }
  const indexDir = mkdtempSync(join(tmpdir(), "openclaw-dropped-fixes-"));
  const index = { GIT_INDEX_FILE: join(indexDir, "index") };
  const dropped = new Map<number, string>();
  try {
    git(["read-tree", targetSha], index);
    for (const carrier of carriers) {
      if (
        dropped.has(carrier.number) ||
        targetNumbers.has(carrier.number) ||
        cherryPickOrigins(carrier.body).some((origin) => targetOrigins.has(origin))
      ) {
        continue;
      }
      // The change is already in the candidate when its patch reverses cleanly there.
      const reversed = spawnSync("git", ["apply", "--cached", "--check", "--reverse"], {
        cwd: rootDir,
        env: { ...process.env, ...index },
        input: git([
          "diff",
          "--binary",
          `${carrier.hash}^`,
          carrier.hash,
          "--",
          ...carrier.shipped,
        ]),
      });
      if (reversed.status !== 0) {
        dropped.set(carrier.number, carrier.subject);
      }
    }
  } finally {
    rmSync(indexDir, { recursive: true, force: true });
  }
  const named = new Set(
    [...record.matchAll(NOT_CARRIED_LINE)]
      .filter((match) => match.groups?.ref === previous)
      .map((match) => Number(match.groups?.number)),
  );
  const missing = [...dropped].filter(([number]) => !named.has(number));
  if (missing.length > 0) {
    throw new Error(
      `${tag} starts a new release line without ${missing.length} shipped-code change${missing.length === 1 ? "" : "s"} that ${previous} had. Carry each one onto the release branch, or add "Not carried from ${previous} #<number>: <reason>" to the contribution record:\n${missing
        .map(([number, subject]) => `- #${number} ${subject}`)
        .join("\n")}`,
    );
  }
}

// Apply the shared attribution policy only to the selected publication inputs.
// The standalone repository checker still owns linting the complete archive.
function validateCandidateChangelogLints(
  releaseChangelog: ReturnType<typeof loadReleaseNotesForTag>,
) {
  const files = [{ path: releaseChangelog.sourcePath, content: releaseChangelog.section }];
  if (releaseChangelog.record !== null && releaseChangelog.recordPath !== null) {
    files.push({ path: releaseChangelog.recordPath, content: releaseChangelog.record });
  }
  const violations = findChangelogAttributionViolations(files);
  if (violations.length > 0) {
    throw new Error(
      `Forbidden changelog thanks attribution (pnpm check:changelog-attributions): ${violations
        .map((violation) => `${violation.path}:${violation.line} uses Thanks @${violation.handle}`)
        .join("; ")}. ${CHANGELOG_ATTRIBUTION_NEXT_STEP}`,
    );
  }
  return files.map((file) => file.path);
}

// Describe commits after the audited record only when assembling final candidate evidence.
export function inspectCandidateChangelogRange({
  rootDir,
  repository,
  recordedTarget,
  targetSha,
  changelogPaths,
}: StringFields<"rootDir" | "repository" | "recordedTarget" | "targetSha"> & {
  changelogPaths: string[];
}) {
  const range = `${recordedTarget}..${targetSha}`;
  const revList = (...args: string[]) =>
    execFileSync("git", ["rev-list", ...args], { cwd: rootDir, encoding: "utf8" }).trim();
  const commitCount = recordedTarget === targetSha ? 0 : Number(revList("--count", range));
  // Walk the commits, including merged branches. A tip-to-tip diff hides reverted changes.
  const excludedPaths = ["CHANGELOG.md", ...changelogPaths].map(
    (path) => `:(exclude,literal)${path}`,
  );
  const latestChangeOutsideChangelog = commitCount
    ? revList("--full-history", "--max-count=1", range, "--", ".", ...excludedPaths) || null
    : null;
  const compareUrl = `https://github.com/${repository}/compare/${recordedTarget}...${targetSha}`;
  const count = `${commitCount} commit${commitCount === 1 ? "" : "s"} after the audited record`;
  const summary =
    commitCount === 0
      ? "Contribution record covers the candidate."
      : latestChangeOutsideChangelog
        ? `${count}. Review changes outside the selected changelog: ${compareUrl}`
        : `${count} (selected changelog paths only).`;
  return { candidate: targetSha, commitCount, latestChangeOutsideChangelog, compareUrl, summary };
}

export function validateCandidateChangelog({
  rootDir,
  repository,
  tag,
  targetSha,
}: StringFields<"rootDir" | "repository" | "tag" | "targetSha">) {
  const version = releaseNotesVersionForTag(tag);
  const releaseChangelog = loadReleaseNotesForTag({ rootDir, ref: targetSha, tag, version });
  const changelogPaths = validateCandidateChangelogLints(releaseChangelog);
  const releaseNotesCheck = validateCandidateReleaseNotes({
    changelog: releaseChangelog.section,
    repository,
    tag,
    contributionRecordPath: releaseChangelog.recordPath ?? undefined,
  });
  const record = releaseChangelog.record ?? releaseChangelog.section;
  const releaseNotesProvenance = validateCandidateChangelogProvenance({
    changelog: record,
    version,
    tag,
    targetSha,
    rootDir,
  });
  findDroppedStableFixes({
    rootDir,
    tag,
    targetSha,
    record,
    shippedRefs: [
      releaseNotesProvenance.base,
      ...releaseNotesProvenance.shippedBaselines.map((baseline) => baseline.ref),
    ],
  });
  return {
    releaseNotesText: releaseChangelog.section,
    changelogPaths,
    releaseNotesCheck,
    releaseNotesProvenance,
  };
}
