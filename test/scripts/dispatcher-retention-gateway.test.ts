import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const launcher = fileURLToPath(
  new URL("../../scripts/perf/dispatcher-retention-gateway.mjs", import.meta.url),
);

it.skipIf(process.platform === "win32")("reaps the child on either count verdict", () => {
  const root = realpathSync(tempDirs.make("dispatcher-launcher-"));
  const dist = path.join(root, "dist");
  const out = path.join(root, "out");
  mkdirSync(dist);
  const env = {
    HOME: root,
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("commit", "--allow-empty", "-qm", "fixture");
  const head = git("rev-parse", "HEAD");
  // A real persistent child owns the synthetic receipt. The production preload and
  // built Gateway have a separate, heavier heap-snapshot qualification.
  writeFileSync(
    path.join(dist, "entry.js"),
    `
    import fs from "node:fs";
    import { isMainThread, threadId } from "node:worker_threads";
    fs.writeFileSync(process.env.PROBE_SNAPSHOT, "fixture snapshot");
    fs.writeFileSync(process.env.OPENCLAW_RETENTION_OUTPUT, JSON.stringify({
      alive: 0, pid: process.pid, isMainThread, threadId, entry: process.argv[1],
      dispatcherModule: process.env.OPENCLAW_RETENTION_ENTRY, home: process.env.HOME
    }));
    setTimeout(() => {}, 30000);
  `,
  );
  const cases = [
    ["clean", [], 0],
    ["mismatch", ["16"], 1],
  ] as const;
  for (const [label, expectation, code] of cases) {
    const args = [launcher, root, label, out, ...expectation];
    const trace = path.join(root, `${label}-git-trace.jsonl`);
    const result = spawnSync(resolveTestNodeExecPath(), args, {
      env: { ...env, GIT_TRACE2_EVENT: trace, GIT_TRACE2_ENV_VARS: "HOME" },
      encoding: "utf8",
      timeout: 10000,
    });
    expect(result.status, result.stderr).toBe(code);
    const report = JSON.parse(readFileSync(path.join(out, `${label}-gateway.json`), "utf8"));
    expect(JSON.parse(result.stdout)).toEqual(report);
    expect(report).toMatchObject({
      alive: 0,
      head,
      isMainThread: true,
      threadId: 0,
      parentVerifiedGatewayPid: report.pid,
      home: path.join(out, `${label}-state`),
    });
    expect(() => process.kill(-report.pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    const gitEvents = readFileSync(trace, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(gitEvents).toContainEqual(
      expect.objectContaining({ event: "def_param", param: "HOME", value: root }),
    );
  }
});
