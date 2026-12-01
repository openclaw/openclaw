// Source-bound admission for the three intentionally uninstrumented helper modes.
// Keep tooling imports inside the host preparation function: the bare preload has
// no application dependencies and must not initialize a second product runtime.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { capturePackageTree, fileIdentity } from "./installed-recovery-observations.mjs";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const ordered = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const inside = (root, file) => file === root || file.startsWith(`${root}${path.sep}`);
const inputLimit = 32 * 1024 * 1024;
const fileLimit = 4 * 1024 * 1024;
const references = {
  current: "b8d78e052de278e6ad74182b3ae16a5d7a3690b439193ea5a56b3b3a97335011",
  historical: "5f2cc18f26292c6bcaf0cdaad22e25a872814865540d7e3a1311287b6812bca2",
};

// The host uses the canonical serializer; bare consumers hash those exact
// bytes, without loading lockfile tooling or trusting a freshly generated set.
export function readInstalledTerminalReference(role, encoded) {
  assert(Object.hasOwn(references, role));
  assert(typeof encoded === "string" && Buffer.byteLength(encoded) <= fileLimit);
  assert.equal(digest(encoded), references[role], "Unreviewed dependency reference");
  return JSON.parse(encoded);
}

// Reviewed emitted initialization and selected-call closures. These hashes are
// independent of carrier commits, fixture versions and unrelated UI/doc changes.
// A changed closure requires its source/dependency contract to be reviewed again.
const applications = {
  "sqlite-session": {
    entry: "dist/infra/sqlite-readonly-location.worker.js",
    entrySha256: "2dac12a17baaf8dbc55ab0e7fba1d626ea79516fc14b730eac7180e1b4f6dda0",
    sha256: "c14d5b9616441a65a0d7a22956b6595fa421280a9ca3dbc453b01d74c44d3816",
    // Cleanup warnings launch this manifest-resolved worker outside the import
    // graph. Admit its static closure with the caller, resolver and manifest.
    additionalRoots: {
      "dist/logging/logger-file.worker.js":
        "0e1a667e74397914f3b390fd38533284b9fad721c8b085ce7cff012859b288f3",
    },
    dynamic: {
      "dist/infra/sqlite-readonly-location.worker.js": {
        sha256: "2dac12a17baaf8dbc55ab0e7fba1d626ea79516fc14b730eac7180e1b4f6dda0",
        imports: [
          [
            142268,
            142342,
            "./sqlite-readonly-startup-metadata-live-read.worker-BBZWomsR.mjs",
            "dist/infra/sqlite-readonly-startup-metadata-live-read.worker-BBZWomsR.mjs",
          ],
          [
            142410,
            142497,
            "./sqlite-readonly-deferred-plugin-session-transcript-read.worker-BPnF6oCy.mjs",
            "dist/infra/sqlite-readonly-deferred-plugin-session-transcript-read.worker-BPnF6oCy.mjs",
          ],
          [
            142569,
            142650,
            "./sqlite-readonly-agent-delete-session-store-safety.kernel-CsQe5wl_.mjs",
            "dist/infra/sqlite-readonly-agent-delete-session-store-safety.kernel-CsQe5wl_.mjs",
          ],
          [
            142722,
            142787,
            "./sqlite-readonly-sqlite-page-cache.worker-ly5kkQwD.mjs",
            "dist/infra/sqlite-readonly-sqlite-page-cache.worker-ly5kkQwD.mjs",
          ],
          [
            142841,
            142913,
            "./sqlite-readonly-database-store-live-read.worker-sqNAj8K8.mjs",
            "dist/infra/sqlite-readonly-database-store-live-read.worker-sqNAj8K8.mjs",
          ],
          [
            142978,
            143054,
            "./sqlite-readonly-package-update-activation-immutable-Djb4vIGz.mjs",
            "dist/infra/sqlite-readonly-package-update-activation-immutable-Djb4vIGz.mjs",
          ],
          [
            148827,
            148895,
            "./sqlite-readonly-sqlite-snapshot-reclamation-B4LA0gF2.mjs",
            "dist/infra/sqlite-readonly-sqlite-snapshot-reclamation-B4LA0gF2.mjs",
          ],
          [
            154273,
            154325,
            "./sqlite-readonly-sqlite-json-Dkjlg0k9.mjs",
            "dist/infra/sqlite-readonly-sqlite-json-Dkjlg0k9.mjs",
          ],
          [
            154414,
            154477,
            "./sqlite-readonly-sqlite-snapshot-source-BlAJNdYv.mjs",
            "dist/infra/sqlite-readonly-sqlite-snapshot-source-BlAJNdYv.mjs",
          ],
        ],
      },
      "dist/infra/sqlite-readonly-startup-metadata-live-read.worker-BBZWomsR.mjs": {
        sha256: "7dc8d95851eb54b91f4e7081f3d041bf0a316703887b335f71e6861a97423f9d",
        imports: [
          [
            2440,
            2506,
            "./sqlite-readonly-update-run-admission.read-CIywPM3J.mjs",
            "dist/infra/sqlite-readonly-update-run-admission.read-CIywPM3J.mjs",
          ],
        ],
      },
      "dist/infra/sqlite-readonly-subsystem-tZRFiP1a.mjs": {
        sha256: "fd94f986b902a74069f72e6b9f4db8507355d5ac91680909a982dd59928786ee",
        imports: [
          [
            231368,
            231427,
            "./sqlite-readonly-logger-file-worker-DsP8YvF8.mjs",
            "dist/infra/sqlite-readonly-logger-file-worker-DsP8YvF8.mjs",
          ],
        ],
      },
    },
  },
  "finalizer-check": {
    entry: "dist/infra/update-migrated-finalize.worker.js",
    entrySha256: "8be4fa55bd4c906678201da3f307dd06047b8236fb39cf9c1f8b7d90e6241cf9",
    sha256: "f2ab1d2c2c0613a4220a6bfed7498de2723370b4b3c4885059d18b684fb0d880",
    dynamic: {
      "dist/infra/update-migrated-finalize.worker.js": {
        sha256: "8be4fa55bd4c906678201da3f307dd06047b8236fb39cf9c1f8b7d90e6241cf9",
        imports: [[9564, 9594, "../cli/daemon-cli.js", "dist/cli/daemon-cli.js"]],
      },
    },
  },
  "heartbeat-sqlite": {
    entry: "dist/state/openclaw-state-lease-heartbeat.worker.js",
    entrySha256: "7a382639e8f8bccf36e4bac74dd7fcd4683ebe990ccbd7bd7a3c803bdab7c56a",
    sha256: "7ae859f9921359bf3084045f349919dddf06e38c61e68248df70ee3e9bfeb3c1",
    // The observed clone-safe SQLite selection excludes the PostgreSQL loader.
    // No nested Worker initiates the GC-profile request/response callback.
    dynamic: {
      "dist/state/openclaw-state-lease-heartbeat.worker-subsystem-CtI4flXr.mjs": {
        sha256: "2f1c5991f8ca17f88f8bb67ea68b332f382020127206ce7d89b946d216a67377",
        imports: [
          [
            140512,
            140593,
            "./openclaw-state-lease-heartbeat.worker-logger-file-worker-CWL-cdAf.mjs",
            "dist/state/openclaw-state-lease-heartbeat.worker-logger-file-worker-CWL-cdAf.mjs",
          ],
        ],
      },
    },
  },
};

const schemas = {
  agent: "715f31e71846bd60e1accd95959ae8210a17b441117f5938c56ed3f46571c799",
  client: "961a307699f42a614abd5a5abcccf5df3a6d3c1ad660a8c8072372aef856a729",
  daemon: "2ae987e7ab0f92db7c248fc7da3acd6ef80050b52302a037fbaf71f6b3602ba4",
  memory: "ba6a348ded1aa0f141926fa848a0c867bc31eeeab388fda927cdde85e0f34219",
  state: "ad2d446aa341a04f40df58d376a0b629940feed34975525b2a8a354d7cef31d6",
};

/** Rebind host-prepared code identities to each stamped application's inventory. */
export function assertInstalledTerminalApplication(identity, prepared) {
  const roles = {};
  for (const [role, contract] of Object.entries(applications)) {
    const files = prepared.roles[role].files;
    assert(Array.isArray(files) && files.length <= 4096);
    for (const [file, sha256] of Object.entries(contract.additionalRoots ?? {})) {
      assert.equal(identity.files[file]?.sha256, sha256, "Additional application root changed");
    }
    assert.equal(digest(JSON.stringify(files)), contract.sha256, `Unreviewed ${role} closure`);
    assert.equal(identity.files[contract.entry]?.sha256, contract.entrySha256);
    for (const [file, size, sha256] of files) {
      assert.deepEqual(identity.files[file], { size, sha256 }, "Application closure changed");
    }
    roles[role] = contract.sha256;
  }
  assert.equal(prepared.assets.length, Object.keys(schemas).length);
  for (const [name, sha256] of Object.entries(schemas)) {
    const file = `dist/assets/sqlite-schema/sqlite-${name}-catalogs.json`;
    const asset = prepared.assets.find(([relative]) => relative === file);
    assert(asset && asset[2] === sha256);
    assert.deepEqual(identity.files[file], { size: asset[1], sha256 });
  }
  return { roles, assetsSha256: digest(JSON.stringify(prepared.assets)) };
}

/** Compare independent installs by content; physical custody stays in the receipt. */
export function readInstalledTerminalDependencyTree(root) {
  assert.equal(fs.realpathSync(root), root, "Dependency root must be physical");
  assert(fs.lstatSync(root).isDirectory(), "Dependency root must be a directory");
  const identity = fileIdentity(root);
  const rows = capturePackageTree(root);
  const content = rows.map((row) => {
    if (row.kind === "link") {
      const link = path.join(root, row.path);
      assert(
        inside(root, path.resolve(path.dirname(link), row.content)),
        "Dependency link leaves its admitted tree before resolving",
      );
      assert(inside(root, fs.realpathSync(link)), "Dependency link escapes its admitted tree");
    }
    return [row.path, row.kind, row.mode, row.content];
  });
  assert.equal(fileIdentity(root), identity, "Dependency root changed during capture");
  return { identity, entries: rows.length, sha256: digest(JSON.stringify(content)) };
}

/** First-main checkpoint: a separately reified stage must match qualified bytes. */
export function assertInstalledTerminalDependencyTree(root, expected) {
  const actual = readInstalledTerminalDependencyTree(path.join(root, "node_modules"));
  assert.equal(actual.entries, expected.entries, "Staged dependency tree changed");
  assert.equal(actual.sha256, expected.sha256, "Staged dependency tree changed");
  return actual;
}

/** Package metadata is consumed during VERSION initialization, not omitted code. */
export function readInstalledTerminalMetadata(root, identity) {
  const files = {};
  const contents = {};
  // Exact package scopes, VERSION and loaded-commit candidates for the admitted roots.
  // An earlier foreign candidate must not override the tarball's provenance.
  for (const relative of [
    "package.json",
    "dist/package.json",
    "dist/infra/package.json",
    "dist/state/package.json",
    "dist/logging/package.json",
    "../package.json",
    "../../package.json",
    "dist/build-info.json",
    "dist/infra/build-info.json",
    "dist/state/build-info.json",
    "build-info.json",
    "../build-info.json",
    ".buildstamp",
    ".runtime-postbuildstamp",
    "dist/.buildstamp",
    "dist/.runtime-postbuildstamp",
    "dist/infra/.buildstamp",
    "dist/infra/.runtime-postbuildstamp",
    "dist/state/.buildstamp",
    "dist/state/.runtime-postbuildstamp",
  ]) {
    const file = path.resolve(root, relative);
    let stat;
    try {
      stat = fs.lstatSync(file);
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
      files[relative] = null;
      continue;
    }
    assert(inside(root, file) && identity.files[relative], "Uninventoried version metadata");
    assert(stat.isFile() && !stat.isSymbolicLink() && stat.size <= fileLimit);
    const bytes = fs.readFileSync(file);
    assert.equal(bytes.length, stat.size);
    assert.equal(digest(bytes), identity.files[relative].sha256);
    files[relative] = digest(bytes);
    contents[relative] = bytes;
  }
  const manifest = JSON.parse(contents["package.json"].toString("utf8"));
  const build = JSON.parse(contents["dist/build-info.json"].toString("utf8"));
  assert.equal(manifest.name, "openclaw");
  assert.equal(manifest.version, identity.version);
  assert.deepEqual(build, identity.buildInfo);
  const schemaVersions = manifest.openclaw?.schemaVersions;
  for (const kind of ["state", "agent"]) {
    assert(
      Number.isSafeInteger(schemaVersions?.[kind]) && schemaVersions[kind] >= 0,
      `Invalid package schema version: ${kind}`,
    );
  }
  return {
    version: manifest.version,
    build,
    files,
    schemaVersions: { state: schemaVersions.state, agent: schemaVersions.agent },
  };
}

/** Host-only collection against explicit contracts; fixed application admission stays below. */
export async function collectInstalledTerminalApplication(
  root,
  identity,
  contracts,
  schemaDigests,
) {
  const { collectPackageDistImports } = await import("../../../lib/package-dist-imports.mjs");
  let bytesRead = 0;
  const sources = new Map();
  const read = (relative) => {
    if (sources.has(relative)) {
      return sources.get(relative);
    }
    const expected = identity.files[relative];
    assert(expected && !expected.symlink, "Missing regular application contract input");
    const file = path.resolve(root, relative);
    assert(inside(root, file) && fs.realpathSync(file) === file);
    const stat = fs.lstatSync(file);
    assert(stat.isFile() && stat.size <= fileLimit && sources.size < 4096);
    bytesRead += stat.size;
    assert(bytesRead <= inputLimit, "Application contract input limit exceeded");
    const bytes = fs.readFileSync(file);
    assert.equal(bytes.length, expected.size);
    assert.equal(digest(bytes), expected.sha256);
    const source = bytes.toString("utf8");
    assert(bytes.equals(Buffer.from(source)), "Application source is not exact UTF-8");
    sources.set(relative, source);
    return source;
  };
  const packageJsons = new Map();
  const packageScopes = new Set();
  const scopesFor = (file) => {
    assert(!path.posix.isAbsolute(file) && !file.split("/").includes(".."));
    // Match Node's nearest package scope, including an absent type. Reading only
    // the root manifest can misclassify a verified nested CommonJS package.
    let directory = path.posix.dirname(file);
    while (true) {
      const relative = path.posix.join(directory, "package.json");
      if (!packageScopes.has(relative)) {
        const stat = fs.lstatSync(path.resolve(root, relative), { throwIfNoEntry: false });
        if (stat) {
          packageJsons.set(relative, read(relative));
        } else {
          assert(!identity.files[relative], "Application package scope disappeared");
        }
        packageScopes.add(relative);
      }
      if (directory === ".") {
        return packageJsons;
      }
      directory = path.posix.dirname(directory);
    }
  };
  const roles = {};
  for (const [role, contract] of Object.entries(contracts)) {
    assert.equal(identity.files[contract.entry]?.sha256, contract.entrySha256);
    const pending = [contract.entry, ...Object.keys(contract.additionalRoots ?? {})];
    for (const [file, sha256] of Object.entries(contract.additionalRoots ?? {})) {
      assert.equal(identity.files[file]?.sha256, sha256, "Additional application root changed");
    }
    const selected = new Set();
    while (pending.length) {
      const file = pending.pop();
      if (selected.has(file)) {
        continue;
      }
      selected.add(file);
      const calls = contract.dynamic[file];
      if (calls) {
        assert.equal(identity.files[file]?.sha256, calls.sha256, "Selected importer changed");
      }
      const observedCalls = new Set();
      collectPackageDistImports({
        files: [file],
        packageJsons: scopesFor(file),
        readText: read,
        onImportOccurrence(occurrence) {
          assert(
            occurrence.kind !== "require" || !occurrence.importedPath,
            "Package-local CommonJS requires are unsupported in worker closures",
          );
          const eager = ["static-import", "static-export"].includes(occurrence.kind);
          const selectedCall = calls?.imports.find(([start]) => start === occurrence.start);
          if (selectedCall) {
            assert.deepEqual(
              [occurrence.kind, occurrence.end, occurrence.specifier, occurrence.importedPath],
              ["dynamic-import", ...selectedCall.slice(1)],
              "Selected dynamic edge changed",
            );
            observedCalls.add(occurrence.start);
          }
          if ((eager || selectedCall) && occurrence.importedPath) {
            pending.push(occurrence.importedPath);
          }
        },
      });
      assert.equal(observedCalls.size, calls?.imports.length ?? 0, "Selected call is absent");
    }
    assert(Object.keys(contract.dynamic).every((file) => selected.has(file)));
    const files = [...selected]
      .toSorted(ordered)
      .map((file) => [file, identity.files[file].size, identity.files[file].sha256]);
    assert.equal(digest(JSON.stringify(files)), contract.sha256, `Unreviewed ${role} closure`);
    roles[role] = { sha256: contract.sha256, files };
  }
  const assets = Object.entries(schemaDigests).map(([name, sha256]) => {
    const relative = `dist/assets/sqlite-schema/sqlite-${name}-catalogs.json`;
    read(relative);
    assert.equal(identity.files[relative].sha256, sha256);
    return [relative, identity.files[relative].size, sha256];
  });
  return { roles, assets, metadata: readInstalledTerminalMetadata(root, identity) };
}

/** Admit only the reviewed emitted application and its complete selected closures. */
export async function prepareInstalledTerminalApplication(root, identity) {
  return collectInstalledTerminalApplication(root, identity, applications, schemas);
}
