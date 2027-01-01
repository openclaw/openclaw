import fs from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { installedEntryPath } from "../../scripts/lib/cross-os-release-checks/install.ts";
import {
  needsCaptureProof,
  observeCapture,
  pinWindowsRelease,
  snapshotTree,
  verifyCheckpoint,
  verifyLazyStatus,
  verifyUpgrade,
} from "../../scripts/lib/cross-os-release-checks/windows-capture.ts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { makeReleaseLane } from "./release-lane.test-support.ts";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const build = {
  candidateVersion: "2026.11.37",
  sourceSha: "a".repeat(40),
  candidateTgz: "",
  candidateFileName: "",
  sourceDir: "",
};
function packageAt(root: string) {
  fs.mkdirSync(join(root, "dist"), { recursive: true });
  fs.writeFileSync(join(root, "package.json"), JSON.stringify({ version: build.candidateVersion }));
  fs.writeFileSync(
    join(root, "dist", "build-info.json"),
    JSON.stringify({ commit: build.sourceSha, buildId: "candidate" }),
  );
  fs.writeFileSync(join(root, "node-host-launcher.mjs"), "launcher");
  const cli = join(root, "openclaw.mjs");
  fs.writeFileSync(cli, "cli");
  return cli;
}
it("requires a real pinned upgrade only on the selected Windows candidate", () => {
  expect(needsCaptureProof(build.candidateVersion, "win32")).toBe(true);
  expect(needsCaptureProof(build.candidateVersion, "linux")).toBe(false);
  expect(needsCaptureProof("2026.11.36", "win32")).toBe(false);
  const check = (baseline: string, direct = false) =>
    verifyUpgrade(`openclaw@${baseline}`, baseline, build.candidateVersion, direct);
  check("2026.11.36");
  expect(() => check("2026.11.36", true)).toThrow(/real upgrade/);
  expect(() => check(build.candidateVersion)).toThrow(/real upgrade/);
  expect(() => check("2026.11.38")).toThrow(/real upgrade/);
  expect(() =>
    verifyUpgrade("openclaw@latest", "2026.11.36", build.candidateVersion, false),
  ).toThrow(/pinned/);
});
it("checks both the ordinary install and activated bytes independently of the bootstrap", () => {
  const root = dirs.make("release-capture-");
  const lane = makeReleaseLane(root, { prefixDir: join(root, "prefix") });
  const bootstrap = packageAt(dirname(installedEntryPath(lane.prefixDir)));
  const ordinary = pinWindowsRelease(lane, build);
  fs.writeFileSync(bootstrap, "changed");
  expect(ordinary.snapshot().prefix).not.toEqual(ordinary.initial.prefix);
  const resident = join(root, "git-install");
  const pointer = join(resident, "openclaw");
  const first = packageAt(join(resident, "releases", "one", "openclaw"));
  const other = packageAt(join(resident, "releases", "two", "openclaw"));
  const launcher = join(resident, "openclaw-launcher.mjs");
  fs.writeFileSync(launcher, "launcher");
  fs.writeFileSync(join(dirname(bootstrap), ".openclaw-launcher"), launcher);
  fs.symlinkSync(dirname(first), pointer, "junction");
  expect(() => pinWindowsRelease(lane, build, other)).toThrow(/pointer/);
  expect(() => pinWindowsRelease(lane, build, bootstrap)).toThrow();
  expect(() => pinWindowsRelease(lane, { ...build, sourceSha: "wrong" }, first)).toThrow(
    /commit mismatch/,
  );
  const active = pinWindowsRelease(lane, build, first);
  fs.writeFileSync(first, "changed");
  expect(active.snapshot().activated).not.toEqual(active.initial.activated);
  expect(active.snapshot().prefix).toEqual(active.initial.prefix);
  fs.writeFileSync(launcher, "broken");
  expect(active.snapshot().launcher).not.toEqual(active.initial.launcher);
  fs.unlinkSync(pointer);
  fs.symlinkSync(dirname(other), pointer, "junction");
  expect(active.snapshot).toThrow(/pointer/);
});
it("rejects stale capture, missing custody parent and unrelated damage without following junctions", () => {
  const root = dirs.make("release-custody-");
  const parent = join(root, "captures"),
    instance = join(parent, "instance");
  fs.mkdirSync(instance, { recursive: true });
  const reclaimed = observeCapture(instance);
  const unrelated = join(root, "unrelated");
  fs.mkdirSync(unrelated);
  fs.symlinkSync(parent, join(unrelated, "link"), "junction");
  const snapshot = () => ({ prefix: snapshotTree(unrelated), unrelated: snapshotTree(unrelated) });
  const initial = snapshot();
  verifyCheckpoint("prepared", reclaimed(), initial, snapshot());
  expect(() => verifyCheckpoint("after-models-set", reclaimed(), initial, snapshot())).toThrow(
    /custody/,
  );
  fs.rmdirSync(instance);
  verifyCheckpoint("after-models-set", reclaimed(), initial, snapshot());
  fs.writeFileSync(join(unrelated, "lazy.js"), "changed");
  expect(() =>
    verifyCheckpoint("after-stop", true, initial, {
      ...initial,
      unrelated: snapshotTree(unrelated),
    }),
  ).toThrow(/tree changed/);
  fs.renameSync(parent, join(root, "old"));
  fs.mkdirSync(parent);
  expect(reclaimed).toThrow();
});
it("requires nonempty main session status from the restarted core tool", () => {
  const details = { ok: true, agentId: "main", sessionKey: "agent:main:main", statusText: "ready" };
  const response = { ok: true, toolName: "session_status", source: "core", output: { details } };
  verifyLazyStatus(JSON.stringify(response));
  for (const invalid of [
    { source: "plugin" },
    { output: { isError: true, details } },
    { output: { details: { ...details, statusText: " " } } },
    { output: { details: { ...details, agentId: "other" } } },
  ]) {
    expect(() => verifyLazyStatus(JSON.stringify({ ...response, ...invalid }))).toThrow();
  }
});
