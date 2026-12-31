import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { requireSwiftCacheToolchain } from "./swift-build-cache.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const script = path.resolve("scripts/swift-build-cache-metadata.mjs");
const originalTime = 1_700_000_000_125_000_000n;
const checkoutTime = originalTime + 10_500_000_000n;
const sourcePath = "apps/macos/Sources/Feature.swift";
const metadataPath = "apps/macos/.build/ci-input-metadata.json";
const sourceDigest = createHash("sha256").update("source\n").digest("hex");
const invalidEntry = (entry: { sha256?: string; mtime_ns?: boolean }) =>
  JSON.stringify({
    version: 1,
    files: { [sourcePath]: { sha256: sourceDigest, mode: 0o644, mtime_ns: 1, ...entry } },
  });

function writeInput(root: string, relative: string, content = "source\n") {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function expectTimes(time: bigint, ...files: string[]) {
  for (const file of files) {
    expect(fs.statSync(file, { bigint: true }).mtimeNs, file).toBe(time);
  }
}

function setTime(time: bigint, ...files: string[]) {
  for (const file of files) {
    fs.utimesSync(file, Number(time) / 1e9, Number(time) / 1e9);
  }
}

function fixture(profile: "macos" | "ios" = "macos") {
  const root = tempDirs.make("openclaw-swift-cache-metadata-");
  const at = (relative: string) => path.join(root, relative);
  const input = (relative: string, content?: string) => writeInput(root, relative, content);
  const metadata = at(profile === "ios" ? "apps/ios/build/ci-input-metadata.json" : metadataPath);
  fs.mkdirSync(path.dirname(metadata), { recursive: true });
  const source = input(`apps/${profile}/Sources/Feature.swift`);
  fs.chmodSync(source, 0o644);
  setTime(originalTime, source);
  const run = (mode: "record" | "restore", env = process.env) => {
    const result = spawnSync(resolveTestNodeExecPath(), [script, mode, profile], {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout;
  };
  return { root, at, input, source, metadata, run };
}

describe.skipIf(process.platform === "win32")("native Swift build-cache input metadata", () => {
  beforeEach((context) => requireSwiftCacheToolchain(context, resolveTestNodeExecPath()));

  it("reuses unchanged iOS and shared inputs while invalidating changed source and generated version settings", () => {
    const { input, run } = fixture("ios");
    const unchanged = [
      "apps/ios/Sources/Feature.swift",
      "apps/shared/OpenClawKit/Plugins/GenerateGatewayProtocol/plugin.swift",
      "apps/macos/Tests/OpenClawIPCTests/AsyncTestGate.swift",
    ].map((relative) => input(relative));
    const changed = input("apps/ios/Sources/Changed.swift", "before\n");
    const version = input("apps/ios/build/Version.xcconfig", "CURRENT_PROJECT_VERSION = 1\n");
    setTime(originalTime, ...unchanged, changed, version);
    expect(run("record")).toContain("4 verified input timestamps");
    fs.writeFileSync(changed, "after!\n");
    fs.writeFileSync(version, "CURRENT_PROJECT_VERSION = 2\n");
    setTime(checkoutTime, ...unchanged, changed, version);
    expect(run("restore")).toContain("3 verified input timestamps");
    expectTimes(originalTime, ...unchanged);
    expectTimes(checkoutTime, changed, version);
    expect(fs.readFileSync(version, "utf8")).toContain("= 2");
  });

  it("restores original nanoseconds only for byte-identical current inputs", () => {
    const { at, input, source, run } = fixture();
    const sharedFixtures = [
      "apps/shared/OpenClawKit/Tests/OpenClawKitTests/GatewayTLSStoreFixture.swift",
      "apps/shared/OpenClawKit/Tests/OpenClawKitTests/NativeGatewayWebSocketFixture.swift",
    ];
    const unchanged = [
      sourcePath,
      ...sharedFixtures,
      "apps/macos/.build/checkouts/dependency/Sources/Library.swift",
    ];
    setTime(originalTime, ...unchanged.slice(1).map((relative) => input(relative)));
    const sharedFixtureLinks = sharedFixtures.map((sharedFixture) => {
      const link = at(`apps/macos/Tests/OpenClawIPCTests/${path.basename(sharedFixture)}`);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(path.relative(path.dirname(link), at(sharedFixture)), link);
      return link;
    });
    const changed = input("apps/macos/Sources/Changed.swift", "before\n");
    const modeChanged = input("apps/macos/Sources/ModeChanged.swift");
    fs.chmodSync(modeChanged, 0o644);
    const removed = input("apps/macos/Sources/Removed.swift");
    run("record");
    const inode = fs.statSync(source, { bigint: true }).ino;
    for (const relative of unchanged) {
      const file = at(relative);
      const mode = fs.statSync(file).mode & 0o7777;
      fs.writeFileSync(`${file}.replacement`, fs.readFileSync(file), { mode });
      fs.chmodSync(`${file}.replacement`, mode);
      fs.renameSync(`${file}.replacement`, file);
    }
    expect(fs.statSync(source, { bigint: true }).ino).not.toBe(inode);
    fs.writeFileSync(changed, "after!\n");
    fs.chmodSync(modeChanged, 0o600);
    fs.rmSync(removed);
    const added = input("apps/macos/Sources/Added.swift");
    setTime(checkoutTime, ...unchanged.map(at), changed, modeChanged, added);

    expect(run("restore")).toContain("4 verified input timestamps");
    expectTimes(originalTime, ...unchanged.map(at));
    for (const link of sharedFixtureLinks) {
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      expectTimes(originalTime, link);
    }
    expectTimes(checkoutTime, changed, modeChanged, added);
    expect(fs.readFileSync(changed, "utf8")).toBe("after!\n");
    expect(() => fs.statSync(removed)).toThrow();
  });

  it("round-trips a v1 integer timestamp that cannot pass through a JavaScript number", () => {
    const { source, metadata, run } = fixture();
    const ns = 1_700_000_000_123_456_789n;
    fs.writeFileSync(
      metadata,
      `{"version":1,"files":{"${sourcePath}":{"sha256":"${sourceDigest}","mode":420,"mtime_ns":${ns}}}}`,
    );
    expect(run("restore")).toContain("1 verified input timestamps");
    expectTimes(ns, source);
    expect(run("record")).toContain("1 verified input timestamps");
    expect(fs.readFileSync(metadata, "utf8")).toContain(`"mtime_ns":${ns}`);
  });

  it.each([
    "{",
    "null",
    '{"version":2,"files":{}}',
    '{"version":1,"files":[]}',
    invalidEntry({ sha256: "not-a-digest" }),
    invalidEntry({ mtime_ns: true }),
  ])("leaves checkout metadata unchanged for unusable cache metadata: %s", (artifact) => {
    const { source, metadata, run } = fixture();
    fs.writeFileSync(metadata, artifact);
    run("restore");
    expectTimes(originalTime, source);
  });

  it("cannot replay arbitrary paths, source links, hardlinks, or a linked cache artifact", () => {
    const { at, input, source, metadata, run } = fixture();
    run("record");
    const artifact = JSON.parse(fs.readFileSync(metadata, "utf8"));
    const outside = tempDirs.make("openclaw-swift-cache-outside-");
    const external = writeInput(outside, "Feature.swift");
    for (const relative of [
      external,
      `../${path.basename(outside)}/Feature.swift`,
      "other.swift",
    ]) {
      artifact.files[relative] = artifact.files[sourcePath];
    }
    setTime(checkoutTime, external, input("other.swift"));
    fs.rmSync(source);
    fs.symlinkSync(external, source);
    fs.symlinkSync(outside, at("apps/macos/Sources/linked-directory"), "dir");
    fs.linkSync(external, at("apps/macos/Sources/Hardlink.swift"));
    artifact.files["apps/macos/Sources/linked-directory/Feature.swift"] =
      artifact.files[sourcePath];
    artifact.files["apps/macos/Sources/Hardlink.swift"] = artifact.files[sourcePath];
    fs.writeFileSync(metadata, JSON.stringify(artifact));
    run("restore");
    expectTimes(checkoutTime, external, at("other.swift"));

    fs.rmSync(source);
    input(sourcePath);
    setTime(checkoutTime, source);
    const linkedMetadata = writeInput(outside, "metadata.json", JSON.stringify(artifact));
    fs.rmSync(metadata);
    fs.symlinkSync(linkedMetadata, metadata);
    run("restore");
    expectTimes(checkoutTime, source);
    run("record");
    expect(fs.readFileSync(linkedMetadata, "utf8")).toBe(JSON.stringify(artifact));
    expect(JSON.parse(fs.readFileSync(metadata, "utf8")).files).toHaveProperty([sourcePath]);
    fs.rmSync(path.dirname(source), { recursive: true });
    fs.symlinkSync(outside, path.dirname(source), "dir");
    run("restore");
    expectTimes(checkoutTime, external);
  });
});

it.skipIf(process.platform === "win32")(
  "lets absent metadata or a reset build directory invalidate without a compiler",
  () => {
    const { root, source, metadata, run } = fixture();
    const compilerFree = { ...process.env, PATH: root };
    expect(run("restore", compilerFree)).toContain("no valid input metadata");
    fs.rmSync(path.dirname(metadata), { recursive: true });
    expect(run("restore", compilerFree)).toContain("no build-cache metadata");
    expectTimes(originalTime, source);
  },
);
