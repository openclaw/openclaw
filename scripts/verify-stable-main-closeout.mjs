#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { loadReleaseChangelog } from "./lib/release-changelog.mjs";
import {
  findAppcastWithdrawal,
  requiresThinMacArtifacts,
  requiresLinuxUpdaterObservation,
  verifyReleaseEvidenceChecksum,
  verifyStableMainCloseout,
} from "./lib/stable-release-closeout.mjs";
import { inspectLinuxUpdaterManifest } from "./linux-updater-manifest.mjs";
import { loadPublicationReleaseNotes } from "./render-github-release-notes.mts";

function parseArgs(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith("--")) {
      throw new Error(`unexpected argument: ${key}`);
    }
    if (key === "--stable-soak-waiver" || key === "--lane-waiver") {
      throw new Error(
        `${key} was removed. Closeout requires the original strict validation evidence; historical waiver-bearing receipt replay is unsupported, and a fresh run cannot replace its published binding.`,
      );
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("-")) {
      throw new Error(`${key} requires a value.`);
    }
    values.set(key.slice(2), value);
    index += 1;
  }

  const required = [
    "tag",
    "main-dir",
    "tag-dir",
    "release-json",
    "full-release-validation-run-id",
    "full-release-validation-run-attempt",
    "release-publish-run-id",
    "rollback-drill-id",
    "rollback-drill-date",
    "output",
  ];
  for (const key of required) {
    if (!values.has(key)) {
      throw new Error(`--${key} is required.`);
    }
  }
  return Object.fromEntries(values);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function readOptionalText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function gitSha(dir) {
  return execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
}

function main() {
  if (process.argv[2] === "verify-checksum") {
    if (process.argv.length !== 4) {
      throw new Error("usage: verify-stable-main-closeout.mjs verify-checksum <evidence-file>");
    }
    const path = resolve(process.argv[3]);
    verifyReleaseEvidenceChecksum({
      assetName: basename(path),
      assetBytes: readFileSync(path),
      checksum: readFileSync(`${path}.sha256`, "utf8"),
    });
    console.log(`release evidence checksum verified: ${basename(path)}`);
    return;
  }
  const args = parseArgs(process.argv.slice(2));
  const mainDir = resolve(args["main-dir"]);
  const tagDir = resolve(args["tag-dir"]);
  const tagPackageJson = readJson(resolve(tagDir, "package.json"));
  const tagVersion = args.tag.replace(/^v/u, "");
  const version =
    tagPackageJson.version === tagVersion.replace(/-[1-9]\d*$/u, "")
      ? tagPackageJson.version
      : tagVersion;
  const release = readJson(resolve(args["release-json"]));
  const existingManifest = args["existing-manifest"]
    ? readJson(resolve(args["existing-manifest"]))
    : undefined;
  // Signed feeds can land separately after the closeout merge. Keep release
  // metadata at the merge, but verify the feeds served at dispatch together.
  const appcastDir =
    args["recover-resumed-activation"] === "true" && !existingManifest
      ? resolve(args["dispatch-dir"])
      : mainDir;
  const thinMacAppcasts = requiresThinMacArtifacts(args.tag)
    ? {
        mainArm64Appcast: readOptionalText(resolve(appcastDir, "appcast-arm64.xml")),
        mainX86_64Appcast: readOptionalText(resolve(appcastDir, "appcast-x86_64.xml")),
        ...(args["published-appcast-arm64"]
          ? {
              publishedArm64Appcast: readFileSync(resolve(args["published-appcast-arm64"]), "utf8"),
            }
          : {}),
        ...(args["published-appcast-x86-64"]
          ? {
              publishedX86_64Appcast: readFileSync(
                resolve(args["published-appcast-x86-64"]),
                "utf8",
              ),
            }
          : {}),
      }
    : {};
  const repository = process.env.GITHUB_REPOSITORY ?? "openclaw/openclaw";
  const mainSha = gitSha(mainDir);
  const tagSha = gitSha(tagDir);
  const linuxUpdaterObservation = requiresLinuxUpdaterObservation({ release, existingManifest })
    ? inspectLinuxUpdaterManifest({ repository, carrierTag: args.tag })
    : undefined;
  const withdrawnCompanionAssets =
    linuxUpdaterObservation?.immutableManifest?.withdrawnCompanionAssets ?? [];
  if (withdrawnCompanionAssets.length > 0) {
    console.log(
      `Linux publication companion assets withdrawn from ${args.tag}: ${withdrawnCompanionAssets.join(", ")}`,
    );
  }
  const result = verifyStableMainCloseout({
    findAppcastWithdrawal: (withdrawnVersion) =>
      findAppcastWithdrawal(
        JSON.parse(
          execFileSync(
            "gh",
            [
              "api",
              `repos/${repository}/commits?sha=${existingManifest ? "main" : gitSha(appcastDir)}&path=appcast.xml&per_page=100`,
            ],
            { encoding: "utf8" },
          ),
        ),
        withdrawnVersion,
      ),
    tag: args.tag,
    mainPackageJson: readJson(resolve(mainDir, "package.json")),
    tagPackageJson,
    mainRelease: loadReleaseChangelog({ rootDir: mainDir, version }),
    tagRelease:
      args["publication-tooling-root"] && args.tag === `v${version}`
        ? loadPublicationReleaseNotes({
            rootDir: tagDir,
            toolingRoot: args["publication-tooling-root"],
            targetSha: tagSha,
            tag: args.tag,
            version,
          })
        : loadReleaseChangelog({ rootDir: tagDir, version }),
    mainAppcast: readFileSync(resolve(appcastDir, "appcast.xml"), "utf8"),
    publishedAppcast: args["published-appcast"]
      ? readFileSync(resolve(args["published-appcast"]), "utf8")
      : undefined,
    ...thinMacAppcasts,
    release,
    linuxUpdaterObservation,
    releaseTagSha: tagSha,
    mainSha,
    fullReleaseValidationRunId: args["full-release-validation-run-id"],
    fullReleaseValidationRunAttempt: args["full-release-validation-run-attempt"],
    releasePublishRunId: args["release-publish-run-id"],
    rollbackDrillId: args["rollback-drill-id"],
    rollbackDrillDate: args["rollback-drill-date"],
    allowStaleRollbackDrill: args["allow-stale-rollback-drill"] === "true",
    recoverResumedActivation: args["recover-resumed-activation"] === "true",
    allowFailedPublishRecovery: args["allow-failed-publish-recovery"] === "true",
    publishRecovery: args["publish-recovery"]
      ? readJson(resolve(args["publish-recovery"]))
      : undefined,
    existingManifest,
    nowMs: Date.now(),
  });
  if (result.errors.length > 0 || !result.manifest) {
    throw new Error(`stable main closeout failed:\n- ${result.errors.join("\n- ")}`);
  }

  writeFileSync(resolve(args.output), `${JSON.stringify(result.manifest, null, 2)}\n`);
  console.log(`stable main closeout verified: ${args.tag}`);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
