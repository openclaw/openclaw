import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseContributionRecordProvenance,
  parseShippedBaselineExclusions,
} from "../render-github-release-notes.mts";
import { getChangedPathFacts } from "./changed-path-facts.mjs";
import { canonicalMainCommitMatches, cherryPickOrigins } from "./release-changelog-baseline.mts";
import { assertCompleteReleaseRange, fetchCompleteReleaseRange } from "./release-git-history.mjs";
import {
  classifyReleaseTrain,
  compareReleaseVersions,
  parseReleaseVersion,
} from "./release-version.mjs";

function stable(ref: string) {
  const parsed = ref.startsWith("v") && parseReleaseVersion(ref.slice(1));
  return parsed && classifyReleaseTrain(parsed) === "stable";
}

export function frozenStableBaseline(tag: string, record: string, currentLatest?: string) {
  const baseline = stable(tag)
    ? [
        parseContributionRecordProvenance(record)?.base ?? "",
        ...parseShippedBaselineExclusions(record).map(({ ref }) => ref),
      ]
        .filter(stable)
        .toSorted((a, b) => compareReleaseVersions(b.slice(1), a.slice(1)) ?? 0)[0]
    : undefined;
  if (currentLatest && currentLatest !== tag && baseline !== currentLatest) {
    throw new Error(
      `The contribution record does not name ${currentLatest}, the stable observed at publication. Refresh the record before promotion.`,
    );
  }
  return baseline;
}

export function recordedReleaseDecisions(record: string, scope: string) {
  return new Map(
    [...record.matchAll(/^(.*?) (#[1-9]\d*|[a-f0-9]{40}|set-[a-f0-9]{64}): (\S[^\r\n]*)$/gmu)]
      .filter((match) => match[1] === scope)
      .map((match) => [match[2]!, match[3]!.trimEnd()]),
  );
}

export function isShippedStablePath(path: string, packaged: ReadonlySet<string>) {
  const facts = getChangedPathFacts(path);
  return (
    !facts.isTestOnly &&
    !/^(?:qa|CHANGELOG)\/|\/Tests\//u.test(path) &&
    ((/^(?:custodian-skills|skills)\//u.test(path) && packaged.has(path.split("/")[0] + "/")) ||
      (facts.surface !== "docs" &&
        (packaged.has(path) ||
          ["source", "package", "ui", "extension", "app", "legacyRootAsset"].includes(
            facts.surface,
          ) ||
          /^(?:crates|patches)\/|^(?:Dockerfile|package\.json|pnpm-lock\.yaml)$/u.test(path))))
  );
}

export function validateStableCarry({
  rootDir,
  tag,
  targetSha,
  previous,
  record,
  fetchHistory,
}: Record<"rootDir" | "tag" | "targetSha" | "previous" | "record", string> & {
  fetchHistory?: boolean;
}): string[] {
  const git = (args: string[], env?: NodeJS.ProcessEnv) =>
    execFileSync("git", args, {
      cwd: rootDir,
      encoding: "utf8",
      env,
      maxBuffer: 128 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: args[0] === "fetch" ? 120_000 : undefined,
    });
  const baseline = git(["rev-parse", "--verify", "refs/tags/" + previous + "^{commit}"]).trim();
  if (fetchHistory) {
    // Pin both ends before fetching; an npm selector tag must not be re-read
    // between the initial evidence check and the patch comparison.
    const candidate = git([
      "rev-parse",
      "--verify",
      "--end-of-options",
      targetSha + "^{commit}",
    ]).trim();
    fetchCompleteReleaseRange((...args) => git(args), baseline, candidate);
  } else {
    assertCompleteReleaseRange((...args) => git(args), baseline + "..." + targetSha);
  }
  const history = (range: string) => {
    const entries = git([
      "log",
      "--no-merges",
      "--topo-order",
      "--name-only",
      "--format=%x1e%H%x1f%s%x1f%an%x1f%ae%x1f%B%x1f",
      range,
      "--",
    ])
      .split("\x1e")
      .filter(Boolean)
      .map((entry) => {
        const [hash = "", subject = "", authorName = "", authorEmail = "", body = "", names = ""] =
          entry.split("\x1f");
        const number = Number(subject.match(/ \(#(\d+)\)$/u)?.[1]);
        return {
          hash,
          subject,
          authorName,
          authorEmail,
          body,
          changedPaths: new Set(names.trim().split("\n").filter(Boolean)),
          pullRequests: number ? [number] : [],
        };
      });
    const hashes = new Set(entries.map(({ hash }) => hash));
    const reverted = new Set<string>();
    for (const entry of entries) {
      const original = entry.body.match(/^This reverts commit ([a-f0-9]{40})/mu)?.[1];
      if (original && hashes.has(original) && !reverted.has(entry.hash)) {
        reverted.add(original);
        reverted.add(entry.hash);
      }
    }
    return entries.filter(({ hash }) => !reverted.has(hash));
  };
  const carriers = history(targetSha + ".." + baseline);
  if (!carriers.length) {
    return [];
  }
  const packaged = new Set<string>(JSON.parse(git(["show", baseline + ":package.json"])).files);
  const targets = history(baseline + ".." + targetSha);
  const numbers = new Set(targets.flatMap(({ pullRequests }) => pullRequests));
  const origins = new Set(targets.flatMap(({ body }) => cherryPickOrigins(body)));
  const named = recordedReleaseDecisions(record, "Not carried from " + previous);
  const missing: string[] = [];
  const unverified: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), "openclaw-stable-carry-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
    git(["read-tree", targetSha], env);
    const applies = (patch: string, reverse: boolean) => {
      const result = spawnSync(
        "git",
        ["apply", "--cached", "--check", ...(reverse ? ["--reverse"] : [])],
        { cwd: rootDir, env, input: patch, encoding: "utf8" },
      );
      if (result.status !== 0 && result.status !== 1) {
        throw result.error ?? new Error(result.stderr || "Could not compare the shipped patch");
      }
      return result.status === 0;
    };
    for (const entry of carriers) {
      const [number] = entry.pullRequests;
      const id = number ? "#" + number : entry.hash;
      const paths = [...entry.changedPaths].filter((path) => isShippedStablePath(path, packaged));
      if (!paths.length || named.has(id) || named.has(entry.hash)) {
        continue;
      }
      const matched =
        (number && numbers.has(number)) ||
        cherryPickOrigins(entry.body).some((origin) => origins.has(origin)) ||
        canonicalMainCommitMatches(entry, targets).length;
      // A later edit can restore the entire pre-fix tree without a Git revert trailer.
      if (matched && git(["diff", "--name-only", entry.hash + "^", targetSha, "--", ...paths])) {
        continue;
      }
      const diff = (to: string) =>
        git(["diff", "--no-ext-diff", "--binary", entry.hash + "^", to, "--", ...paths]);
      const original = diff(entry.hash);
      if (!original || applies(original, true)) {
        continue;
      }
      // A later fix may have replaced the original hunk on both lines. Compare what actually shipped.
      const shipped = diff(baseline);
      if (!shipped || (shipped !== original && applies(shipped, true))) {
        continue;
      }
      const label = id + " " + entry.subject;
      if (applies(original, false) && (shipped === original || applies(shipped, false))) {
        missing.push(label);
      } else {
        unverified.push(label);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const diagnostics = unverified.map((label) => "Carry not verified: " + label);
  if (missing.length) {
    throw new Error(
      [
        tag + " does not carry the following shipped patches from " + previous + ":",
        ...missing.map((label) => "- " + label),
        'Carry each fix or record "Not carried from ' + previous + ' <#PR or full SHA>: <reason>".',
        ...diagnostics,
      ].join("\n"),
    );
  }
  return diagnostics;
}
