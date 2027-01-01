import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compareAscii } from "./canonical-json.mjs";
import {
  classifyReleaseTrain,
  compareReleaseVersions,
  parseReleaseVersion,
} from "./release-version.mjs";

function parseVersion(version) {
  return typeof version === "string"
    ? (parseReleaseVersion(version.trim()) ?? undefined)
    : undefined;
}

function compareOpenClawVersions(leftVersion, rightVersion) {
  const comparison = compareReleaseVersions(leftVersion, rightVersion);
  if (comparison === null) {
    throw new Error(`cannot compare OpenClaw versions: ${leftVersion} ${rightVersion}`);
  }
  return comparison;
}

function normalizeTargetContextRef(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  return raw.replace(/^refs\/heads\//u, "");
}

function isEarlierStableSameReleaseMonth(params) {
  const { baseline, candidate } = params;
  return (
    baseline?.channel === "stable" &&
    baseline.year === candidate.year &&
    baseline.month === candidate.month &&
    compareOpenClawVersions(baseline.version, candidate.version) < 0
  );
}

function isExtendedStableTrain(parsed) {
  return parsed !== undefined && classifyReleaseTrain(parsed) === "extended-stable";
}

function newestExtendedStablePredecessor(candidate, newestFirstStable) {
  return newestFirstStable.find(
    (version) =>
      isExtendedStableTrain(parseVersion(version)) &&
      compareOpenClawVersions(version, candidate.version) < 0,
  );
}

function isExtendedStablePredecessor(params) {
  const { baseline, candidate } = params;
  return (
    isExtendedStableTrain(baseline) &&
    isExtendedStableTrain(candidate) &&
    compareOpenClawVersions(baseline.version, candidate.version) < 0
  );
}

export function resolveReleaseUpgradeBaseline(candidateVersion, publishedVersions, context = {}) {
  const targetContextRef = normalizeTargetContextRef(context.targetContextRef);
  const candidate = parseVersion(candidateVersion);
  if (!candidate) {
    throw new Error(`invalid candidate OpenClaw version: ${String(candidateVersion ?? "").trim()}`);
  }
  const allPublished = [
    ...new Set(
      publishedVersions
        .filter((version) => typeof version === "string")
        .map((version) => version.trim()),
    ),
  ].filter(Boolean);
  if (context.candidatePublished && !allPublished.includes(candidate.version)) {
    throw new Error(`published candidate ${candidate.version} is absent from npm versions`);
  }

  const published = allPublished
    .filter((version) => parseVersion(version)?.channel === "stable")
    .toSorted((left, right) => compareOpenClawVersions(right, left));
  const requestedBaseline = parseVersion(context.previousVersion);
  if (context.previousVersion !== undefined && !requestedBaseline) {
    throw new Error("previous_version must be a published stable predecessor");
  }

  if (!targetContextRef.startsWith("extended-stable/")) {
    const baseline =
      requestedBaseline?.version ??
      (isExtendedStableTrain(candidate)
        ? newestExtendedStablePredecessor(candidate, published)
        : undefined) ??
      published.find((version) => compareOpenClawVersions(version, candidate.version) < 0);
    if (
      !baseline ||
      !published.includes(baseline) ||
      compareOpenClawVersions(baseline, candidate.version) >= 0
    ) {
      throw new Error(
        requestedBaseline
          ? `previous_version ${requestedBaseline.version} is not a published stable predecessor of ${candidate.version}`
          : `no published stable OpenClaw baseline predates candidate ${candidate.version}`,
      );
    }
    return `openclaw@${baseline}`;
  }

  const line = /^extended-stable\/(?<year>\d{4})\.(?<month>[1-9]\d?)\.33$/u.exec(
    targetContextRef,
  )?.groups;
  if (!line) {
    throw new Error(`invalid frozen extended-stable context: ${targetContextRef}`);
  }

  if (
    candidate.channel !== "stable" ||
    candidate.correctionNumber !== undefined ||
    candidate.year !== Number(line.year) ||
    candidate.month !== Number(line.month) ||
    candidate.patch < 33
  ) {
    throw new Error(
      `candidate ${candidate.version} is incompatible with frozen extended-stable context ${targetContextRef}`,
    );
  }

  const isFrozenLinePredecessor = (version) => {
    const baseline = parseVersion(version);
    return (
      isEarlierStableSameReleaseMonth({ baseline, candidate }) ||
      isExtendedStablePredecessor({ baseline, candidate })
    );
  };
  const baseline =
    requestedBaseline?.version ??
    newestExtendedStablePredecessor(candidate, published) ??
    published.find((version) =>
      isEarlierStableSameReleaseMonth({ baseline: parseVersion(version), candidate }),
    );
  if (!baseline || !published.includes(baseline) || !isFrozenLinePredecessor(baseline)) {
    throw new Error(
      requestedBaseline
        ? `previous_version ${requestedBaseline.version} is not a published stable predecessor of ${candidate.version} on ${targetContextRef}`
        : `no published stable baseline from the frozen release month or extended-stable line predates candidate ${candidate.version} on ${targetContextRef}`,
    );
  }
  return `openclaw@${baseline}`;
}

function primaryQualificationBaseline(candidateVersion, survivorVersions) {
  const candidate = parseVersion(candidateVersion);
  const newestFirst = survivorVersions.toSorted((left, right) =>
    compareOpenClawVersions(right, left),
  );
  return (
    (isExtendedStableTrain(candidate)
      ? newestExtendedStablePredecessor(candidate, newestFirst)
      : undefined) ?? newestFirst[0]
  );
}

export function validateQualificationBaselines(value, context = {}) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== 2 ||
    !Object.hasOwn(value, "upgradeBaseline") ||
    !Object.hasOwn(value, "upgradeSurvivorBaselines") ||
    !Array.isArray(value.upgradeSurvivorBaselines) ||
    value.upgradeSurvivorBaselines.length < 1 ||
    value.upgradeSurvivorBaselines.length > 32
  ) {
    throw new Error(
      "qualification baselines require an exact upgrade baseline and bounded survivor list",
    );
  }
  const specs = [value.upgradeBaseline, ...value.upgradeSurvivorBaselines];
  const versions = specs.map((spec) => {
    const version = typeof spec === "string" && spec.startsWith("openclaw@") ? spec.slice(9) : "";
    if (parseVersion(version)?.channel !== "stable" || parseVersion(version)?.version !== version) {
      throw new Error("qualification baselines must be exact stable OpenClaw versions");
    }
    return version;
  });
  if (
    !value.upgradeSurvivorBaselines.includes(value.upgradeBaseline) ||
    new Set(value.upgradeSurvivorBaselines).size !== value.upgradeSurvivorBaselines.length
  ) {
    throw new Error(
      "qualification survivor baselines must be unique and include the upgrade baseline",
    );
  }
  if (context.candidateVersion) {
    for (const previousVersion of versions) {
      resolveReleaseUpgradeBaseline(context.candidateVersion, versions, {
        previousVersion,
        targetContextRef: context.targetContextRef,
      });
    }
    if (
      value.upgradeBaseline !==
      `openclaw@${primaryQualificationBaseline(context.candidateVersion, versions.slice(1))}`
    ) {
      throw new Error(
        "qualification upgrade baseline must be the newest selected predecessor of the candidate's release train",
      );
    }
  }
  return {
    upgradeBaseline: value.upgradeBaseline,
    upgradeSurvivorBaselines: value.upgradeSurvivorBaselines.toSorted(compareAscii),
  };
}

export function resolveQualificationBaselines({
  candidateVersion,
  targetContextRef,
  publishedVersions,
  oldestSupportedVersion,
}) {
  if (
    oldestSupportedVersion !== null &&
    parseVersion(oldestSupportedVersion)?.channel !== "stable"
  ) {
    throw new Error(
      "qualification requires the candidate-owned oldest-supported version or explicit null",
    );
  }
  const upgradeBaseline = resolveReleaseUpgradeBaseline(candidateVersion, publishedVersions, {
    targetContextRef,
  });
  const candidate = parseVersion(candidateVersion);
  const compatible = [...new Set(publishedVersions)].filter(
    (version) =>
      parseVersion(version)?.channel === "stable" &&
      compareOpenClawVersions(version, candidateVersion) < 0,
  );
  const newestFirst = compatible.toSorted((left, right) => compareOpenClawVersions(right, left));
  const baselines = [upgradeBaseline];
  if (normalizeTargetContextRef(targetContextRef).startsWith("extended-stable/")) {
    const sameMonth = newestFirst.find((version) =>
      isEarlierStableSameReleaseMonth({ baseline: parseVersion(version), candidate }),
    );
    if (sameMonth) {
      baselines.push(`openclaw@${sameMonth}`);
    }
  } else {
    baselines.push(
      ...newestFirst
        .filter((version) => classifyReleaseTrain(parseVersion(version)) === "stable")
        .slice(0, 2)
        .map((version) => `openclaw@${version}`),
    );
    const extended = newestExtendedStablePredecessor(candidate, newestFirst);
    if (extended) {
      baselines.push(`openclaw@${extended}`);
    }
    if (
      oldestSupportedVersion !== null &&
      compareOpenClawVersions(oldestSupportedVersion, candidateVersion) < 0
    ) {
      if (!compatible.includes(oldestSupportedVersion)) {
        throw new Error("candidate-owned oldest-supported baseline is not published");
      }
      baselines.push(`openclaw@${oldestSupportedVersion}`);
    }
  }
  return validateQualificationBaselines(
    {
      upgradeBaseline,
      upgradeSurvivorBaselines: [...new Set(baselines)],
    },
    { candidateVersion, targetContextRef },
  );
}

export function parseArgs(argv) {
  const args = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) {
      break;
    }
    if (!arg.startsWith("--")) {
      throw new Error(`unexpected argument: ${arg}`);
    }
    const key = arg.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("-")) {
      throw new Error(`missing value for --${key}`);
    }
    args.set(key, value);
    index += 1;
  }
  return args;
}

function readPublishedVersions(args) {
  const versionsJson = args.get("versions-json");
  if (versionsJson) {
    const parsed = JSON.parse(readFileSync(versionsJson, "utf8"));
    if (!Array.isArray(parsed)) {
      throw new Error(`npm versions list must be a JSON array: ${versionsJson}`);
    }
    return parsed;
  }
  return queryPublishedVersions();
}

function npmFailureReason(cause, timeout) {
  if (cause?.code === "ETIMEDOUT") {
    return `timed out after ${timeout} ms`;
  }
  if (["ENOENT", "EACCES", "EPERM", "ENOEXEC"].includes(cause?.code)) {
    return `cannot launch npm (${cause.code})`;
  }
  return Number.isInteger(cause?.status)
    ? `npm exited with status ${cause.status}`
    : "npm command failed";
}

export function queryPublishedVersions() {
  const timeout = Number(process.env.OPENCLAW_RELEASE_BASELINE_NPM_TIMEOUT_MS ?? 30_000);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) {
    throw new Error(
      "OPENCLAW_RELEASE_BASELINE_NPM_TIMEOUT_MS must be an integer from 1 to 2147483647",
    );
  }
  const attempts = 3;
  for (let attempt = 1; ; attempt++) {
    const cache = mkdtempSync(join(tmpdir(), "openclaw-baseline-"));
    let raw;
    try {
      raw = execFileSync(
        "npm",
        [
          "view",
          "openclaw",
          "versions",
          "--json",
          "--silent",
          "--prefer-online",
          "--fetch-retries=0",
          `--cache=${cache}`,
        ],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "inherit"],
          timeout,
          killSignal: "SIGKILL",
        },
      );
    } catch (cause) {
      if (attempt === attempts) {
        throw new Error(
          `npm view openclaw versions failed after ${attempts} attempts: ${npmFailureReason(cause, timeout)}`,
          { cause },
        );
      }
      console.error(`npm view openclaw versions failed (attempt ${attempt}/${attempts}); retrying`);
      continue;
    } finally {
      rmSync(cache, { recursive: true, force: true });
    }
    const parsed = JSON.parse(raw);
    if (
      !Array.isArray(parsed) ||
      !parsed.length ||
      !parsed.every((v) => typeof v === "string" && v.trim())
    ) {
      throw new Error("npm returned an invalid openclaw versions payload");
    }
    return parsed;
  }
}

const isMain = process.argv[1] ? fileURLToPath(import.meta.url) === process.argv[1] : false;

if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const candidateVersion = args.get("candidate-version");
  if (!candidateVersion) {
    throw new Error("--candidate-version is required");
  }
  const targetContextRef = args.get("target-context-ref");
  if (args.has("qualification-baselines-json")) {
    const baselines = validateQualificationBaselines(
      JSON.parse(args.get("qualification-baselines-json")),
      { candidateVersion, targetContextRef },
    );
    process.stdout.write(`${JSON.stringify(baselines)}\n`);
    process.exit(0);
  }
  const publishedVersions = readPublishedVersions(args);
  const previousVersion = args.get("previous-version");
  const baseline = resolveReleaseUpgradeBaseline(candidateVersion, publishedVersions, {
    candidatePublished: args.get("candidate-published") === "true",
    ...(previousVersion ? { previousVersion } : {}),
    ...(targetContextRef ? { targetContextRef } : {}),
  });
  process.stdout.write(`${baseline}\n`);
}
