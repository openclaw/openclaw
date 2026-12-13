import { readFileSync } from "node:fs";
import { runReleaseToolingGh } from "../release-tooling-identity.mjs";

/** A boundary excluded from the range cannot hide commits on its included side. */
export function assertCompleteReleaseRange(
  /** @type {(...args: string[]) => string} */ git,
  /** @type {string} */ range,
) {
  if (git("rev-parse", "--is-shallow-repository").trim() !== "true") {
    return;
  }
  const shallowFile = git("rev-parse", "--path-format=absolute", "--git-path", "shallow").trim();
  const boundaries = new Set(readFileSync(shallowFile, "utf8").trim().split("\n"));
  if (
    git("rev-list", range)
      .trim()
      .split("\n")
      .some((sha) => boundaries.has(sha))
  ) {
    throw new Error(
      "Release history is incomplete: a shallow boundary intersects the commit range.",
    );
  }
}

/** Fetch both stable verification tips to the depth justified by one exact GitHub comparison. */
export function fetchCompleteReleaseRange(
  /** @type {(...args: string[]) => string} */ git,
  /** @type {string} */ base,
  /** @type {string} */ head,
) {
  const repository = process.env.GITHUB_REPOSITORY;
  if (
    !repository ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository) ||
    ![base, head].every((sha) => /^[a-f0-9]{40}$/u.test(sha))
  ) {
    throw new Error(
      "A bounded release range requires the GitHub repository and exact commit SHAs.",
    );
  }
  if (base === head) {
    return;
  }
  const comparison = JSON.parse(
    runReleaseToolingGh([
      "api",
      "repos/" + repository + "/compare/" + base + "..." + head + "?per_page=1&page=2",
    ]),
  );
  const distances = [comparison.ahead_by, comparison.behind_by];
  if (
    distances.some(
      (distance) => !Number.isSafeInteger(distance) || distance < 0 || distance >= 65_536,
    )
  ) {
    throw new Error("Could not establish a bounded stable release history window.");
  }
  if (git("rev-parse", "--is-shallow-repository").trim() === "true") {
    git(
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      "--no-auto-maintenance",
      "--refmap=",
      "--filter=blob:none",
      "--depth=" + (Math.max(...distances) + 1),
      "origin",
      base,
      head,
    );
    assertCompleteReleaseRange(git, base + "..." + head);
  }
  if (
    git("merge-base", base, head).trim() !== comparison.merge_base_commit?.sha ||
    Number(git("rev-list", "--count", base + ".." + head)) !== comparison.ahead_by ||
    Number(git("rev-list", "--count", head + ".." + base)) !== comparison.behind_by
  ) {
    throw new Error("Stable release range does not match the complete GitHub comparison.");
  }
}
