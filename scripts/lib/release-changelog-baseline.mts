import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  extractChangelogReleaseSections,
  formatContributionRecordProvenance,
  parseContributionRecordProvenance,
  releaseNotesVersionForTag,
} from "../render-github-release-notes.mts";
import { loadChangelogCollection } from "./release-changelog.mjs";
import { compareReleaseVersions, parseReleaseVersion } from "./release-version.mjs";

function git(rootDir: string, args: string[]) {
  return execFileSync("git", args, {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

export function cumulativeShippedPullRequests(
  changelog: string,
  label: string,
  version?: string,
  diagnostics: string[] = [],
) {
  const baseline = version ? parseReleaseVersion(version) : null;
  const pullRequests = new Set<number>();
  for (const section of extractChangelogReleaseSections(changelog)) {
    if (
      section.version === "Unreleased" ||
      !section.source.includes("\n### Complete contribution record")
    ) {
      continue;
    }
    if (baseline) {
      const parsed = parseReleaseVersion(section.version);
      if (!parsed || (compareReleaseVersions(parsed.version, baseline.version) ?? 1) > 0) {
        continue;
      }
      if (baseline.channel === "stable" && parsed.channel !== "stable") {
        continue;
      }
    }
    const numbers = [...section.source.matchAll(/^- \*\*PR #(\d+)\*\*/gmu)].map((match) =>
      Number(match[1]),
    );
    if (new Set(numbers).size !== numbers.length) {
      throw new Error(
        label + " section " + section.version + " contains duplicate contribution record PR rows",
      );
    }
    try {
      parseContributionRecordProvenance(section.source);
    } catch (error) {
      if (
        /^This audited record covers the complete \S+ history: [0-9]+ merged PRs?\./mu.test(
          section.source,
        ) &&
        error instanceof Error &&
        error.message.startsWith("contribution record row count ")
      ) {
        diagnostics.push(
          `${label} section ${section.version} has a stale legacy PR count; using explicit rows, not its declared total.`,
        );
      } else {
        throw error;
      }
    }
    for (const number of numbers) {
      pullRequests.add(number);
    }
  }
  return pullRequests;
}

const DOT_33_TAG = "v2026.11.33";
const DOT_33_TAG_OBJECT = "bddb4b6b009d3550943450fa2f07f47fbd8e5d2a";
const DOT_33_COMMIT = "72829c9f19d39b798a68fbd3d0a41d2fdfd6857c";
const DOT_33_RECORD_PATH = "CHANGELOG/records/2026.11.33.md";
const DOT_33_RECORD_SHA256 = "7f774eafbaf64058ba68ce5314a8d43fc60eb290dfd23049007bda7e41c5c8f2";
const DOT_33_CORRECTED_SHA256 = "466882fd80baecd17a1a3ad6f1395e9c41539592c27e246644ea5d5aad49f955";
const DOT_33_POST_REVERT_CODE = "249b543aaa6755d9a50f614f7707a01abf2a1a94";
const DOT_33_REVERTED_PULL_REQUEST = 214983;

function correctDot33Record(rootDir: string, commit: string, section: string) {
  const raw = execFileSync("git", ["cat-file", "blob", `${commit}:${DOT_33_RECORD_PATH}`], {
    cwd: rootDir,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const source = raw.toString("utf8");
  if (
    createHash("sha256").update(raw).digest("hex") !== DOT_33_RECORD_SHA256 ||
    source.trimEnd() !== section
  ) {
    throw new Error(`${DOT_33_TAG} contribution correction: unexpected split record bytes`);
  }
  const rows = [...section.matchAll(/^- \*\*PR #(\d+)\*\*/gmu)];
  if (rows.some((row) => Number(row[1]) === DOT_33_REVERTED_PULL_REQUEST)) {
    throw new Error(`${DOT_33_TAG} contribution correction: reverted PR is present`);
  }
  const corrected = source.replace(
    /^This audited record covers the complete v2026\.10\.34\.\.6beb8394835aa78372c29120ea6470839c6d102b history: [^.]+\./mu,
    formatContributionRecordProvenance({
      base: "v2026.10.34",
      target: DOT_33_POST_REVERT_CODE,
      inRangePullRequests: rows.length,
      retainedSeedOnlyPullRequests: 0,
      uniquePullRequests: rows.length,
    }),
  );
  const provenance = parseContributionRecordProvenance(corrected);
  if (
    provenance?.target !== DOT_33_POST_REVERT_CODE ||
    createHash("sha256").update(corrected).digest("hex") !== DOT_33_CORRECTED_SHA256
  ) {
    throw new Error(`${DOT_33_TAG} contribution correction: unexpected corrected record`);
  }
  return corrected.trimEnd();
}

export function loadChangelogShippedBaseline(
  ref: string,
  rootDir = process.cwd(),
  target?: string,
) {
  const baseVersion = releaseNotesVersionForTag(ref);
  const tagRef = "refs/tags/" + ref;
  const dot33 = ref === DOT_33_TAG;
  const resolvedRef = dot33 ? git(rootDir, ["rev-parse", "--verify", tagRef]) : tagRef;
  const commit = git(rootDir, ["rev-parse", "--verify", resolvedRef + "^{commit}"]);
  if (dot33 && (resolvedRef !== DOT_33_TAG_OBJECT || commit !== DOT_33_COMMIT)) {
    throw new Error(
      `${DOT_33_TAG} contribution correction: unexpected tag object or peeled commit`,
    );
  }
  let changelog = loadChangelogCollection({
    rootDir,
    ref: dot33 ? commit : tagRef,
    recordsOnly: true,
  });
  const sections = extractChangelogReleaseSections(changelog);
  const selected =
    sections.find((section) => section.version === ref.slice(1)) ??
    sections.find((section) => section.version === baseVersion);
  const diagnostics: string[] = [];
  if (dot33) {
    if (!selected) {
      throw new Error(`${ref} contribution correction: missing split record`);
    }
    const corrected = correctDot33Record(rootDir, commit, selected.source);
    changelog = changelog.replace(selected.source, () => corrected);
    diagnostics.push(
      `Shipped baseline ${ref} uses the pinned post-revert contribution record correction.`,
    );
  } else if (!selected || !parseContributionRecordProvenance(selected.source)) {
    diagnostics.push(
      "Shipped baseline " +
        ref +
        " has no audited contribution provenance; only explicit historical PR rows can be subtracted, and uncertain work is retained.",
    );
  }
  const pullRequests = cumulativeShippedPullRequests(
    changelog,
    "shipped baseline " + ref,
    selected?.version ?? ref.slice(1),
    diagnostics,
  );
  if (target && pullRequests.size > 0) {
    const commits = (range: string) =>
      git(rootDir, ["log", "--format=%H%x1f%s%x1f%an%x1f%ae%x1f%B%x1e", range])
        .split("\x1e")
        .filter((record) => record.trim())
        .map((record) => {
          const [hash = "", subject = "", authorName = "", authorEmail = "", body = ""] = record
            .trim()
            .split("\x1f");
          const number = Number(
            subject.match(/ \(#(\d+)\)$/u)?.[1] ??
              subject.match(/^Merge pull request #(\d+) from /u)?.[1],
          );
          return {
            hash,
            subject,
            authorName,
            authorEmail,
            body,
            pullRequests: number ? [number] : [],
          };
        });
    const targets = commits(commit + ".." + target);
    const byHash = new Map(targets.map((entry) => [entry.hash, entry]));
    const bySubject = new Map<string, typeof targets>();
    const byOrigin = new Map<string, typeof targets>();
    const byPullRequest = new Map<number, typeof targets>();
    for (const entry of targets) {
      const subject = normalizedCommitSubject(entry.subject);
      bySubject.set(subject, [...(bySubject.get(subject) ?? []), entry]);
      for (const origin of cherryPickOrigins(entry.body)) {
        byOrigin.set(origin, [...(byOrigin.get(origin) ?? []), entry]);
      }
      for (const number of entry.pullRequests) {
        byPullRequest.set(number, [...(byPullRequest.get(number) ?? []), entry]);
      }
    }
    const withPaths = (entry: (typeof targets)[number]): CanonicalCommit => ({
      ...entry,
      changedPaths: new Set(
        git(rootDir, [
          "diff-tree",
          "--root",
          "--no-commit-id",
          "--name-only",
          "-r",
          entry.hash,
          "--",
        ])
          .split("\n")
          .filter(Boolean),
      ),
    });
    for (const carrier of commits(target + ".." + commit)) {
      if (!carrier.pullRequests.some((number) => pullRequests.has(number))) {
        continue;
      }
      const candidates = [
        ...new Set([
          ...(bySubject.get(normalizedCommitSubject(carrier.subject)) ?? []),
          ...(byOrigin.get(carrier.hash) ?? []),
          ...cherryPickOrigins(carrier.body).flatMap((origin) =>
            byHash.has(origin) ? [byHash.get(origin)!] : [],
          ),
          ...backportPullRequestOrigins(carrier.body).flatMap(
            (number) => byPullRequest.get(number) ?? [],
          ),
        ]),
      ];
      if (!candidates.length) {
        continue;
      }
      const matched = new Set(
        canonicalMainCommitMatches(withPaths(carrier), candidates.map(withPaths)),
      );
      for (const entry of candidates) {
        if (matched.has(entry.hash)) {
          for (const number of entry.pullRequests) {
            pullRequests.add(number);
          }
        }
      }
    }
  }
  return { ref, commit, pullRequests, diagnostics };
}

type CommitIdentity = { authorEmail?: string; authorName?: string };
type CanonicalCommit = CommitIdentity & {
  hash: string;
  subject: string;
  body: string;
  changedPaths: Set<string>;
  pullRequests?: number[];
};

export function normalizedCommitSubject(subject: string) {
  return subject
    .replace(/(?:\s+\(#\d+\))+\s*$/, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function cherryPickOrigins(message: string) {
  return [...message.matchAll(/^\(cherry picked from commit ([0-9a-f]{40})\)$/gim)].map((match) =>
    match[1]!.toLowerCase(),
  );
}

export function backportPullRequestOrigins(message: string) {
  return [
    ...message.matchAll(/^Backport of #(\d+) to release\/[A-Za-z0-9._/-]+(?:\.)?\s*$/gim),
  ].map((match) => Number(match[1]));
}

export function authorsMatch(left: CommitIdentity, right: CommitIdentity) {
  const leftEmail = left.authorEmail?.trim().toLowerCase();
  const rightEmail = right.authorEmail?.trim().toLowerCase();
  if (leftEmail && rightEmail && leftEmail === rightEmail) {
    return true;
  }
  return (
    left.authorName?.trim().toLowerCase() === right.authorName?.trim().toLowerCase() &&
    Boolean(left.authorName?.trim())
  );
}

export function pathsOverlap(left: Set<string>, right: Set<string>) {
  for (const filePath of left) {
    if (right.has(filePath)) {
      return true;
    }
  }
  return false;
}

export function canonicalMainCommitMatches(commit: CanonicalCommit, candidates: CanonicalCommit[]) {
  const exact = candidates.find((candidate) => candidate.hash === commit.hash);
  if (exact) {
    return [exact.hash];
  }

  const origins = new Set(cherryPickOrigins(commit.body));
  const explicit = candidates
    .filter(
      (candidate) =>
        origins.has(candidate.hash) || cherryPickOrigins(candidate.body).includes(commit.hash),
    )
    .map((candidate) => candidate.hash);
  if (explicit.length > 0) {
    return [...new Set(explicit)];
  }

  const pullRequestOrigins = new Set(backportPullRequestOrigins(commit.body));
  if (pullRequestOrigins.size > 0) {
    const pullRequestMatches = candidates.filter(
      (candidate) =>
        (candidate.pullRequests ?? []).some((number) => pullRequestOrigins.has(number)) &&
        authorsMatch(commit, candidate) &&
        pathsOverlap(commit.changedPaths, candidate.changedPaths),
    );
    return pullRequestMatches.length === 1 ? pullRequestMatches.map((match) => match.hash) : [];
  }

  const subject = normalizedCommitSubject(commit.subject);
  const matches = candidates.filter(
    (candidate) =>
      normalizedCommitSubject(candidate.subject) === subject &&
      authorsMatch(commit, candidate) &&
      pathsOverlap(commit.changedPaths, candidate.changedPaths),
  );
  return matches.length === 1 ? matches.map((match) => match.hash) : [];
}

export function canonicalMainHistoryFor(section: string) {
  const lines = section
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("Canonical main history:"));
  if (!lines.length) {
    return undefined;
  }
  const commit = lines[0]?.match(/^Canonical main history: ([0-9a-f]{40})\.$/u)?.[1];
  if (lines.length !== 1 || !commit) {
    throw new Error("Malformed canonical main history provenance");
  }
  return commit;
}

export function loadShippedBaselineEvidencePullRequests(ref: string, rootDir = process.cwd()) {
  const dot33Baseline = ref === DOT_33_TAG ? loadChangelogShippedBaseline(ref, rootDir) : undefined;
  const historyRef = dot33Baseline?.commit ?? "refs/tags/" + ref;
  const messages = execFileSync(
    "git",
    ["log", "--format=%s%n%b%x00", "--end-of-options", historyRef],
    {
      cwd: rootDir,
      encoding: "utf8",
      maxBuffer: 512 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const numbers = new Set<number>();
  for (const match of messages.matchAll(/(?<![\w/])#(\d+)\b/gu)) {
    numbers.add(Number(match[1]));
  }
  if (dot33Baseline) {
    numbers.delete(DOT_33_REVERTED_PULL_REQUEST);
  }
  return numbers;
}
