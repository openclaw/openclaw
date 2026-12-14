import { execFileSync } from "node:child_process";
import {
  extractChangelogReleaseSections,
  parseContributionRecordProvenance,
  releaseNotesVersionForTag,
} from "../render-github-release-notes.mts";
import { loadChangelogCollection } from "./release-changelog.mjs";
import { analyzeReleaseReverts, RELEASE_REVERT_LOG_FILTERS } from "./release-revert-history.mts";
import { compareReleaseVersions, parseReleaseVersion } from "./release-version.mjs";

const frozenGitEnv = {
  ...process.env,
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
};

function git(rootDir: string, args: string[]) {
  return execFileSync("git", args, {
    cwd: rootDir,
    env: frozenGitEnv,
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

const DOT_33 = "72829c9f19d39b798a68fbd3d0a41d2fdfd6857c";

const SOURCE_PR_TRAILER =
  /^Source PR: https:\/\/github\.com\/openclaw\/openclaw\/pull\/([1-9][0-9]*)$/u;

// This exact .10 carrier adapted its generated checksum and lockfile to stable.
// GitHub records c0812fd... as the PR head and bfcfa5c... as its squash merge;
// those source patches match. The audited carrier is pinned rather than treating
// modified patches, arbitrary PR URLs, or cherry-pick text alone as evidence.
const ASTRA_STABLE_CARRIER = "c2eb848a8bf97cc5c4c4eaa7d0fd4a0e222d91b3";
const ASTRA_PR_HEAD = "c0812fdcb58f49cab7e9074911672491e8aa361f";

function commitTreeDelta(rootDir: string, ...revisions: string[]) {
  return execFileSync(
    "git",
    [
      "diff-tree",
      "--raw",
      "--no-commit-id",
      "--no-abbrev",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--ignore-submodules=none",
      "-r",
      "-z",
      ...revisions,
      "--",
    ],
    {
      cwd: rootDir,
      env: frozenGitEnv,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}

function treeDeltaByPath(delta: Buffer) {
  // NUL-delimited raw records preserve exact paths, modes and object IDs.
  const fields = delta.toString("latin1").split("\x00");
  const paths = new Map<string, string>();
  for (let index = 0; index + 1 < fields.length; index += 2) {
    paths.set(fields[index + 1]!, fields[index]!);
  }
  return paths;
}

function firstReleaseMerge(
  rootDir: string,
  commit: string,
  shippedCommit: string,
  isFirstParent: (hash: string) => boolean,
) {
  const firstMerge = git(rootDir, [
    "rev-list",
    "--ancestry-path",
    "--topo-order",
    "--reverse",
    "--min-parents=2",
    "--parents",
    commit + ".." + shippedCommit,
  ])
    .split("\n")
    .map((line) => line.split(" "))
    .find(([hash]) => hash && isFirstParent(hash));
  const [merge, mainParent, sideParent, ...otherParents] = firstMerge ?? [];
  if (!merge || !mainParent || !sideParent || otherParents.length) {
    return undefined;
  }
  return { merge, mainParent, sideParent };
}

function mergedCarrierProof(
  rootDir: string,
  delta: Buffer,
  { merge, mainParent, sideParent }: NonNullable<ReturnType<typeof firstReleaseMerge>>,
) {
  // Reachability alone also includes ours merges and changes dropped in conflicts.
  // Only accept exact transitions from the first parent, present on the side tip.
  const carrierPaths = treeDeltaByPath(delta);
  const integratedPaths = treeDeltaByPath(commitTreeDelta(rootDir, mainParent, merge));
  const resolvedPaths = treeDeltaByPath(commitTreeDelta(rootDir, sideParent, merge));
  for (const [path, transition] of carrierPaths) {
    if (integratedPaths.get(path) !== transition || resolvedPaths.has(path)) {
      return undefined;
    }
  }
  return { merge, carrierPaths };
}

function pathsUnchanged(rootDir: string, from: string, to: string, paths: Map<string, string>) {
  const changes = treeDeltaByPath(commitTreeDelta(rootDir, from, to));
  return [...paths.keys()].every((path) => !changes.has(path));
}

function verifiedStableCarrierPullRequests(
  ref: string,
  shippedCommit: string,
  rootDir: string,
  sourceCommits: (number: number) => string[] = () => [],
) {
  const pullRequests = new Set<number>();
  if (parseReleaseVersion(ref.slice(1))?.channel !== "stable") {
    return pullRequests;
  }
  const history = (filters: string[]) =>
    git(rootDir, [
      "log",
      "--topo-order",
      "--reverse",
      "--format=%H%x1f%P%x1f%s%x1f%B%x00",
      "--regexp-ignore-case",
      ...filters,
      shippedCommit,
      "--",
    ])
      .split("\x00")
      .filter((record) => record.trim())
      .map((record) => {
        const [hash = "", parents = "", subject = "", ...bodyParts] = record
          .trimStart()
          .split("\x1f");
        return { hash, parents, subject, body: bodyParts.join("\x1f") };
      });
  const reachableCarriers = history([
    "--grep=^Source PR: https://github[.]com/openclaw/openclaw/pull/",
  ]);
  let firstParents: Set<string> | undefined;
  const isFirstParent = (hash: string) => {
    firstParents ??= new Set(
      git(rootDir, ["rev-list", "--first-parent", shippedCommit]).split("\n"),
    );
    return firstParents.has(hash);
  };
  const verifiedCarriers = [];
  for (const carrier of reachableCarriers) {
    const { hash, parents, body } = carrier;
    if (!parents || parents.includes(" ")) {
      continue;
    }
    const trailerBlock = body.trimEnd().split(/\n\n+/u).at(-1);
    const sourceLines = trailerBlock?.split("\n").filter((line) => line.startsWith("Source PR:"));
    const source = sourceLines?.length === 1 && sourceLines[0]?.match(SOURCE_PR_TRAILER);
    const origins = cherryPickOrigins(body);
    if (!source || origins.length !== 1) {
      continue;
    }
    const number = Number(source[1]);
    const origin = origins[0]!;
    if (!Number.isSafeInteger(number)) {
      continue;
    }
    if (number === 218671 && hash === ASTRA_STABLE_CARRIER && origin === ASTRA_PR_HEAD) {
      if (isFirstParent(hash)) {
        verifiedCarriers.push({ ...carrier, number, mergeProof: undefined });
      }
      continue;
    }
    const sources = sourceCommits(number);
    if (sources.length !== 1 || sources[0] !== origin) {
      continue;
    }
    const delta = commitTreeDelta(rootDir, hash);
    if (delta.length > 0 && delta.equals(commitTreeDelta(rootDir, origin))) {
      const firstParent = isFirstParent(hash);
      const ingress = firstParent
        ? undefined
        : firstReleaseMerge(rootDir, hash, shippedCommit, isFirstParent);
      const mergeProof = ingress && mergedCarrierProof(rootDir, delta, ingress);
      if (firstParent || mergeProof) {
        verifiedCarriers.push({ ...carrier, number, mergeProof });
      }
    }
  }
  if (verifiedCarriers.length === 0) {
    return pullRequests;
  }
  const reachableReverts = history(RELEASE_REVERT_LOG_FILTERS);
  const { commits, isActive } = analyzeReleaseReverts([...verifiedCarriers, ...reachableReverts], {
    rootDir,
    verifyAllBatches: false,
    isRevertDropped: ({ hash, parents }) => {
      if (!parents || parents.includes(" ") || isFirstParent(hash)) {
        return false;
      }
      const ingress = firstReleaseMerge(rootDir, hash, shippedCommit, isFirstParent);
      if (!ingress) {
        return false;
      }
      // Keep uncertain reversals active. Ignore only a revert whose entire
      // preimage is still present at both release integration and the tag.
      const paths = treeDeltaByPath(commitTreeDelta(rootDir, parents, hash));
      return (
        paths.size > 0 &&
        pathsUnchanged(rootDir, parents, ingress.merge, paths) &&
        pathsUnchanged(rootDir, parents, shippedCommit, paths)
      );
    },
  });
  for (const { hash, number, mergeProof } of verifiedCarriers) {
    if (!isActive(hash) || commits.get(hash)?.isRevert) {
      continue;
    }
    if (
      mergeProof &&
      !pathsUnchanged(rootDir, mergeProof.merge, shippedCommit, mergeProof.carrierPaths)
    ) {
      continue;
    }
    pullRequests.add(number);
  }
  return pullRequests;
}

export function loadChangelogShippedBaseline(
  ref: string,
  rootDir = process.cwd(),
  target?: string,
) {
  const baseVersion = releaseNotesVersionForTag(ref);
  const tagRef = "refs/tags/" + ref;
  const commit = git(rootDir, ["rev-parse", "--verify", tagRef + "^{commit}"]);
  let changelog = loadChangelogCollection({ rootDir, ref: commit, recordsOnly: true });
  if (commit === DOT_33) {
    changelog = changelog.replace(
      "\nThis audited record covers the complete v2026.10.34..6beb8394835aa78372c29120ea6470839c6d102b history: 18,455 in-range PRs + 0 retained seed-only PRs = 18,455 unique PRs.",
      "\nThis audited record covers the complete v2026.10.34..249b543aaa6755d9a50f614f7707a01abf2a1a94 history: 18,454 in-range PRs + 0 retained seed-only PRs = 18,454 unique PRs.",
    );
  }
  const sections = extractChangelogReleaseSections(changelog);
  const selected =
    sections.find((section) => section.version === ref.slice(1)) ??
    sections.find((section) => section.version === baseVersion);
  const diagnostics: string[] = [];
  if (!selected || !parseContributionRecordProvenance(selected.source)) {
    diagnostics.push(
      "Shipped baseline " +
        ref +
        " has no audited contribution provenance; only explicit historical PR rows and verified stable carriers can be subtracted, and uncertain work is retained.",
    );
  }
  const pullRequests = cumulativeShippedPullRequests(
    changelog,
    "shipped baseline " + ref,
    selected?.version ?? ref.slice(1),
    diagnostics,
  );
  let sourceCommits: ((number: number) => string[]) | undefined;
  if (target) {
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
    sourceCommits = (number) => (byPullRequest.get(number) ?? []).map(({ hash }) => hash);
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
    for (const carrier of pullRequests.size ? commits(target + ".." + commit) : []) {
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
  for (const number of verifiedStableCarrierPullRequests(ref, commit, rootDir, sourceCommits)) {
    pullRequests.add(number);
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
  const peel = ref === "v2026.11.33" && git(rootDir, ["rev-parse", "refs/tags/" + ref + "^{}"]);
  const messages = execFileSync(
    "git",
    ["log", "--format=%s%n%b%x00", "--end-of-options", peel || "refs/tags/" + ref],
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
  if (peel === DOT_33) {
    numbers.delete(214983);
  }
  return numbers;
}
