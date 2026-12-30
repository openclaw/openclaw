import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const runner = readFileSync("scripts/docker/install-sh-smoke/run.sh", "utf8");
const start = runner.indexOf("verify_historical_self_update_warning() {");
const callerStart = runner.indexOf("run_update_candidate() {");
const end = runner.indexOf("\nrun_npm_global_smoke()", callerStart);
const functions = runner.slice(start < 0 ? callerStart : start, end);
const verifyPath = path.resolve("scripts/docker/install-sh-common/cli-verify.sh");
const warning = (written: string, running: string) =>
  `Your OpenClaw config was written by version ${written}, but this command is running ${running}.`;
const historicalWarning = warning("2026.9.5", "2026.9.4");
const posixIt = process.platform === "win32" ? it.skip : it;
type VersionField =
  | "beforeBuild"
  | "manifestName"
  | "installedBuild"
  | "reportedBuild"
  | "freshVersion"
  | "manifestVersion"
  | "afterVersion"
  | "beforeVersion";
type Fixture = Partial<
  Record<VersionField | "baseline" | "expectVersion" | "freshWarning" | "updateWarning", string> &
    Record<"freshExit" | "updateExit" | "globalExit", number> & { foreignPath: boolean }
>;
function runFixture(options: Fixture = {}) {
  const root = tempDirs.make("installer-historical-warning-");
  const bin = path.join(root, "bin");
  const npmRoot = path.join(root, "global");
  const packageRoot = path.join(npmRoot, "openclaw");
  mkdirSync(bin);
  mkdirSync(packageRoot, { recursive: true });
  const cli = path.join(packageRoot, "openclaw.mjs");
  const body = `#!/usr/bin/env bash
case "$1" in
  update) cat "$PAYLOAD"; printf '%s\\n' "$UPDATE_WARNING" >&2; exit "$UPDATE_EXIT" ;;
  --version) printf 'OpenClaw %s\\n' "$FRESH_VERSION"; printf '%s' "$FRESH_WARNING" >&2; exit "$FRESH_EXIT" ;;
  --help) printf 'fresh-help\\n' >> "$HELP_MARKER" ;;
  *) exit 90 ;;
esac
`;
  writeFileSync(cli, body, { mode: 0o755 });
  if (options.foreignPath) {
    writeFileSync(path.join(bin, "openclaw"), body, { mode: 0o755 });
  } else {
    symlinkSync(cli, path.join(bin, "openclaw"));
  }
  const json = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value));
  json(path.join(packageRoot, "package.json"), {
    name: options.manifestName ?? "openclaw",
    version: options.manifestVersion ?? "2026.9.5",
    bin: { openclaw: "openclaw.mjs" },
  });
  mkdirSync(path.join(packageRoot, "dist"));
  json(path.join(packageRoot, "dist/build-info.json"), {
    buildId: options.installedBuild ?? "candidate",
  });
  const payload = path.join(root, "payload.json");
  const url = "https://candidate.invalid/candidate.tgz";
  json(payload, {
    status: "ok",
    before: { version: options.beforeVersion ?? "2026.9.4", buildId: options.beforeBuild },
    after: {
      version: options.afterVersion ?? "2026.9.5",
      buildId: options.reportedBuild ?? "candidate",
    },
    steps: [
      { name: "global update", exitCode: options.globalExit ?? 0, command: `npm install ${url}` },
      { name: "openclaw doctor", exitCode: 0 },
    ],
  });
  const command = `set -euo pipefail
source ${JSON.stringify(verifyPath)}
${functions}
quiet_npm() { printf '%s\\n' "$FAKE_NPM_ROOT"; }
global_package_root() { printf '%s/%s\\n' "$FAKE_NPM_ROOT" "$PACKAGE_NAME"; }
run_with_heartbeat() { shift; "$@"; }
print_install_audit() { :; }
run_update_candidate "$BASELINE" applied --no-restart
`;
  return spawnSync("bash", ["--noprofile", "--norc", "-c", command], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: root,
      PACKAGE_NAME: "openclaw",
      UPDATE_EXPECT_VERSION: options.expectVersion ?? "2026.9.5",
      UPDATE_TAG_URL: url,
      BASELINE: options.baseline ?? "2026.9.4",
      PAYLOAD: payload,
      FAKE_NPM_ROOT: npmRoot,
      UPDATE_WARNING: options.updateWarning ?? historicalWarning,
      UPDATE_EXIT: String(options.updateExit ?? 0),
      FRESH_VERSION: options.freshVersion ?? "2026.9.5",
      FRESH_WARNING: options.freshWarning ?? "",
      FRESH_EXIT: String(options.freshExit ?? 0),
      HELP_MARKER: path.join(root, "fresh-help"),
    },
  });
}

posixIt("accepts historical 9.4 warning only after the fresh CLI and global package agree", () => {
  const result = runFixture();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("cli=openclaw installed=2026.9.5 expected=2026.9.5");
  expect(result.stderr).toContain("fresh PATH and global install verified as 2026.9.5");
  expect(result.stderr).toContain(historicalWarning);
});
const novemberPair: Fixture = {
  baseline: "2026.11.10",
  beforeVersion: "2026.11.10",
  expectVersion: "2026.11.11",
  afterVersion: "2026.11.11",
  manifestVersion: "2026.11.11",
  freshVersion: "2026.11.11",
  updateWarning: warning("2026.11.11", "2026.11.10"),
};
posixIt("accepts the published 2026.11.10 updater warning on the same proof", () => {
  const result = runFixture(novemberPair);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain("fresh PATH and global install verified as 2026.11.11");
});
posixIt.each(
  Object.entries({
    "stale PATH executable": { freshVersion: "2026.11.10" },
    "stale global package": { manifestVersion: "2026.11.10" },
    "mismatched warning versions": { updateWarning: warning("2026.11.12", "2026.11.10") },
    "a later target from the same baseline": {
      expectVersion: "2026.11.12",
      afterVersion: "2026.11.12",
      manifestVersion: "2026.11.12",
      freshVersion: "2026.11.12",
      updateWarning: warning("2026.11.12", "2026.11.10"),
    },
  } satisfies Record<string, Fixture>),
)("rejects 2026.11.10 pair with %s", (_name, fixture) => {
  const result = runFixture({ ...novemberPair, ...fixture });
  expect(result.status).not.toBe(0);
  expect(result.stderr).not.toContain("fresh PATH and global install verified");
});
const stablePatchPair: Fixture = {
  baseline: "2026.11.11",
  beforeVersion: "2026.11.11",
  expectVersion: "2026.11.12",
  afterVersion: "2026.11.12",
  manifestVersion: "2026.11.12",
  freshVersion: "2026.11.12",
  updateWarning: warning("2026.11.12", "2026.11.11"),
};
posixIt(
  "accepts the exact old-process warning after a verified 2026.11.11 to 2026.11.12 update",
  () => {
    const result = runFixture(stablePatchPair);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("fresh PATH and global install verified as 2026.11.12");
  },
);
posixIt.each(
  Object.entries({
    "a matching-version foreign PATH executable": { foreignPath: true },
    "a duplicate old-process warning": {
      updateWarning: [stablePatchPair.updateWarning, stablePatchPair.updateWarning].join("\n"),
    },
    "a fresh-process warning": { freshWarning: warning("2026.11.13", "2026.11.12") },
    "a nonzero updater exit": { updateExit: 7 },
    "an unverified later target": {
      expectVersion: "2026.11.13",
      afterVersion: "2026.11.13",
      manifestVersion: "2026.11.13",
      freshVersion: "2026.11.13",
      updateWarning: warning("2026.11.13", "2026.11.11"),
    },
  } satisfies Record<string, Fixture>),
)("rejects the 2026.11.11 updater warning with %s", (_name, fixture) => {
  const result = runFixture({ ...stablePatchPair, ...fixture });
  expect(result.status).not.toBe(0);
  expect(result.stderr).not.toContain("fresh PATH and global install verified");
});
posixIt.each([
  ["2026.11.13", true],
  ["2026.11.14", false],
] as const)("checks the exact 2026.11.12 updater warning for target %s", (target, accepted) => {
  const result = runFixture({
    baseline: "2026.11.12",
    beforeVersion: "2026.11.12",
    expectVersion: target,
    afterVersion: target,
    manifestVersion: target,
    freshVersion: target,
    updateWarning: warning(target, "2026.11.12"),
  });
  expect(result.status, result.stderr).toBe(accepted ? 0 : 1);
  expect(result.stderr).toContain(
    accepted
      ? "fresh PATH and global install verified as 2026.11.13"
      : "ERROR: openclaw update emitted a self-update version-skew warning",
  );
});
const negatives: Record<string, Fixture> = {
  "stale PATH executable": { freshVersion: "2026.9.4" },
  "foreign PATH executable with matching version": { foreignPath: true },
  "stale global package": { manifestVersion: "2026.9.4" },
  "fresh process failure": { freshExit: 4 },
  "fresh process future-config warning": { freshWarning: warning("2026.9.6", "2026.9.5") },
  "nonzero updater exit": { updateExit: 7 },
  "failed global update step": { globalExit: 1 },
  "wrong JSON after version": { afterVersion: "2026.9.4" },
  "wrong JSON before version": { beforeVersion: "2026.9.3" },
  "unproved historical baseline": {
    baseline: "2026.9.3",
    beforeVersion: "2026.9.3",
    updateWarning: historicalWarning.replace("running 2026.9.4", "running 2026.9.3"),
  },
  "additional future-config warning": {
    updateWarning: `${historicalWarning}\n${warning("2026.9.6", "2026.9.4")}`,
  },
  "duplicate warning": { updateWarning: `${historicalWarning}\n${historicalWarning}` },
};
posixIt.each(Object.entries(negatives))("rejects %s", (_name, fixture) => {
  const result = runFixture(fixture);
  expect(result.status).not.toBe(0);
  expect(result.stderr).not.toContain("fresh PATH and global install verified");
});

const extendedPair = {
  baseline: "2026.11.34",
  beforeVersion: "2026.11.34",
  expectVersion: "2026.11.35",
  afterVersion: "2026.11.35",
  manifestVersion: "2026.11.35",
  freshVersion: "2026.11.35",
  updateWarning: warning("2026.11.35", "2026.11.34"),
};
posixIt("retains the published 11.34 warning after verifying the exact 11.35 build", () => {
  const result = runFixture(extendedPair);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain(extendedPair.updateWarning);
  expect(result.stderr).toContain("fresh PATH and global install verified as 2026.11.35");
});
posixIt.each([
  { installedBuild: "other" },
  { reportedBuild: "" },
  { manifestName: "other" },
  { foreignPath: true },
  { freshWarning: extendedPair.updateWarning },
  { updateWarning: `${extendedPair.updateWarning}\n${extendedPair.updateWarning}` },
  {
    baseline: "2026.11.33",
    beforeVersion: "2026.11.33",
    updateWarning: warning("2026.11.35", "2026.11.33"),
  },
])("rejects unverified 11.34 update %j", (override) => {
  const result = runFixture({ ...extendedPair, ...override });
  expect(result.status).not.toBe(0);
  expect(result.stderr).not.toContain("fresh PATH and global install verified");
});

const extended36Pair = {
  beforeBuild: "2026.11.35-release-35f55d01f723-2026-12-25T11-11-43.753Z",
  baseline: "2026.11.35",
  beforeVersion: "2026.11.35",
  expectVersion: "2026.11.36",
  afterVersion: "2026.11.36",
  manifestVersion: "2026.11.36",
  freshVersion: "2026.11.36",
  updateWarning: warning("2026.11.36", "2026.11.35"),
};
posixIt("retains the published 11.35 warning after verifying the exact 11.36 build", () => {
  const result = runFixture(extended36Pair);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain(extended36Pair.updateWarning);
  expect(result.stderr).toContain("fresh PATH and global install verified as 2026.11.36");
});
posixIt.each([
  { beforeBuild: "other" },
  { updateExit: 7 },
  { globalExit: 1 },
  { freshVersion: "2026.11.35" },
  { updateWarning: warning("2026.11.37", "2026.11.35") },
  { installedBuild: "other" },
  { reportedBuild: "" },
  { manifestName: "other" },
  { foreignPath: true },
  { freshWarning: extended36Pair.updateWarning },
  { updateWarning: `${extended36Pair.updateWarning}\n${extended36Pair.updateWarning}` },
  {
    baseline: "2026.11.34",
    beforeVersion: "2026.11.34",
    updateWarning: warning("2026.11.36", "2026.11.34"),
  },
])("rejects unverified 11.35 update %j", (override) => {
  const result = runFixture({ ...extended36Pair, ...override });
  expect(result.status).not.toBe(0);
  expect(result.stderr).not.toContain("fresh PATH and global install verified");
});
