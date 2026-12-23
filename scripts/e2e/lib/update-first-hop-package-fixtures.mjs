#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveNpmJsonEntries } from "../../lib/npm-json-output.mts";
import {
  createPackageDistContentInventoryEntry,
  PACKAGE_DIST_CONTENT_INVENTORY_RELATIVE_PATH,
  PACKAGE_DIST_INVENTORY_RELATIVE_PATH,
  parsePackageDistContentInventory,
} from "../../lib/package-dist-inventory-contract.mts";
import {
  isUpdateCompatibilityChunk,
  supportsUpdateSchemas,
} from "../../lib/update-compat-contract.mjs";
import { readJson } from "./fixtures/common.mjs";

export const LEGACY_UPDATE_COMPAT_CHUNKS = [
  "shared-DTaQo6Hi.js",
  "shared-Y6bNiw2w.js",
  "shared-DFJEouXv.js",
];

const PACKED_UPDATE_COMPAT_INVENTORY = path.join("dist", "update-compat-inventory.json");
const HARNESS_UPDATE_COMPAT_INVENTORY = fileURLToPath(
  new URL("../../lib/update-compat-inventory.json", import.meta.url),
);

function readFirstHopReleases(packageRoot) {
  const packedPath = path.join(packageRoot, PACKED_UPDATE_COMPAT_INVENTORY);
  const inventoryPath = fs.existsSync(packedPath) ? packedPath : HARNESS_UPDATE_COMPAT_INVENTORY;
  if (!fs.existsSync(inventoryPath)) {
    return [];
  }
  const { releases } = readJson(inventoryPath);
  if (!Array.isArray(releases)) {
    throw new Error("package fixture compatibility inventory has no releases");
  }
  return releases;
}

export function listFirstHopSourceVersions(packageRoot, filter = "") {
  const releases = readFirstHopReleases(packageRoot);
  const target = readJson(path.join(packageRoot, "package.json")).openclaw?.schemaVersions;
  const versions = releases
    .filter((release) => supportsUpdateSchemas(release.schemaVersions, target))
    .map((release) => release.version);
  if (
    releases.length === 0 ||
    new Set(versions).size !== versions.length ||
    versions.some(
      (version) =>
        typeof version !== "string" || !/^\d{4}\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i.test(version),
    )
  ) {
    throw new Error("first-hop defaults require recorded release versions in the candidate");
  }
  const selected = filter.split(/[\s,]+/u).filter(Boolean);
  const unrecorded = selected.filter((version) => !versions.includes(version));
  if (unrecorded.length > 0) {
    const recorded = releases.some((release) => unrecorded.includes(release.version));
    throw new Error(
      `first-hop sources are ${recorded ? "unsupported by" : "not recorded in"} the candidate: ${unrecorded.join(", ")}`,
    );
  }
  return selected.length > 0 ? versions.filter((version) => selected.includes(version)) : versions;
}

export function inspectFirstHopSource(packageRoot, tarball, options = {}) {
  const releases = readFirstHopReleases(packageRoot);
  const integrity = `sha512-${createHash("sha512").update(fs.readFileSync(tarball)).digest("base64")}`;
  const release = options.version
    ? releases.find((entry) => entry.version === options.version)
    : releases.find((entry) => entry.integrity === integrity);
  if (options.version && (!release || release.integrity !== integrity)) {
    throw new Error(`first-hop source integrity mismatch for ${options.version}`);
  }
  const manifest = JSON.parse(
    execFileSync("tar", ["-xOf", tarball, "package/package.json"], { encoding: "utf8" }),
  );
  if (releases.some((entry) => entry.version === manifest.version) && !release) {
    throw new Error(`first-hop source integrity mismatch for ${manifest.version}`);
  }
  if (
    manifest.name !== "openclaw" ||
    typeof manifest.version !== "string" ||
    (release && manifest.version !== release.version)
  ) {
    throw new Error("first-hop source package identity does not match its recorded release");
  }
  const restartChunk = release?.chunks.find((chunk) =>
    chunk.imports.some(
      (entry) =>
        entry.owner === "src/cli/update-cli/update-command-service-command.ts" &&
        entry.exports.includes("resolveNodeRunner"),
    ),
  );
  const legacyMissingChunk =
    !release && manifest.version === "2026.8.2" ? "shared-Y6bNiw2w.js" : undefined;
  const expectedMissingChunk =
    options.expectedMissingChunk ?? restartChunk?.path ?? legacyMissingChunk ?? null;
  if (!release && !expectedMissingChunk) {
    throw new Error("unrecorded first-hop source requires an explicit expected missing chunk");
  }
  return {
    version: manifest.version,
    integrity,
    recorded: Boolean(release),
    bridgeFreeFirstHop: release?.chunks?.length === 0,
    expectedMissingChunk,
    negativeControl: expectedMissingChunk
      ? { status: "required", missingChunk: expectedMissingChunk }
      : {
          status: "not-applicable",
          reason: release?.chunks.length
            ? "no-recorded-lazy-service-restart-import"
            : "source-has-no-recorded-post-swap-imports",
        },
  };
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export function resolveFixturePaths(packageRoot) {
  const root = path.resolve(packageRoot);
  const packageJson = path.join(root, "package.json");
  const buildInfo = path.join(root, "dist", "build-info.json");
  const inventory = path.join(root, "dist", "postinstall-inventory.json");
  for (const filePath of [packageJson, buildInfo, inventory]) {
    if (!fs.statSync(filePath).isFile()) {
      throw new Error(`missing package fixture input: ${filePath}`);
    }
  }
  return { root, packageJson, buildInfo, inventory };
}

export function updateFixtureContentInventory(paths, update) {
  const file = path.join(paths.root, PACKAGE_DIST_CONTENT_INVENTORY_RELATIVE_PATH);
  let content;
  try {
    content = readJson(file);
  } catch (error) {
    if (
      error.code === "ENOENT" &&
      !readJson(paths.inventory).includes(PACKAGE_DIST_CONTENT_INVENTORY_RELATIVE_PATH)
    ) {
      return;
    }
    throw error;
  }
  writeJson(file, update(parsePackageDistContentInventory(content)));
}

export function removeLegacyUpdateCompatChunks(packageRoot, expectedMissingChunk = "") {
  const paths = resolveFixturePaths(packageRoot);
  const inventory = readJson(paths.inventory);
  if (!Array.isArray(inventory) || inventory.some((entry) => typeof entry !== "string")) {
    throw new Error("package fixture inventory is not a string array");
  }

  if (expectedMissingChunk) {
    if (
      path.isAbsolute(expectedMissingChunk) ||
      expectedMissingChunk.includes("\\") ||
      expectedMissingChunk.split("/").includes("..") ||
      !/-[A-Za-z0-9_-]{8}\.m?js$/.test(expectedMissingChunk)
    ) {
      throw new Error("package fixture expected missing chunk has an invalid path");
    }
  }
  const dist = path.join(paths.root, "dist");
  const bridges = [];
  if (!expectedMissingChunk) {
    visitPackageFiles(dist, (file, entry) => {
      if (
        entry.isFile() &&
        /\.m?js$/.test(file) &&
        isUpdateCompatibilityChunk(fs.readFileSync(file, "utf8"))
      ) {
        bridges.push(path.relative(dist, file).split(path.sep).join("/"));
      }
    });
  }
  const hasRecordedCompatibility =
    fs.existsSync(path.join(paths.root, PACKED_UPDATE_COMPAT_INVENTORY)) || bridges.length > 0;
  const chunks = new Set(
    expectedMissingChunk
      ? [expectedMissingChunk]
      : hasRecordedCompatibility
        ? bridges
        : LEGACY_UPDATE_COMPAT_CHUNKS,
  );
  const removed = [];
  for (const name of chunks) {
    const relativePath = `dist/${name}`;
    const filePath = path.join(paths.root, relativePath);
    if (!fs.existsSync(filePath) || !inventory.includes(relativePath)) {
      throw new Error(`package fixture is missing compatibility input: ${relativePath}`);
    }
    fs.rmSync(filePath);
    removed.push(relativePath);
  }
  writeJson(
    paths.inventory,
    inventory.filter((entry) => !removed.includes(entry)),
  );
  updateFixtureContentInventory(paths, (entries) =>
    entries.filter((entry) => !removed.includes(entry.path)),
  );
  return removed;
}

export function futureFixtureVersion(sourceVersion, sequence) {
  if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence > 9) {
    throw new Error("future fixture sequence must be an integer from 0 to 9");
  }
  const firstHop = /^(\d{4})\.(\d+)\.(\d+)-first-hop\.\d+$/u.exec(sourceVersion);
  if (firstHop) {
    return `${firstHop[1]}.${firstHop[2]}.${firstHop[3]}-first-hop.${sequence}`;
  }
  const release = /^(\d{4})\.(\d+)\.(\d+)(?:-[a-z0-9]+(?:[.-][a-z0-9]+)*)?$/iu.exec(sourceVersion);
  if (!release) {
    throw new Error("future fixture requires a calendar-version source package");
  }
  return `${release[1]}.${release[2]}.${Number(release[3]) + 1}-first-hop.${sequence}`;
}

export function stampFixtureVersion(packageRoot, version) {
  const paths = resolveFixturePaths(packageRoot);
  const packageJson = readJson(paths.packageJson);
  const buildInfo = readJson(paths.buildInfo);
  packageJson.version = version;
  buildInfo.version = version;
  writeJson(paths.packageJson, packageJson);
  writeJson(paths.buildInfo, buildInfo);
  updateFixtureContentInventory(paths, (entries) => {
    const bytes = fs.readFileSync(paths.buildInfo);
    return entries.map((entry) =>
      entry.path === "dist/build-info.json"
        ? createPackageDistContentInventoryEntry(
            entry.path,
            { bytes: bytes.byteLength, digest: createHash("sha256").update(bytes).digest("hex") },
            fs.statSync(paths.buildInfo).mode,
          )
        : entry,
    );
  });
}

export function markFutureUpdateFixture(packageRoot, sequence = 0) {
  const version = futureFixtureVersion(
    readJson(path.join(packageRoot, "package.json")).version,
    sequence,
  );
  const removedCompatibilityChunks = removeLegacyUpdateCompatChunks(packageRoot);
  stampFixtureVersion(packageRoot, version);
  return {
    removedCompatibilityChunks,
    retainedLegacyCompatibilityChunks: LEGACY_UPDATE_COMPAT_CHUNKS.filter((name) =>
      fs.existsSync(path.join(packageRoot, "dist", name)),
    ),
  };
}

function visitPackageFiles(directory, visit) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      visitPackageFiles(file, visit);
    } else {
      visit(file, entry);
    }
  }
}

function packageMembers(root) {
  const members = new Map();
  visitPackageFiles(root, (file, entry) => {
    const bytes = entry.isSymbolicLink() ? `link:${fs.readlinkSync(file)}` : fs.readFileSync(file);
    members.set(
      path.relative(root, file).split(path.sep).join("/"),
      createHash("sha256").update(bytes).digest("hex"),
    );
  });
  return new Map([...members].toSorted(([left], [right]) => left.localeCompare(right)));
}

export function packTransformedFixture(candidateTarball, outputTarball, transform) {
  const source = path.resolve(candidateTarball);
  const output = path.resolve(outputTarball);
  if (source === output || fs.existsSync(output)) {
    throw new Error("future fixture output must be a new tarball path");
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-future-update-"));
  try {
    execFileSync("tar", ["-xzf", source, "-C", root]);
    const packageRoot = path.join(root, "package");
    const sourceVersion = readJson(path.join(packageRoot, "package.json")).version;
    const before = packageMembers(packageRoot);
    const details = transform(packageRoot, sourceVersion);
    const after = packageMembers(packageRoot);
    const compression = process.platform === "linux" ? ["-I", "gzip -1"] : ["-z"];
    execFileSync("tar", [...compression, "-cf", output, "-C", root, "package"], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    return {
      sourceVersion,
      targetVersion: readJson(path.join(packageRoot, "package.json")).version,
      sourceSha256: createHash("sha256").update(fs.readFileSync(source)).digest("hex"),
      targetSha256: createHash("sha256").update(fs.readFileSync(output)).digest("hex"),
      members: {
        sourceSha256: createHash("sha256")
          .update(JSON.stringify([...before]))
          .digest("hex"),
        targetSha256: createHash("sha256")
          .update(JSON.stringify([...after]))
          .digest("hex"),
        changes: [...new Set([...before.keys(), ...after.keys()])]
          .toSorted((left, right) => left.localeCompare(right))
          .filter((name) => before.get(name) !== after.get(name))
          .map((name) => ({
            path: name,
            before: before.get(name) ?? null,
            after: after.get(name) ?? null,
          })),
      },
      ...details,
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

export function packFirstHopUpdateFixture(
  candidateTarball,
  outputTarball,
  sequence = 0,
  targetVersion = "",
) {
  return {
    method: "candidate-same-schema-first-hop-fixture",
    ...packTransformedFixture(candidateTarball, outputTarball, (root, sourceVersion) => {
      stampFixtureVersion(root, targetVersion || futureFixtureVersion(sourceVersion, sequence));
    }),
  };
}

const sealedWorkers = [
  "dist/managed-handoff-runtime.mjs",
  "dist/package-update-activation-recovery.mjs",
  "dist/managed-handoff-postgres-bridge.worker.mjs",
];

function packWorkerFreeFixture(candidateTarball, outputTarball) {
  const receipt = packTransformedFixture(candidateTarball, outputTarball, (root) => {
    const paths = resolveFixturePaths(root);
    const inventory = readJson(paths.inventory);
    const contentFile = path.join(root, PACKAGE_DIST_CONTENT_INVENTORY_RELATIVE_PATH);
    const content = readJson(contentFile);
    const entries = parsePackageDistContentInventory(content);
    const present = sealedWorkers.filter((file) => fs.existsSync(path.join(root, file)));
    assert.ok(
      present.length === 0 || present.length === sealedWorkers.length,
      "partial sealed worker set",
    );
    for (const names of [inventory, entries.map((entry) => entry.path)]) {
      assert.deepEqual(
        names.filter((name) => sealedWorkers.includes(name)).toSorted(),
        present.toSorted(),
        "sealed worker inventory mismatch",
      );
    }
    if (present.length) {
      for (const file of present) {
        fs.unlinkSync(path.join(root, file));
      }
      writeJson(
        paths.inventory,
        inventory.filter((name) => !present.includes(name)),
      );
      writeJson(
        contentFile,
        content.filter((entry) => !present.includes(entry.path)),
      );
    }
    return { removedSealedWorkers: present };
  });
  const expected = receipt.removedSealedWorkers.length
    ? [
        ...sealedWorkers,
        PACKAGE_DIST_INVENTORY_RELATIVE_PATH,
        PACKAGE_DIST_CONTENT_INVENTORY_RELATIVE_PATH,
      ]
    : [];
  assert.deepEqual(
    receipt.members.changes.map((change) => change.path).toSorted(),
    expected.toSorted(),
  );
  return receipt;
}

function packNegativeUpdateFixture(candidateTarball, outputTarball, expectedMissingChunk = "") {
  return {
    method: "candidate-missing-compatibility-fixture",
    ...packTransformedFixture(candidateTarball, outputTarball, (root) => ({
      removedCompatibilityChunks: removeLegacyUpdateCompatChunks(root, expectedMissingChunk),
    })),
  };
}

export function packFutureUpdateFixture(candidateTarball, outputTarball, sequence = 0) {
  return {
    method: "candidate-same-schema-self-update-fixture",
    ...packTransformedFixture(candidateTarball, outputTarball, (root) =>
      markFutureUpdateFixture(root, sequence),
    ),
  };
}

export function packUnsupportedAdmissionFixture(candidateTarball, outputTarball, sequence = 0) {
  return {
    method: "candidate-without-update-admission-fixture",
    ...packTransformedFixture(candidateTarball, outputTarball, (root, sourceVersion) => {
      const manifestPath = path.join(root, "package.json");
      const manifest = readJson(manifestPath);
      if (manifest.openclaw?.updateAdmissionProtocol !== 1) {
        throw new Error("unsupported-admission fixture requires admission protocol 1 input");
      }
      delete manifest.openclaw.updateAdmissionProtocol;
      writeJson(manifestPath, manifest);
      const paths = resolveFixturePaths(root);
      const removed = new Set();
      for (const file of fs.readdirSync(path.join(root, "dist"))) {
        if (/^check-release(?:-[\w-]+)?\.m?js$/u.test(file)) {
          const relative = "dist/" + file;
          fs.rmSync(path.join(root, relative));
          removed.add(relative);
        }
      }
      if (removed.size > 0) {
        writeJson(
          paths.inventory,
          readJson(paths.inventory).filter((entry) => !removed.has(entry)),
        );
        updateFixtureContentInventory(paths, (entries) =>
          entries.filter((entry) => !removed.has(entry.path)),
        );
      }
      stampFixtureVersion(root, futureFixtureVersion(sourceVersion, sequence));
    }),
  };
}

export function packFuturePluginFixture(
  candidateTarball,
  outputTarball,
  sequence = 0,
  expectedName = "",
  targetVersion = "",
) {
  const receipt = packTransformedFixture(candidateTarball, outputTarball, (root, sourceVersion) => {
    const version = targetVersion || futureFixtureVersion(sourceVersion, sequence);
    const manifestPath = path.join(root, "package.json");
    const manifest = readJson(manifestPath);
    if (
      typeof manifest.name !== "string" ||
      !manifest.name.startsWith("@openclaw/") ||
      (expectedName && manifest.name !== expectedName)
    ) {
      throw new Error("future plugin fixture requires " + (expectedName || "an @openclaw package"));
    }
    if (
      typeof manifest.version !== "string" ||
      !/^\d{4}\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[a-z0-9]+(?:[.-][a-z0-9]+)*)?$/iu.test(
        manifest.version,
      ) ||
      manifest.openclaw?.build?.openclawVersion !== sourceVersion
    ) {
      throw new Error("plugin package version and OpenClaw build cohort must match");
    }
    manifest.version = version;
    manifest.openclaw.build.openclawVersion = version;
    writeJson(manifestPath, manifest);
    return { name: manifest.name };
  });
  return {
    method:
      receipt.name === "@openclaw/codex"
        ? "candidate-same-schema-runtime-fixture"
        : "candidate-same-schema-plugin-fixture",
    ...receipt,
  };
}

function main() {
  const [mode, packageRoot, outputTarball, sequence] = process.argv.slice(2);
  if (mode === "pack-filename" && packageRoot) {
    const entries = resolveNpmJsonEntries(readJson(packageRoot));
    const entry = entries[0];
    if (
      entries.length !== 1 ||
      !entry ||
      typeof entry !== "object" ||
      !("filename" in entry) ||
      typeof entry.filename !== "string" ||
      !entry.filename
    ) {
      throw new Error(
        `first-hop npm pack JSON must contain exactly one package result with a filename: ${packageRoot}`,
      );
    }
    process.stdout.write(entry.filename);
    return;
  }
  if (mode === "sources" && packageRoot) {
    process.stdout.write(`${listFirstHopSourceVersions(packageRoot, outputTarball).join("\n")}\n`);
    return;
  }
  if (mode === "source" && packageRoot && outputTarball) {
    process.stdout.write(
      `${JSON.stringify(
        inspectFirstHopSource(packageRoot, outputTarball, {
          version: sequence || undefined,
          expectedMissingChunk: sequence
            ? undefined
            : process.env.OPENCLAW_UPDATE_FIRST_HOP_EXPECTED_MISSING_CHUNK,
        }),
        null,
        2,
      )}\n`,
    );
    return;
  }
  const packers = {
    "first-hop-tarball": packFirstHopUpdateFixture,
    "worker-free-tarball": packWorkerFreeFixture,
    "negative-tarball": packNegativeUpdateFixture,
    "future-tarball": packFutureUpdateFixture,
    "unsupported-admission-tarball": packUnsupportedAdmissionFixture,
    "future-plugin-tarball": packFuturePluginFixture,
    "future-runtime-tarball": (source, output, fixtureSequence) =>
      packFuturePluginFixture(source, output, fixtureSequence, "@openclaw/codex"),
  };
  if (Object.hasOwn(packers, mode) && packageRoot && outputTarball) {
    const fixtureArg =
      mode === "negative-tarball"
        ? (sequence ?? "")
        : sequence === undefined
          ? 0
          : Number(sequence);
    process.stdout.write(
      `${JSON.stringify(packers[mode](packageRoot, outputTarball, fixtureArg), null, 2)}\n`,
    );
    return;
  }
  if (!packageRoot || (mode !== "negative" && mode !== "future")) {
    throw new Error(
      "usage: update-first-hop-package-fixtures.mjs pack-filename <npm-pack.json> OR <negative|future> <package-root> OR <first-hop-tarball|worker-free-tarball|negative-tarball|future-tarball|unsupported-admission-tarball|future-plugin-tarball|future-runtime-tarball> <source.tgz> <new-output.tgz> [sequence0–9]",
    );
  }
  if (mode === "negative") {
    removeLegacyUpdateCompatChunks(packageRoot);
  } else {
    markFutureUpdateFixture(packageRoot);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main();
}
