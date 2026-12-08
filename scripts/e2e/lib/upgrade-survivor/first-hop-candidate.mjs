#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compareReleaseVersions } from "../../../lib/release-version.mjs";
import { validatePrepublishPluginRegistryArtifact } from "../../../prepublish-plugin-registry-artifact.mjs";
import {
  futureFixtureVersion,
  packFirstHopUpdateFixture,
  packFuturePluginFixture,
} from "../update-first-hop-package-fixtures.mjs";

// Preserve the selected source and schemas; only advance the synthetic build cohort.
export function firstHopCandidateVersion(sourceVersion, baselineVersion) {
  const comparison = compareReleaseVersions(sourceVersion, baselineVersion);
  if (comparison === null) {
    throw new Error("First-hop fixtures require release versions");
  }
  return comparison > 0 ? sourceVersion : futureFixtureVersion(baselineVersion, 0);
}

export function prepareFirstHopPackage(source, baselineVersion, outputRoot, registry) {
  const manifest = JSON.parse(
    execFileSync("tar", ["-xOf", source, "package/package.json"], { encoding: "utf8" }),
  );
  const targetVersion = firstHopCandidateVersion(manifest.version, baselineVersion);
  if (targetVersion === manifest.version) {
    return { tarball: source, targetVersion };
  }
  fs.mkdirSync(outputRoot, { recursive: true });
  const tarball = path.join(outputRoot, "candidate.tgz");
  const receipt = packFirstHopUpdateFixture(source, tarball, 0, targetVersion);
  if (!registry) {
    return { ...receipt, tarball };
  }
  const original = validatePrepublishPluginRegistryArtifact(registry).manifest;
  const registryDir = path.join(outputRoot, "registry");
  fs.mkdirSync(registryDir);
  const packages = original.packages.map((entry) => {
    const output = path.join(registryDir, entry.tarball);
    const transformed =
      entry.name === "openclaw"
        ? packFirstHopUpdateFixture(
            path.join(registry.artifactDir, entry.tarball),
            output,
            0,
            targetVersion,
          )
        : packFuturePluginFixture(
            path.join(registry.artifactDir, entry.tarball),
            output,
            0,
            entry.name,
            targetVersion,
          );
    return { ...entry, version: targetVersion, sha256: transformed.targetSha256 };
  });
  const bytes = `${JSON.stringify({ ...original, candidateVersion: targetVersion, packages }, null, 2)}\n`;
  fs.writeFileSync(path.join(registryDir, "prepublish-plugin-registry.json"), bytes);
  return {
    ...receipt,
    tarball,
    registryDir,
    manifestSha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

export function prepareFirstHopGit(gitDir, candidate, baselineVersion, index) {
  const git = (...args) =>
    execFileSync("git", ["--git-dir", gitDir, ...args], { encoding: "utf8" }).trim();
  const manifest = JSON.parse(git("show", `${candidate}:package.json`));
  const targetVersion = firstHopCandidateVersion(manifest.version, baselineVersion);
  if (targetVersion === manifest.version) {
    return { candidate, targetVersion };
  }
  const env = {
    ...process.env,
    GIT_INDEX_FILE: index,
    GIT_AUTHOR_NAME: "Upgrade survivor",
    GIT_AUTHOR_EMAIL: "upgrade-survivor@example.invalid",
    GIT_COMMITTER_NAME: "Upgrade survivor",
    GIT_COMMITTER_EMAIL: "upgrade-survivor@example.invalid",
  };
  const writeGit = (args, input) =>
    execFileSync("git", ["--git-dir", gitDir, ...args], { env, input, encoding: "utf8" }).trim();
  try {
    writeGit(["read-tree", candidate]);
    const blob = writeGit(
      ["hash-object", "-w", "--stdin"],
      `${JSON.stringify({ ...manifest, version: targetVersion }, null, 2)}\n`,
    );
    writeGit(["update-index", "--cacheinfo", `100644,${blob},package.json`]);
    const tree = writeGit(["write-tree"]);
    const stamped = writeGit([
      "commit-tree",
      tree,
      "-p",
      candidate,
      "-m",
      "upgrade survivor: first-hop version fixture",
    ]);
    return {
      candidate: stamped,
      sourceCommit: candidate,
      sourceVersion: manifest.version,
      targetVersion,
    };
  } finally {
    fs.rmSync(index, { force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, source, baseline, output] = process.argv.slice(2);
  let receipt;
  if (mode === "git") {
    receipt = prepareFirstHopGit(source, baseline, output, process.argv[6]);
  } else if (mode === "package") {
    const registry = process.env.OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR;
    receipt = prepareFirstHopPackage(
      source,
      baseline,
      output,
      registry
        ? {
            artifactDir: registry,
            expectedCandidateVersion:
              process.env.OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_CANDIDATE_VERSION,
            expectedManifestSha256: process.env.OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_MANIFEST_SHA256,
            expectedSourceSha: process.env.OPENCLAW_DOCKER_E2E_SELECTED_SHA,
            requiredPackages: [],
          }
        : undefined,
    );
  } else {
    throw new Error("Expected package or git first-hop candidate fixture mode");
  }
  process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
}
