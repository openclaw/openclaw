import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { compareReleaseVersions } from "../release-version.mjs";
import type { CandidateBuild, LaneState } from "./config.ts";
import {
  installedEntryPath,
  readInstalledMetadataFromPackageRoot,
  verifyInstalledCandidate,
} from "./install.ts";

export function needsCaptureProof(version: string, platform = process.platform) {
  return platform === "win32" && version === "2026.11.37";
}

export function verifyUpgrade(spec: string, baseline: string, candidate: string, direct: boolean) {
  assert(
    !direct &&
      baseline &&
      spec === `openclaw@${baseline}` &&
      compareReleaseVersions(baseline, candidate) === -1,
    "Windows capture proof requires a pinned older baseline and a real upgrade.",
  );
}

const packageName = "fs-safe-win32-x64-msvc";

export function snapshotTree(root: string) {
  const hash = createHash("sha256");
  let files = 0;
  function visit(file: string) {
    const stat = fs.lstatSync(file);
    const name = relative(root, file);
    if (stat.isSymbolicLink()) {
      hash.update(JSON.stringify([name, "link", fs.readlinkSync(file)]));
    } else if (stat.isDirectory()) {
      hash.update(JSON.stringify([name, "directory"]));
      for (const entry of fs.readdirSync(file).toSorted()) {
        visit(join(file, entry));
      }
    } else {
      assert(stat.isFile());
      files++;
      hash.update(JSON.stringify([name, "file", stat.size]));
      hash.update(fs.readFileSync(file));
    }
  }
  visit(root);
  return { files, sha256: hash.digest("hex") };
}

type Inventory = {
  prefix: ReturnType<typeof snapshotTree>;
  activated?: ReturnType<typeof snapshotTree>;
  unrelated: ReturnType<typeof snapshotTree>;
};

export function verifyCheckpoint(
  step: string,
  reclaimed: boolean,
  initial: Inventory,
  current: Inventory,
) {
  assert.deepEqual(current, initial, `Release tree changed at ${step}`);
  assert.equal(reclaimed, step !== "prepared", `Unexpected capture custody at ${step}`);
}

function directory(parent: string, name: string) {
  const path = join(parent, name);
  if (!fs.lstatSync(path, { throwIfNoEntry: false })) {
    fs.mkdirSync(path);
  }
  assert(fs.lstatSync(path).isDirectory() && fs.realpathSync.native(path) === path);
  return path;
}

function marker(parent: string, name: string) {
  const path = join(parent, name);
  fs.writeFileSync(path, randomUUID(), { flag: "wx" });
}

export function verifyLazyStatus(stdout: string) {
  const result = JSON.parse(stdout);
  const details = result.output?.details;
  assert(result.ok === true && result.toolName === "session_status" && result.source === "core");
  assert(details?.ok === true && !result.output.isError && details.agentId === "main");
  assert(typeof details.sessionKey === "string" && details.sessionKey.trim());
  assert(typeof details.statusText === "string" && details.statusText.trim());
}

function peer(parent: string) {
  return directory(directory(directory(parent, "node_modules"), "@openclaw"), packageName);
}

export function stageReleasedAdmission(lane: LaneState) {
  assert.equal(process.platform, "win32");
  assert(["fresh", "upgrade"].includes(lane.name));
  const root = fs.realpathSync.native(lane.rootDir);
  assert.equal(dirname(root), fs.realpathSync.native(tmpdir()));
  assert(root === lane.rootDir && basename(root).startsWith(`openclaw-${lane.name}-`));
  assert.equal(lane.homeDir, join(root, "home"));
  const state = join(root, "home", ".openclaw");
  assert.equal(lane.stateDir, state);
  assert.equal(lane.prefixDir, join(root, "prefix"));
  assert.equal(fs.realpathSync.native(state), state);
  const captures = directory(directory(state, "tmp"), "plugin-captures");
  const instance = join(captures, randomUUID());
  fs.mkdirSync(instance);
  const admission = fs.mkdtempSync(join(directory(instance, "native"), "admission-"));
  const target = peer(directory(admission, "content"));
  marker(target, "sentinel.txt");
  const alias = join(admission, packageName);
  fs.symlinkSync(target, alias, "junction");
  assert(fs.lstatSync(alias).isSymbolicLink());
  assert.equal(fs.realpathSync.native(alias), target);
  fs.writeFileSync(join(instance, "owner.sqlite"), "", { flag: "wx" });

  return observeCapture(instance);
}

export function observeCapture(instance: string) {
  const parent = dirname(instance);
  const identity = fs.lstatSync(parent, { bigint: true });
  assert(identity.isDirectory() && fs.lstatSync(instance).isDirectory());
  return () => {
    const now = fs.lstatSync(parent, { bigint: true });
    assert(now.isDirectory() && now.dev === identity.dev && now.ino === identity.ino);
    assert.equal(fs.realpathSync.native(parent), parent);
    return !fs.lstatSync(instance, { throwIfNoEntry: false });
  };
}

export function pinWindowsRelease(lane: LaneState, build: CandidateBuild, activatedCli?: string) {
  const cliPath = activatedCli ?? installedEntryPath(lane.prefixDir);
  const actual = dirname(cliPath);
  const resident = join(lane.stateDir, "git-install");
  const pointer = join(resident, "openclaw");
  const generation = basename(dirname(actual));
  const snapshot = () => {
    for (const path of [lane.prefixDir, lane.stateDir, actual, join(actual, "dist")]) {
      assert.equal(fs.realpathSync.native(path), path);
    }
    if (activatedCli) {
      assert.equal(cliPath, join(resident, "releases", generation, "openclaw", "openclaw.mjs"));
      assert(fs.lstatSync(pointer).isSymbolicLink());
      assert.equal(fs.realpathSync.native(pointer), actual, "Activated release pointer changed");
    }
    for (const name of [
      "openclaw.mjs",
      "node-host-launcher.mjs",
      "package.json",
      join("dist", "build-info.json"),
    ]) {
      assert(fs.lstatSync(join(actual, name)).isFile());
    }
    verifyInstalledCandidate(readInstalledMetadataFromPackageRoot(actual), build);
    return {
      prefix: snapshotTree(lane.prefixDir),
      activated: activatedCli ? snapshotTree(actual) : undefined,
    };
  };
  const initial = snapshot();
  return { cliPath, generation: activatedCli ? generation : undefined, initial, snapshot };
}

export function prepareWindowsCapture(
  lane: LaneState,
  build: CandidateBuild,
  logPath: string,
  release: ReturnType<typeof pinWindowsRelease>,
) {
  const isReclaimed = stageReleasedAdmission(lane);
  const state = lane.stateDir;
  const releases = directory(directory(state, "git-install"), "releases");
  const mirror = directory(fs.mkdtempSync(join(releases, "probe-")), "openclaw");
  marker(peer(mirror), "sentinel.txt");
  marker(directory(mirror, "dist"), "lazy.js");
  marker(mirror, "node-host-launcher.mjs");
  const initial = { ...release.initial, unrelated: snapshotTree(mirror) };
  assert.equal(initial.unrelated.files, 3);
  function verify(step: string) {
    assert.equal(fs.realpathSync.native(mirror), mirror);
    const reclaimed = isReclaimed();
    const current = { ...release.snapshot(), unrelated: snapshotTree(mirror) };
    const receipt = {
      issue: 237171,
      generation: release.generation,
      lane: lane.name,
      node: process.version,
      sourceSha: build.sourceSha,
      version: build.candidateVersion,
      step,
      reclaimed,
      ...current,
    };
    fs.appendFileSync(logPath, `${JSON.stringify(receipt)}\n`);
    verifyCheckpoint(step, reclaimed, initial, current);
  }
  verify("prepared");
  return { verify };
}
