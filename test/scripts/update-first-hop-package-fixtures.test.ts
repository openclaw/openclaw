import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import {
  inspectFirstHopSource as inspectSource,
  LEGACY_UPDATE_COMPAT_CHUNKS as legacyChunks,
  listFirstHopSourceVersions as listSources,
  markFutureUpdateFixture as markFuture,
  packFirstHopUpdateFixture as packFirstHop,
  packFuturePluginFixture as packFuturePlugin,
  packFutureUpdateFixture as packFuture,
  packUnsupportedAdmissionFixture as packWithoutAdmission,
  removeLegacyUpdateCompatChunks as removeBridges,
} from "../../scripts/e2e/lib/update-first-hop-package-fixtures.mjs";
import {
  firstHopCandidateVersion,
  prepareFirstHopGit,
  prepareFirstHopPackage,
} from "../../scripts/e2e/lib/upgrade-survivor/first-hop-candidate.mjs";
import { writePackageDistInventory } from "../../scripts/lib/package-dist-inventory.ts";
import { UPDATE_COMPATIBILITY_CHUNK_HEADER as bridgeHeader } from "../../scripts/lib/update-compat-contract.mjs";
import { validatePrepublishPluginRegistryArtifact } from "../../scripts/prepublish-plugin-registry-artifact.mjs";
import { inspectControlUiRootAssets as inspectUi } from "../../src/infra/control-ui-assets.js";
import { collectPackageDistContentInventoryErrors as inventoryErrors } from "../../src/infra/package-dist-inventory.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { readJson, readJsonLines, runProcess } from "./upgrade-survivor-shard.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const sourceVersions = ["2026.9.1", "2026.9.2", "2026.9.3"];
const emptyFiles: Record<string, string> = {};
const legacyModuleSource = "export function resolveNodeRunner() {}\n";
const contentInventory = "dist/postinstall-content-inventory.json";

function writeJson(filePath: string, value: unknown) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

const tar = (...args: string[]) => execFileSync("tar", args);

function archive(root: string, output = path.join(root, "source.tgz")) {
  tar("-czf", output, "-C", root, "package");
  return output;
}

const member = (tarball: string, name: string) => tar("-xOf", tarball, `package/${name}`);

function writeFiles(root: string, files: Record<string, string>, mode?: number) {
  for (const [name, contents] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents, { mode });
  }
}

function makeSource(version: string, root = tempDirs.make("openclaw-first-hop-source-")) {
  writeJson(path.join(root, "package/package.json"), { name: "openclaw", version });
  writeJson(path.join(root, "package/dist/build-info.json"), { version });
  const tarball = archive(root);
  const integrity = `sha512-${createHash("sha512").update(fs.readFileSync(tarball)).digest("base64")}`;
  return { version, tarball, integrity };
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function recordedChunk(
  chunkPath: string,
  owner = "src/cli/update-cli/update-command-service-command.ts",
  exported = "resolveNodeRunner",
) {
  return { path: chunkPath, imports: [{ owner, exports: [exported] }] };
}

function makePackageFixture({
  root = tempDirs.make("openclaw-first-hop-package-"),
  schemaVersions = { state: 1, agent: 1 },
  bridges = true,
  distFiles = emptyFiles,
} = {}) {
  const version = "2026.8.1";
  writeJson(path.join(root, "package.json"), {
    name: "openclaw",
    version,
    dependencies: { "@openclaw/ai": "2026.8.1" },
    openclaw: { schemaVersions, updateAdmissionProtocol: 1 },
  });
  const files = {
    "build-info.json": JSON.stringify({ version, buildId: "old-build" }),
    ...Object.fromEntries((bridges ? legacyChunks : []).map((name) => [name, legacyModuleSource])),
    "index.js": "export {};\n",
    ...distFiles,
  };
  writeFiles(path.join(root, "dist"), files);
  const inventory = Object.keys(files).map((name) => `dist/${name}`);
  writeJson(path.join(root, "dist/postinstall-inventory.json"), inventory);
  return root;
}

it("excludes newer-schema sources while retaining supported releases", () => {
  const root = makePackageFixture();
  writeJson(path.join(root, "dist/update-compat-inventory.json"), {
    releases: [
      { version: "2026.9.1", schemaVersions: { state: 1, agent: 1 } },
      { version: "2026.10.1-beta.1", schemaVersions: { state: 2, agent: 1 } },
      { version: "2026.10.1-beta.2", schemaVersions: { state: 1, agent: 2 } },
    ],
  });
  expect(listSources(root)).toEqual(["2026.9.1"]);
  expect(() => listSources(root, "2026.10.1-beta.1")).toThrow("unsupported");
});

it("selects recorded baselines and verifies their bytes before choosing restart controls", () => {
  const root = makePackageFixture();
  const restart = makeSource("2026.9.1");
  const cleanup = makeSource("2026.9.2");
  const empty = makeSource("2026.9.3");
  writeJson(path.join(root, "dist/update-compat-inventory.json"), {
    releases: [
      { ...restart, chunks: [recordedChunk("shared-DFJEouXv.js")] },
      {
        ...cleanup,
        chunks: [recordedChunk("cleanup-12345678.js", "src/cli/runtime-cleanup.ts", "cleanup")],
      },
      { ...empty, chunks: [] },
    ],
  });
  expect(listSources(root)).toEqual(sourceVersions);
  expect(listSources(root, "2026.9.3, 2026.9.1")).toEqual(["2026.9.1", "2026.9.3"]);
  expect(() => listSources(root, "2026.9.2 2026.9.9")).toThrow(
    "first-hop sources are not recorded in the candidate: 2026.9.9",
  );
  const inspect = ({ version, tarball }: ReturnType<typeof makeSource>) =>
    inspectSource(root, tarball, { version, metadataDir: path.join(root, version) });
  const contracts = [restart, cleanup, empty].map(inspect);
  expect(readJson(path.join(root, restart.version, "package/dist/build-info.json"))).toEqual({
    version: restart.version,
  });
  expect(contracts.map((row) => row.bridgeFreeFirstHop)).toEqual([false, false, true]);
  const missingChunks = contracts.map((row) => row.expectedMissingChunk);
  expect(missingChunks).toEqual(["shared-DFJEouXv.js", null, null]);
  expect(contracts.slice(1).map(({ negativeControl }) => negativeControl)).toEqual([
    { status: "not-applicable", reason: "no-recorded-lazy-service-restart-import" },
    { status: "not-applicable", reason: "source-has-no-recorded-post-swap-imports" },
  ]);
  fs.writeFileSync(restart.tarball, "not a tarball");
  expect(() => inspect(restart)).toThrow("source integrity mismatch");
  const legacyRoot = path.dirname(restart.tarball);
  makeSource("2026.8.2", legacyRoot);
  expect(inspectSource(root, restart.tarball)).toMatchObject({
    version: "2026.8.2",
    recorded: false,
    expectedMissingChunk: "shared-Y6bNiw2w.js",
  });
  makeSource("2026.8.1", legacyRoot);
  expect(() => inspectSource(root, restart.tarball)).toThrow(
    "unrecorded first-hop source requires an explicit expected missing chunk",
  );
});

it("strips generated files absent from the recorder, including the isolation helper", () => {
  const generated = ["old-abcdefgh.mjs", "update-compat-isolated-bridge.mjs"];
  const root = makePackageFixture({
    bridges: false,
    distFiles: Object.fromEntries(generated.map((name) => [name, `${bridgeHeader}\nexport {};\n`])),
  });
  expect(removeBridges(root).toSorted()).toEqual(generated.map((name) => `dist/${name}`));
  expect(readJson(path.join(root, "dist/postinstall-inventory.json"))).toEqual([
    "dist/build-info.json",
    "dist/index.js",
  ]);
});

it.each(["candidate", "harness"])("removes %s bridges, retaining stable/native entries", (kind) => {
  const native = "current-runtime-12345678.mjs";
  const stable = "new-runtime.js";
  const metadata = "dist/update-compat-inventory.json";
  const latest = readJson("scripts/lib/update-compat-inventory.json").releases.findLast(
    (release: { chunks: unknown[] }) => release.chunks.length > 0,
  );
  const bridge =
    kind === "candidate"
      ? "new-runtime-12345678.mjs"
      : latest.chunks.find((chunk: { path: string }) => /-[A-Za-z0-9_-]{8}\.m?js$/.test(chunk.path))
          .path;
  const metadataFiles: Record<string, string> = {};
  if (kind === "candidate") {
    metadataFiles["update-compat-inventory.json"] = JSON.stringify({
      releases: [{ chunks: [bridge, stable, native].map((name) => ({ path: name })) }],
    });
  }
  const root = makePackageFixture({
    schemaVersions: { state: 1_000, agent: 1_000 },
    bridges: false,
    distFiles: {
      ...metadataFiles,
      [bridge]: `${bridgeHeader}\nexport {};\n`,
      [stable]: "export {};\n",
      [native]: "export {};\n",
    },
  });

  if (kind === "harness") {
    expect(listSources(root, latest.version)).toEqual([latest.version]);
  }
  expect(removeBridges(root)).toEqual([`dist/${bridge}`]);

  expect(fs.existsSync(path.join(root, "dist", bridge))).toBe(false);
  expect(
    [stable, native].map((name) => fs.readFileSync(path.join(root, "dist", name), "utf8")),
  ).toEqual(["export {};\n", "export {};\n"]);
  expect(readJson(path.join(root, "dist/postinstall-inventory.json"))).toEqual([
    "dist/build-info.json",
    "dist/index.js",
    ...(kind === "candidate" ? [metadata] : []),
    `dist/${stable}`,
    `dist/${native}`,
  ]);
});

it.each(["member", "missing inventory"])("does not hide %s faults", async (fault) => {
  const root = makePackageFixture();
  await writePackageDistInventory(root);
  if (fault === "missing inventory") {
    fs.rmSync(path.join(root, contentInventory));
    expect(() => markFuture(root)).toThrow("ENOENT");
  } else {
    fs.writeFileSync(path.join(root, "dist/index.js"), "export const unexpected = true;\n");
    markFuture(root);
    expect(await inventoryErrors(root)).not.toEqual([]);
  }
});

it("packs distinct self-update targets without changing the candidate artifact", async () => {
  const root = tempDirs.make("openclaw-same-schema-fixtures-");
  const admissionModule = "check-release-Fixture1.mjs";
  makePackageFixture({
    root: path.join(root, "package"),
    distFiles: { [admissionModule]: "export {};\n" },
  });
  const uiFiles = {
    "index.html": `<html data-openclaw-control-ui-build-id="old-build-${"a".repeat(64)}"><script src="./assets/startup.js"></script></html>`,
    "assets/startup.js": 'globalThis.OPENCLAW_CONTROL_UI_BUILD_INFO = { buildId: "old-build" };',
    "sw.js": 'const EMBEDDED_CACHE_VERSION = "old-build";',
  };
  writeFiles(path.join(root, "package/dist/control-ui"), uiFiles);
  await writePackageDistInventory(path.join(root, "package"));
  const candidate = archive(root, path.join(root, "candidate.tgz"));
  const original = fs.readFileSync(candidate);
  const receipts: ReturnType<typeof packFirstHop>[] = [];
  const packers = [packFirstHop, packFuture, packWithoutAdmission];
  for (const [sequence, pack] of packers.entries()) {
    const output = path.join(root, `future-${sequence}.tgz`);
    const input = sequence === 0 ? candidate : path.join(root, `future-${sequence - 1}.tgz`);
    const receipt = pack(input, output, sequence);
    if (process.platform === "linux") {
      const gzip = fs.readFileSync(output);
      expect(gzip[8], "gzip XFL must indicate fastest compression").toBe(4);
      expect(gzip.readUInt32LE(gzip.length - 4) % (256 * 1024), "partial tar record").toBe(0);
    }
    const unpacked = path.join(root, `unpacked-${sequence}`);
    fs.mkdirSync(unpacked);
    tar("-xzf", output, "-C", unpacked);
    const packageRoot = path.join(unpacked, "package");
    expect(await inventoryErrors(packageRoot)).toEqual([]);
    expect(fs.existsSync(path.join(packageRoot, contentInventory))).toBe(true);
    const pkg = JSON.parse(member(output, "package.json").toString());
    expect(pkg.version).toBe(receipt.targetVersion);
    expect(pkg.dependencies).toEqual({ "@openclaw/ai": "2026.8.1" });
    expect(pkg.openclaw).toEqual({
      schemaVersions: { state: 1, agent: 1 },
      ...(sequence === 2 ? {} : { updateAdmissionProtocol: 1 }),
    });
    expect(member(output, "dist/index.js").toString()).toBe("export {};\n");
    expect(receipt).toMatchObject({
      sourceVersion: sequence === 0 ? "2026.8.1" : `2026.8.2-first-hop.${sequence - 1}`,
      targetVersion: `2026.8.2-first-hop.${sequence}`,
    });
    const changed = ["dist/build-info.json", "package.json", contentInventory];
    if (sequence === 1) {
      changed.push(
        "dist/postinstall-inventory.json",
        ...legacyChunks.map((name) => `dist/${name}`),
      );
    }
    if (sequence === 2) {
      changed.push("dist/postinstall-inventory.json", "dist/" + admissionModule);
    }
    const members = tar("-tzf", output).toString().split("\n");
    expect(members.includes("package/dist/" + admissionModule)).toBe(sequence !== 2);
    expect(receipt.members.changes).toEqual(
      changed
        .toSorted((left, right) => left.localeCompare(right))
        .map((entry) => ({
          path: entry,
          before: sha256(member(input, entry)),
          after: members.includes(`package/${entry}`) ? sha256(member(output, entry)) : null,
        })),
    );
    for (const bridge of legacyChunks) {
      expect(members.includes(`package/dist/${bridge}`)).toBe(sequence === 0);
      if (sequence === 0) {
        expect(member(output, `dist/${bridge}`)).toEqual(member(candidate, `dist/${bridge}`));
      }
    }
    const buildInfo = readJson(path.join(packageRoot, "dist/build-info.json"));
    expect(buildInfo.version).toBe(receipt.targetVersion);
    const uiRoot = path.join(packageRoot, "dist/control-ui");
    expect(inspectUi(uiRoot, buildInfo.buildId)).toMatchObject({ kind: "ready" });
    for (const [relative, contents] of Object.entries(uiFiles)) {
      expect(fs.readFileSync(path.join(uiRoot, relative), "utf8")).toBe(contents);
    }
    receipts.push(receipt);
  }
  expect(new Set(receipts.map((receipt) => receipt.targetSha256)).size).toBe(3);
  expect(receipts[1]?.sourceSha256).toBe(receipts[0]?.targetSha256);
  expect(receipts[2]?.sourceSha256).toBe(receipts[1]?.targetSha256);
  expect(fs.readFileSync(candidate)).toEqual(original);
  expect(() => packFuture(candidate, candidate)).toThrow("new tarball path");
  if (process.platform === "linux") {
    const truncated = path.join(root, "truncated.tgz");
    fs.writeFileSync(truncated, original.subarray(0, -8));
    expect(() => packFuture(truncated, path.join(root, "invalid.tgz"))).toThrow();
  }
  expect(fs.readFileSync(candidate)).toEqual(original);
});

it.skipIf(process.platform === "win32")("routes recorded sources", () => {
  const root = fs.realpathSync(tempDirs.make("openclaw-first-hop-docker-"));
  const bin = path.join(root, "bin");
  const registry = path.join(root, "registry");
  const dockerArgs = path.join(root, "docker-args.json");
  makePackageFixture({ root: path.join(root, "package") });
  const sourceTarballs: Record<string, string> = {};
  const versions = [...sourceVersions, "2026.9.4", "2026.9.5"];
  const releases = versions.map((version, index) => {
    const { tarball, integrity } = makeSource(version, path.join(root, version));
    sourceTarballs[version] = tarball;
    if (version === "2026.9.4") {
      return {
        version,
        integrity,
        chunks: [recordedChunk("cleanup-12345678.js", "src/cli/runtime-cleanup.ts", "cleanup")],
      };
    }
    if (version === "2026.9.5") {
      return { version, integrity, chunks: [] };
    }
    return { version, integrity, chunks: [recordedChunk(legacyChunks[index]!)] };
  });
  writeJson(path.join(root, "package/dist/update-compat-inventory.json"), { releases });
  const tarball = archive(root, path.join(root, "candidate.tgz"));
  writeJson(path.join(registry, "prepublish-plugin-registry.json"), {
    candidateVersion: "2026.8.1",
    sourceSha: "a".repeat(40),
    packages: [],
  });
  writeFiles(
    bin,
    {
      tar: `#!/bin/sh
if [ "$2" = "$OPENCLAW_UPDATE_FIRST_HOP_CANDIDATE_PACKAGE_TGZ" ]; then
  if [ "$1" != -xzf ] || ! mkdir "$2.extracted"; then
    echo "redundant candidate metadata scan" >&2
    exit 1
  fi
fi
case "$1:$2" in
  -xOf:*/first-hop.tgz|-xOf:*/future.tgz) echo "redundant fixture scan" >&2; exit 1 ;;
esac
exec "${execFileSync("sh", ["-c", "command -v tar"], { encoding: "utf8" }).trim()}" "$@"
`,
      docker: `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
if (process.argv[2] === "run") {
  const args = process.argv.slice(3);
  fs.appendFileSync(process.env.DOCKER_ARGS_FILE, JSON.stringify(args) + "\\n");
  const artifact = args.find(arg => arg.endsWith(":/tmp/openclaw-update-first-hop-artifacts")).split(":")[0];
  const sourceFile = path.join(artifact, "source.json");
  const source = fs.existsSync(sourceFile) ? JSON.parse(fs.readFileSync(sourceFile, "utf8")) : undefined;
  const inspect = (name) => {
    const mount = args.find(arg => arg.endsWith(":/tmp/openclaw-update-first-hop-" + name + ".tgz:ro"));
    if (!mount) return undefined;
    const archive = mount.split(":")[0];
    if (name === "candidate" || name === "future") {
      const builds = args.find(arg => arg.endsWith(":/tmp/openclaw-update-first-hop-builds:ro")).split(":")[0];
      const file = name === "candidate" ? "candidate-build-info.json" : "future-archive.json";
      const bytes = execFileSync("tar", ["-xzOf", archive, "package/dist/build-info.json"]);
      if (!fs.readFileSync(path.join(builds, file)).equals(bytes)) throw Error(file);
    }
    const sha256 = createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
    const entries = name === "negative" ? execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }).trim().split("\\n") : undefined;
    return { sha256, entries };
  };
  const recorded = args.find(arg => arg.endsWith(":/tmp/openclaw-first-hop-recorded:ro")).split(":")[0];
  const sourceBuild = JSON.parse(fs.readFileSync(path.join(recorded, "package/dist/build-info.json"), "utf8"));
  const integrity = "sha512-" + createHash("sha512").update(fs.readFileSync(path.join(recorded, "source.tgz"))).digest("base64");
  if (integrity !== source.integrity) throw new Error("mounted source mismatch");
  fs.writeFileSync(path.join(artifact, "summary.json"), JSON.stringify({ source, sourceBuild,
    candidate: inspect("candidate"), negative: inspect("negative"), future: inspect("future"), original: inspect("original") }));
}
`,
      ...(process.platform === "linux"
        ? { shasum: "#!/bin/sh\necho unexpected-shasum >&2\nexit 1\n" }
        : {}),
      npm: `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
const sources = ${JSON.stringify(sourceTarballs)};
const version = process.argv[3].slice("openclaw@".length);
const filename = path.basename(sources[version]);
fs.copyFileSync(sources[version], path.join(process.argv[process.argv.indexOf("--pack-destination") + 1], filename));
const packed = { filename };
process.stdout.write(JSON.stringify(version === "2026.9.2" ? { openclaw: packed } : [packed]));
`,
    },
    0o755,
  );
  const result = runProcess(
    "bash",
    ["scripts/e2e/update-first-hop-compat-docker.sh"],
    {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      DOCKER_ARGS_FILE: dockerArgs,
      OPENCLAW_QA_ALLOW_UPDATE_FIRST_HOP: "1",
      OPENCLAW_UPDATE_FIRST_HOP_DOCKER_RUN_TIMEOUT: "",
      OPENCLAW_UPDATE_FIRST_HOP_E2E_SKIP_BUILD: "1",
      OPENCLAW_UPDATE_FIRST_HOP_SOURCE_PACKAGE_TGZ: "",
      OPENCLAW_UPDATE_FIRST_HOP_SCENARIO: "all",
      OPENCLAW_UPDATE_FIRST_HOP_EXPECTED_MISSING_CHUNK: "shared-Y6bNiw2w.js",
      OPENCLAW_UPDATE_FIRST_HOP_CANDIDATE_PACKAGE_TGZ: tarball,
      OPENCLAW_UPDATE_FIRST_HOP_ARTIFACT_DIR: path.join(root, "artifacts"),
      OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR: registry,
      OPENCLAW_DOCKER_E2E_SELECTED_SHA: "a".repeat(40),
      OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_CANDIDATE_VERSION: "2026.8.1",
      OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_MANIFEST_SHA256: "",
    },
    30_000,
  );
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const invocations = readJsonLines<string[]>(dockerArgs);
  expect(invocations).toHaveLength(versions.length);
  const firstFixture = readJson(path.join(root, "artifacts/first-hop-fixture.json"));
  const secondFixture = readJson(path.join(root, "artifacts/second-hop-fixture.json"));
  expect(secondFixture).toMatchObject({
    sourceSha256: firstFixture.targetSha256,
    removedCompatibilityChunks: [],
    retainedLegacyCompatibilityChunks: legacyChunks,
  });
  const summary = readJson(path.join(root, "artifacts/summary.json"));
  for (const artifact of summary.sources) {
    expect(artifact.sourceBuild).toEqual({ version: artifact.source.version });
    const fixtureDirectory = path.join(root, "artifacts", artifact.source.version);
    expect(fs.readFileSync(path.join(fixtureDirectory, "inputs.txt"), "utf8")).toContain(
      `source_build_info=${JSON.stringify({ version: artifact.source.version }, null, 2)}`,
    );
    if (artifact.source.version === "2026.9.4") {
      expect(artifact.negative.sha256).toBe(firstFixture.targetSha256);
      expect(fs.existsSync(path.join(fixtureDirectory, "negative-fixture.json"))).toBe(false);
      continue;
    }
    const negativeFixture = readJson(path.join(fixtureDirectory, "negative-fixture.json"));
    expect(readJson(path.join(fixtureDirectory, "second-hop-fixture.json"))).toEqual(secondFixture);
    expect(negativeFixture).toMatchObject({
      sourceSha256: firstFixture.targetSha256,
      sourceVersion: negativeFixture.targetVersion,
      removedCompatibilityChunks: artifact.source.bridgeFreeFirstHop
        ? []
        : [`dist/${artifact.source.expectedMissingChunk}`],
    });
    const roles = ["candidate", "negative", "future", "original"];
    const inputs = fs.readFileSync(path.join(fixtureDirectory, "inputs.txt"), "utf8");
    const [candidateInfo, futureInfo] = inputs
      .split("\ncandidate_build_info=")[1]!
      .split("\nfuture_build_info=");
    expect(JSON.parse(candidateInfo!).version).toBe(firstFixture.targetVersion);
    expect(JSON.parse(futureInfo!).version).toBe(secondFixture.targetVersion);
    for (const role of roles) {
      expect(inputs).toContain(`${artifact[role].sha256}  `);
    }
    expect(roles.map((role) => artifact[role].sha256)).toEqual([
      firstFixture.targetSha256,
      negativeFixture.targetSha256,
      secondFixture.targetSha256,
      sha256(fs.readFileSync(tarball)),
    ]);
    for (const bridge of legacyChunks) {
      expect(artifact.negative.entries.includes(`package/dist/${bridge}`)).toBe(
        bridge !== artifact.source.expectedMissingChunk,
      );
    }
  }
  const expectedChunkEnv = "OPENCLAW_UPDATE_FIRST_HOP_EXPECTED_MISSING_CHUNK=";
  for (const [index, args] of invocations.entries()) {
    expect(args[args.indexOf("--cgroupns") + 1]).toBe("private");
    expect(args.find((arg) => arg.startsWith(expectedChunkEnv))).toBe(
      expectedChunkEnv + (summary.sources[index].source.expectedMissingChunk ?? ""),
    );
    const timeout = args.slice(args.indexOf("timeout"), args.indexOf("timeout") + 3);
    expect(timeout).toEqual(["timeout", "--kill-after=30s", "3200s"]);
    expect(args[args.indexOf("--entrypoint") + 1]).toBe(
      "/opt/openclaw-e2e/scripts/e2e/lib/prepublish-plugin-registry.sh",
    );
    expect(args).toEqual(
      expect.arrayContaining([
        `${registry}:/tmp/openclaw-prepublish-plugin-registry:ro`,
        `${tarball}:/tmp/openclaw-update-first-hop-original.tgz:ro`,
        "OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_CANDIDATE_VERSION=2026.8.1",
        "OPENCLAW_UPDATE_FIRST_HOP_SCENARIO=all",
        "OPENCLAW_UPDATE_FIRST_HOP_ORIGINAL_VERSION=2026.8.1",
        "bash",
        "scripts/e2e/lib/upgrade-survivor/update-first-hop-compat.sh",
      ]),
    );
  }
  expect(
    summary.sources.map((entry: { source: { version: string } }) => entry.source.version),
  ).toEqual(versions);
});
function transitionEvidence(root: string, ...args: string[]) {
  const executable = "scripts/e2e/lib/external-package-transition.mjs";
  const env = { ...process.env, OPENCLAW_STATE_DIR: root };
  const result = runProcess(process.execPath, [executable, ...args], env);
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

it.each([
  { target: undefined, expected: "2026.11.6-first-hop.0" },
  { target: "2026.11.7-first-hop.0", expected: "2026.11.7-first-hop.0" },
])(
  "stamps a future plugin with the core target it is served beside: $target",
  ({ target, expected }) => {
    const root = tempDirs.make("openclaw-future-plugin-");
    writeJson(path.join(root, "package/package.json"), {
      name: "@openclaw/zalo",
      version: "2026.11.5",
      openclaw: { build: { openclawVersion: "2026.11.5" } },
    });
    const output = path.join(root, "future.tgz");
    const receipt = packFuturePlugin(archive(root), output, 0, "@openclaw/zalo", target);
    const pkg = JSON.parse(member(output, "package.json").toString());
    expect({ version: pkg.version, cohort: pkg.openclaw.build.openclawVersion }).toEqual({
      version: expected,
      cohort: expected,
    });
    expect(receipt.targetVersion).toBe(expected);
    expect(() =>
      packFuturePlugin(archive(root), path.join(root, "other.tgz"), 0, "@openclaw/other"),
    ).toThrow("future plugin fixture requires @openclaw/other");
  },
);

it.each(["2026.12.1-beta.1", "2026.12.1-beta.2"])(
  "keeps the candidate cohort above beta baseline %s without changing runtime or schema bytes",
  (baseline) => {
    const root = tempDirs.make("survivor-beta-first-hop-");
    const packageRoot = makePackageFixture({ root: path.join(root, "core/package") });
    const originalManifest = readJson(path.join(packageRoot, "package.json"));
    writeJson(path.join(packageRoot, "package.json"), {
      ...originalManifest,
      version: "2026.11.12",
    });
    const source = archive(path.dirname(packageRoot));
    const registryDir = path.join(root, "registry");
    fs.mkdirSync(registryDir);
    fs.copyFileSync(source, path.join(registryDir, "core.tgz"));
    const pluginRoot = path.join(root, "plugin");
    writeJson(path.join(pluginRoot, "package/package.json"), {
      name: "@openclaw/codex",
      version: "2026.11.12",
      openclaw: { build: { openclawVersion: "2026.11.12" } },
    });
    archive(pluginRoot, path.join(registryDir, "codex.tgz"));
    const manifestPath = path.join(registryDir, "prepublish-plugin-registry.json");
    writeJson(manifestPath, {
      schema: "openclaw.prepublish-plugin-registry/v1",
      schemaVersion: 1,
      sourceSha: "a".repeat(40),
      candidateVersion: "2026.11.12",
      packages: [
        {
          name: "@openclaw/codex",
          version: "2026.11.12",
          tarball: "codex.tgz",
          sha256: sha256(fs.readFileSync(path.join(registryDir, "codex.tgz"))),
        },
        {
          name: "openclaw",
          version: "2026.11.12",
          tarball: "core.tgz",
          sha256: sha256(fs.readFileSync(source)),
        },
      ],
    });
    const receipt = prepareFirstHopPackage(source, baseline, path.join(root, "future"), {
      artifactDir: registryDir,
      expectedCandidateVersion: "2026.11.12",
      expectedManifestSha256: sha256(fs.readFileSync(manifestPath)),
      expectedSourceSha: "a".repeat(40),
      requiredPackages: ["@openclaw/codex"],
    });
    expect(receipt.targetVersion).toBe("2026.12.2-first-hop.0");
    expect(member(receipt.tarball, "dist/index.js")).toEqual(member(source, "dist/index.js"));
    const stamped = JSON.parse(member(receipt.tarball, "package.json").toString());
    expect(stamped.openclaw).toEqual(originalManifest.openclaw);
    const verified = validatePrepublishPluginRegistryArtifact({
      artifactDir: receipt.registryDir!,
      expectedCandidateVersion: receipt.targetVersion,
      expectedManifestSha256: receipt.manifestSha256!,
      expectedSourceSha: "a".repeat(40),
      requiredPackages: ["@openclaw/codex"],
    });
    expect(verified.manifest.packages.map((entry) => entry.version)).toEqual([
      "2026.12.2-first-hop.0",
      "2026.12.2-first-hop.0",
    ]);
    expect(JSON.parse(member(source, "package.json").toString()).version).toBe("2026.11.12");
  },
);

it("stamps a container-local Git candidate without changing its source tree or parent", () => {
  const root = tempDirs.make("survivor-git-first-hop-");
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Fixture",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    }).trim();
  git("init", "--bare");
  const blob = execFileSync("git", ["-C", root, "hash-object", "-w", "--stdin"], {
    input: JSON.stringify({
      name: "openclaw",
      version: "2026.11.12",
      openclaw: { schemaVersions: { state: 7 } },
    }),
    encoding: "utf8",
  }).trim();
  const tree = execFileSync("git", ["-C", root, "mktree"], {
    input: `100644 blob ${blob}\tpackage.json\n`,
    encoding: "utf8",
  }).trim();
  const source = git("commit-tree", tree, "-m", "candidate");
  const receipt = prepareFirstHopGit(
    root,
    source,
    "2026.12.1-beta.2",
    path.join(root, "fixture.index"),
  );
  expect(git("rev-parse", `${receipt.candidate}^`)).toBe(source);
  expect(git("diff", "--name-only", source, receipt.candidate)).toBe("package.json");
  expect(JSON.parse(git("show", `${receipt.candidate}:package.json`))).toEqual({
    name: "openclaw",
    version: "2026.12.2-first-hop.0",
    openclaw: { schemaVersions: { state: 7 } },
  });
  expect(firstHopCandidateVersion("2026.12.3", "2026.12.1-beta.2")).toBe("2026.12.3");
});

it("accepts applied content while schema publication is deferred", () => {
  const root = tempDirs.make("openclaw-external-transition-");
  fs.mkdirSync(path.join(root, "state"));
  const database = new DatabaseSync(path.join(root, "state", "openclaw.sqlite"));
  database.exec(
    "PRAGMA user_version = 15; CREATE TABLE config_machine_state (state_key TEXT PRIMARY KEY, value_json TEXT)",
  );
  database
    .prepare("INSERT INTO config_machine_state VALUES (?, ?)")
    .run("state.schema.contentVersion", "16");
  database.close();
  const schema = transitionEvidence(root, "schema", "16");
  expect(schema).toEqual({ publishedVersion: 15, contentVersion: 16 });
});

it("records external installation without claiming an updater attempt", () => {
  const root = tempDirs.make("openclaw-external-transition-");
  writeJson(path.join(root, "schema-before.json"), { publishedVersion: 15, contentVersion: 15 });
  const schemaAfterDoctor = { publishedVersion: 15, contentVersion: 16 };
  writeJson(path.join(root, "schema-after-doctor.json"), schemaAfterDoctor);
  expect(transitionEvidence(root, "receipt", "2026.9.2", "2026.9.3", root)).toMatchObject({
    method: "external-package-manager-and-fresh-doctor",
    selfUpdatePassed: false,
    selfUpdate: { status: "not-run", method: "in-process-self-update" },
    schemaAfterDoctor: { publishedVersion: 15, contentVersion: 16 },
  });
});

it.skipIf(process.platform === "win32")(
  "accepts only protected database snapshots owned by successful lane updates",
  () => {
    const root = tempDirs.make("openclaw-first-hop-residue-");
    const modules = path.join(root, "lib/node_modules");
    const snapshot = path.join(modules, ".openclaw.package-backup-42-123.databases");
    const receipt = path.join(root, "update.stdout");
    const inventory = path.join(root, "cleanup.json");
    const residue = path.join(root, "residue.txt");
    const bin = path.join(root, "bin");
    const source = fs.readFileSync(
      "scripts/e2e/lib/upgrade-survivor/update-first-hop-compat.sh",
      "utf8",
    );
    const functions = source.slice(
      source.indexOf("record_residue() {"),
      source.indexOf("wait_service_active() {"),
    );
    fs.mkdirSync(snapshot, { recursive: true });
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(snapshot, "state.sqlite"), "retained recovery bytes");
    fs.writeFileSync(
      path.join(bin, "openclaw"),
      '#!/bin/sh\n[ "$*" = "update cleanup --dry-run --json" ] || exit 2\ncat "$CLEANUP_INVENTORY"\nexit "${CLEANUP_EXIT:-0}"\n',
      { mode: 0o755 },
    );
    const completed = { runId: "current-hop", phase: "finished", status: "succeeded" };
    const artifact = {
      kind: "database-snapshot",
      path: snapshot,
      runs: [completed.runId],
      outcome: "protected",
      reason: "awaiting-later-verified-update",
    };
    const check = (
      result: unknown = { status: "ok", run: completed },
      items = [artifact],
      cleanupExit = "0",
      receipts = [receipt],
    ) => {
      fs.writeFileSync(receipt, JSON.stringify(result));
      fs.writeFileSync(
        inventory,
        JSON.stringify({ dryRun: true, status: "preview", artifacts: items }),
      );
      return runProcess(
        "bash",
        [
          "-c",
          `set -euo pipefail\n${functions}\nrecord_residue "$1"\nassert_no_residue "$1" "\${@:2}"`,
          "residue-check",
          residue,
          ...receipts,
        ],
        {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          npm_config_prefix: root,
          CLEANUP_INVENTORY: inventory,
          CLEANUP_EXIT: cleanupExit,
        },
      );
    };
    for (const result of [{ status: "ok", run: completed }, completed]) {
      const outcome = check(result);
      assert.equal(outcome.status, 0, outcome.stderr);
    }
    const laterReceipt = path.join(root, "later.stdout");
    writeJson(laterReceipt, { ...completed, runId: "later-hop" });
    assert.equal(check(undefined, undefined, "0", [receipt, laterReceipt]).status, 0);
    assert.notEqual(check(undefined, undefined, "0", [laterReceipt]).status, 0);
    writeJson(laterReceipt, { ...completed, runId: "later-hop", status: "failed" });
    assert.notEqual(check(undefined, undefined, "0", [receipt, laterReceipt]).status, 0);
    for (const items of [
      [],
      [{ ...artifact, runs: ["earlier-hop"] }],
      [{ ...artifact, runs: [] }],
      [{ ...artifact, runs: [completed.runId, "later-hop"] }],
      [{ ...artifact, outcome: "candidate", reason: "superseded-by-verified-update" }],
      [{ ...artifact, reason: "pending-update-recovery" }],
      [{ ...artifact, reason: "unfinished-update-run" }],
      [{ ...artifact, reason: "orphan-database-snapshot" }],
    ]) {
      const outcome = check(undefined, items);
      assert.notEqual(outcome.status, 0);
      assert.match(outcome.stderr, /update left transaction residue/);
    }
    assert.notEqual(check({ status: "ok", run: { ...completed, status: "failed" } }).status, 0);
    assert.notEqual(check(undefined, undefined, "1").status, 0);
    for (const name of [
      ".openclaw-update-pending",
      ".openclaw.update-stage-pending",
      ".openclaw.package-backup-41-122",
      "openclaw.backup-old",
      "openclaw.rollback-pending",
      ".openclaw.package-backup-41-122.databases",
    ]) {
      const leftover = path.join(modules, name);
      fs.mkdirSync(leftover);
      const outcome = check();
      assert.notEqual(outcome.status, 0);
      assert.match(outcome.stderr, /update left transaction residue/);
      fs.rmdirSync(leftover);
    }
    assert.equal(
      fs.readFileSync(path.join(snapshot, "state.sqlite"), "utf8"),
      "retained recovery bytes",
    );
    fs.rmSync(snapshot, { recursive: true });
    assert.equal(check(undefined, [], "1").status, 0);
  },
);

it.skipIf(process.platform === "win32")("sets first-hop gateway options in one CLI call", () => {
  const root = tempDirs.make("openclaw-first-hop-config-");
  const source = fs.readFileSync(
    "scripts/e2e/lib/upgrade-survivor/update-first-hop-compat.sh",
    "utf8",
  );
  const setup = source.slice(
    source.indexOf("  openclaw config set"),
    source.indexOf('  case "$source_version" in'),
  );
  const calls = execFileSync(
    "bash",
    [
      "-euc",
      `exec 3>&1
    openclaw() { printf '%s\\0' "$@" >&3; }
    ${setup}`,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, ARTIFACT_DIR: root, lane: "positive", port: "18793" },
    },
  );
  const args = calls.split("\0").slice(0, -1);
  expect(args.slice(0, 3)).toEqual(["config", "set", "--batch-json"]);
  expect(args).toHaveLength(4);
  expect(JSON.parse(args[3]!)).toEqual([
    { path: "gateway.mode", value: "local" },
    { path: "gateway.port", value: 18793 },
    { path: "gateway.reload.mode", value: "off" },
  ]);
});

it.skipIf(process.platform === "win32")(
  "reuses the second hop expectation but rechecks the installed build after refusal",
  () => {
    const root = tempDirs.make("openclaw-first-hop-refusal-");
    const source = fs.readFileSync(
      "scripts/e2e/lib/upgrade-survivor/update-first-hop-compat.sh",
      "utf8",
    );
    const check = source.slice(
      source.indexOf("assert_installed_build()"),
      source.indexOf("setup_lane()"),
    );
    execFileSync(
      "bash",
      [
        "-ec",
        `${check}
      package_root() { echo package; }
      mkdir -p package/dist
      echo future >package/dist/build-info.json
      tar -czf future.tgz package
      CANDIDATE_PACKAGE=candidate.tgz FUTURE_PACKAGE=future.tgz ADMISSION_PROTOCOL=0
      assert_installed_build future.tgz second
      TARGET_BUILDS=builds ADMISSION_PROTOCOL=1 SCENARIO=source
      mkdir builds
      cp second.expected builds/future-archive.json
      tar() { exit 2; }
      assert_installed_build future.tgz repeated
      cp second.expected builds/candidate-build-info.json
      assert_installed_build candidate.tgz candidate
      if (assert_installed_build negative.tgz alternate); then exit 4; fi
      assert_installed_build future.tgz refused second.expected
      echo changed >package/dist/build-info.json
      if assert_installed_build future.tgz changed second.expected 2>/dev/null; then exit 3; fi
    `,
      ],
      { cwd: root },
    );
  },
);
