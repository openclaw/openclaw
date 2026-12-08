import { execFileSync as runCommand } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  normalizeBuildTimestamp,
  resolveBuildInfo,
  writeBuildInfo,
} from "../../scripts/write-build-info.ts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const sha = "a".repeat(40);
const timestamp = "2026-07-10T12:34:56.000Z";
function createPackage() {
  const rootDir = tempDirs.make("openclaw-build-info-");
  fs.writeFileSync(path.join(rootDir, "package.json"), '{"version":"2026.7.10"}\n');
  return rootDir;
}
const unavailableGit = () => {
  throw new Error("git unavailable");
};
const resolve = (
  env: NodeJS.ProcessEnv,
  execFileSync: (command: string, args: string[]) => string = unavailableGit,
) =>
  resolveBuildInfo({ rootDir: createPackage(), env, execFileSync, now: () => new Date(timestamp) });

it.each([false, true])("writes normalized provenance (release=%s)", (release) => {
  const rootDir = createPackage();
  const execFileSync = vi.fn((_command: string, _args: string[]): string => unavailableGit());
  const output = writeBuildInfo({
    rootDir,
    execFileSync,
    env: {
      GIT_COMMIT: sha.toUpperCase(),
      OPENCLAW_BUILD_TIMESTAMP: "2026-07-10T12:34:56Z",
      ...(release ? { OPENCLAW_CONTROL_UI_RELEASE_BUILD: "1" } : {}),
    },
  });
  // An explicit commit skips `git rev-parse`; without Git the catalog stamp is the build time.
  expect(execFileSync.mock.calls.map((call) => call[1][0])).not.toContain("rev-parse");
  expect(path.relative(rootDir, output)).toBe("dist/build-info.json");
  expect(JSON.parse(fs.readFileSync(output, "utf8"))).toEqual({
    version: "2026.7.10",
    commit: sha,
    builtAt: timestamp,
    modelCatalogUpdatedAt: timestamp,
    buildId: `2026.7.10-${release ? "release-" : ""}aaaaaaaaaaaa-2026-07-10T12-34-56.000Z`,
    // Deploy tooling reads this list; a build without the fence must never be cut over a fenced
    // store undrained (docs/design/continue-work-signal-v2.md §5.4.2).
    capabilities: ["continuation-turn-start-fence"],
  });
});

it.each([
  [{}, null],
  [{ GIT_SHA: sha }, sha],
  [{ GITHUB_SHA: sha }, sha],
])("resolves provenance without Git: %j", (env, expected) => {
  expect(resolve(env).commit).toBe(expected);
});

it("prefers the checked-out commit to workflow context", () => {
  const execFileSync = vi.fn((_command: string, _args: string[]) => "b".repeat(40));
  expect(resolve({ GITHUB_SHA: sha }, execFileSync).commit).toBe("b".repeat(40));
  expect(execFileSync.mock.calls.filter((call) => call[1][0] === "rev-parse")).toHaveLength(1);
});

it.each([
  [{ GIT_COMMIT: "bad", GIT_SHA: sha }, "GIT_COMMIT"],
  [{ GITHUB_SHA: "bad" }, "GITHUB_SHA"],
])("rejects malformed %j rather than falling back", (env, source) => {
  expect(() => resolve(env)).toThrow(`${source} must be a full 40-character Git commit SHA.`);
});

it.each([
  ["2026-07-10T12:34:56+00:00", "an ISO-8601 UTC timestamp ending in Z"],
  ["2026-02-30T12:34:56Z", "a valid ISO-8601 UTC timestamp"],
])("rejects invalid timestamp %s", (value, reason) => {
  expect(() => normalizeBuildTimestamp(value)).toThrow(
    `OPENCLAW_BUILD_TIMESTAMP must be ${reason}.`,
  );
});
it("normalizes fractional UTC timestamps", () => {
  expect(normalizeBuildTimestamp("2026-07-10T12:34:56.7Z")).toBe("2026-07-10T12:34:56.700Z");
});

function commitAt(rootDir: string, file: string, date: string) {
  fs.mkdirSync(path.dirname(path.join(rootDir, file)), { recursive: true });
  fs.writeFileSync(path.join(rootDir, file), `${date}\n`);
  const git = (...args: string[]) =>
    runCommand("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd: rootDir,
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      stdio: "ignore",
    });
  git("add", file);
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", file);
}

it("stamps the model catalog with its last manifest change, not the build time", () => {
  const rootDir = createPackage();
  runCommand("git", ["init", "-q"], { cwd: rootDir });
  commitAt(rootDir, "extensions/anthropic/openclaw.plugin.json", "2026-07-08T00:00:00Z");
  commitAt(rootDir, "src/index.ts", "2026-07-09T00:00:00Z");
  const build = () => resolveBuildInfo({ rootDir, env: {}, now: () => new Date(timestamp) });
  expect(build().modelCatalogUpdatedAt).toBe("2026-07-08T00:00:00.000Z");

  // Uncommitted manifest edits are as new as the build.
  fs.writeFileSync(path.join(rootDir, "extensions/anthropic/openclaw.plugin.json"), "{}\n");
  expect(build().modelCatalogUpdatedAt).toBe(timestamp);
});
