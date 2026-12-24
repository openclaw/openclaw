#!/usr/bin/env node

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
  parsePackageDistContentInventory,
} from "../../lib/package-dist-inventory-contract.mts";
import {
  isUpdateCompatibilityChunk,
  supportsUpdateSchemas,
} from "../../lib/update-compat-contract.mjs";
import { readJson } from "./fixtures/common.mjs";

// Frozen candidates predating the recorded inventory retain their original fixture contract.
export const LEGACY_UPDATE_COMPAT_CHUNKS = [
  "shared-DTaQo6Hi.js",
  "shared-Y6bNiw2w.js",
  "shared-DFJEouXv.js",
];

// Candidates through 2026.10.5-beta.1 packed their inventory; later candidates leave it
// in the source tree, which this harness checkout carries as release tooling.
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
  // Verify recorded bytes before asking tar to read any package member.
  let manifest;
  if (options.version && options.metadataDir) {
    fs.mkdirSync(options.metadataDir);
    execFileSync("tar", [
      "-xzf",
      tarball,
      "-C",
      options.metadataDir,
      "package/package.json",
      "package/dist/build-info.json",
    ]);
    manifest = readJson(path.join(options.metadataDir, "package/package.json"));
  } else {
    manifest = JSON.parse(
      execFileSync("tar", ["-xOf", tarball, "package/package.json"], { encoding: "utf8" }),
    );
  }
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
  // The original lane's published baseline predates the recorded inventory.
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

function resolveFixturePaths(packageRoot) {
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

function updateFixtureContentInventory(paths, update) {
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
  // Change only fixture-authored members; unrelated corruption must remain detectable.
  writeJson(file, update(parsePackageDistContentInventory(content)));
}

export function removeLegacyUpdateCompatChunks(packageRoot, expectedMissingChunk = "") {
  const paths = resolveFixturePaths(packageRoot);
  const inventory = readJson(paths.inventory);
  if (!Array.isArray(inventory) || inventory.some((entry) => typeof entry !== "string")) {
    throw new Error("package fixture inventory is not a string array");
  }

  const recordedChunks = readFirstHopReleases(paths.root).flatMap((release) =>
    (release.chunks ?? []).map((chunk) => chunk.path),
  );
  if (
    recordedChunks.some(
      (name) =>
        typeof name !== "string" ||
        path.isAbsolute(name) ||
        name.includes("\\") ||
        name.split("/").includes(".."),
    )
  ) {
    throw new Error("package fixture compatibility inventory has an invalid path");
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
  // Harness records may name chunks this candidate never built; only its own bridges count.
  const bridges = recordedChunks.filter((name) => {
    const filePath = path.join(paths.root, "dist", name);
    return (
      /-[A-Za-z0-9_-]{8}\.m?js$/.test(name) &&
      fs.existsSync(filePath) &&
      isUpdateCompatibilityChunk(fs.readFileSync(filePath, "utf8"))
    );
  });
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

function futureFixtureVersion(sourceVersion, sequence) {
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
  // The unchanged compiled UI still carries the prepared artifact's opaque build ID.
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

function packageMembers(root) {
  const members = new Map();
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(file);
      } else {
        const bytes = entry.isSymbolicLink()
          ? `link:${fs.readlinkSync(file)}`
          : fs.readFileSync(file);
        members.set(
          path.relative(root, file).split(path.sep).join("/"),
          createHash("sha256").update(bytes).digest("hex"),
        );
      }
    }
  };
  visit(root);
  return new Map([...members].toSorted(([left], [right]) => left.localeCompare(right)));
}

function packTransformedFixture(candidateTarball, outputTarball, transform) {
  const source = path.resolve(candidateTarball);
  const output = path.resolve(outputTarball);
  if (source === output || fs.existsSync(output)) {
    throw new Error("future fixture output must be a new tarball path");
  }
  const root = fs.mkdtempSync(path.resolve(os.tmpdir(), "openclaw-future-update-"));
  try {
    const compression =
      process.platform === "linux" ? ["-I", "node update-fixture-gzip.mjs"] : ["-z"];
    execFileSync("tar", [...compression, "-xf", source, "-C", root], { cwd: import.meta.dirname });
    const packageRoot = path.join(root, "package");
    const sourceVersion = readJson(path.join(packageRoot, "package.json")).version;
    const before = packageMembers(packageRoot);
    const details = transform(packageRoot, sourceVersion);
    const after = packageMembers(packageRoot);
    execFileSync("tar", [...compression, "-cf", output, "-C", root, "package"], {
      cwd: import.meta.dirname,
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
  originalMetadataDir = "",
) {
  return {
    method: "candidate-same-schema-first-hop-fixture",
    ...packTransformedFixture(candidateTarball, outputTarball, (root, sourceVersion) => {
      if (originalMetadataDir) {
        fs.mkdirSync(path.join(originalMetadataDir, "dist"), { recursive: true });
        for (const file of [
          "package.json",
          "dist/build-info.json",
          PACKED_UPDATE_COMPAT_INVENTORY,
        ]) {
          const source = path.join(root, file);
          if (file !== PACKED_UPDATE_COMPAT_INVENTORY || fs.existsSync(source)) {
            fs.copyFileSync(source, path.join(originalMetadataDir, file));
          }
        }
      }
      stampFixtureVersion(root, futureFixtureVersion(sourceVersion, sequence));
    }),
  };
}

function packNegativeUpdateFixture(candidateTarball, outputTarball, expectedMissingChunk = "") {
  return {
    method: "candidate-missing-compatibility-fixture",
    ...packTransformedFixture(candidateTarball, outputTarball, (root) => ({
      removedCompatibilityChunks: removeLegacyUpdateCompatChunks(root, expectedMissingChunk),
    })),
  };
}

/**
 * A same-schema future fixture whose post-activation Doctor worker fails against
 * `stateDir`. Rehearsal runs the `doctor` command on copied state, so only the
 * Doctor that runs after activation fails, which must roll the activation back.
 */
export function packFailingDoctorUpdateFixture(
  candidateTarball,
  outputTarball,
  stateDir,
  sequence = 0,
) {
  return {
    method: "candidate-failing-post-activation-doctor-fixture",
    ...packTransformedFixture(candidateTarball, outputTarball, (root, sourceVersion) => {
      stampFixtureVersion(root, futureFixtureVersion(sourceVersion, sequence));
      const relative = "dist/infra/update-migrated-finalize.worker.js";
      const worker = path.join(root, relative);
      fs.writeFileSync(
        worker,
        `if (process.argv.includes("--doctor") && process.env.OPENCLAW_STATE_DIR === ${JSON.stringify(stateDir)}) { process.stderr.write("fixture: post-activation Doctor fails\\n"); process.exit(1); }\n${fs.readFileSync(worker, "utf8")}`,
      );
      const bytes = fs.readFileSync(worker);
      updateFixtureContentInventory(resolveFixturePaths(root), (entries) =>
        entries.map((entry) =>
          entry.path === relative
            ? createPackageDistContentInventoryEntry(
                entry.path,
                {
                  bytes: bytes.byteLength,
                  digest: createHash("sha256").update(bytes).digest("hex"),
                },
                fs.statSync(worker).mode,
              )
            : entry,
        ),
      );
    }),
  };
}

export function packFutureUpdateFixture(
  candidateTarball,
  outputTarball,
  sequence = 0,
  diagnosticsDir = "",
) {
  return {
    method: "candidate-same-schema-self-update-fixture",
    ...packTransformedFixture(candidateTarball, outputTarball, (root) => {
      const buildInfo = path.join(root, "dist/build-info.json");
      if (diagnosticsDir) {
        fs.copyFileSync(buildInfo, path.join(diagnosticsDir, "candidate-build-info.json"));
      }
      const details = markFutureUpdateFixture(root, sequence);
      if (diagnosticsDir) {
        fs.copyFileSync(buildInfo, path.join(diagnosticsDir, "future-build-info.json"));
      }
      return details;
    }),
  };
}

export function packUnsupportedAdmissionFixture(candidateTarball, outputTarball, sequence = 0) {
  return {
    method: "candidate-without-admission-marker-fixture",
    ...packTransformedFixture(candidateTarball, outputTarball, (root, sourceVersion) => {
      const manifestPath = path.join(root, "package.json");
      const manifest = readJson(manifestPath);
      if (manifest.openclaw?.updateAdmissionProtocol !== 1) {
        throw new Error("unsupported-admission fixture requires admission protocol 1 input");
      }
      delete manifest.openclaw.updateAdmissionProtocol;
      writeJson(manifestPath, manifest);
      stampFixtureVersion(root, futureFixtureVersion(sourceVersion, sequence));
    }),
  };
}

/**
 * A future plugin package. `targetVersion`, when given, is the core version it is served beside;
 * otherwise the plugin's own release is advanced, which matches only a core cut from that release.
 */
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
  const [mode, packageRoot, outputTarball, sequence, originalMetadataDir] = process.argv.slice(2);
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
          metadataDir: process.argv[6],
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
    "first-hop-tarball": (source, output, fixtureSequence) =>
      packFirstHopUpdateFixture(source, output, fixtureSequence, originalMetadataDir),
    "negative-tarball": packNegativeUpdateFixture,
    "future-tarball": (source, output, fixtureSequence) =>
      packFutureUpdateFixture(source, output, fixtureSequence, process.argv[6]),
    "unsupported-admission-tarball": packUnsupportedAdmissionFixture,
    "future-plugin-tarball": packFuturePluginFixture,
    // The v2026.9.7 extended-stable survivor calls this mode against trusted tooling.
    // Retire the alias with that frozen lane, retaining its Codex-only identity check.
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
      "usage: update-first-hop-package-fixtures.mjs pack-filename <npm-pack.json> OR <negative|future> <package-root> OR <first-hop-tarball|negative-tarball|future-tarball|unsupported-admission-tarball|future-plugin-tarball|future-runtime-tarball> <source.tgz> <new-output.tgz> [sequence0–9]",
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
