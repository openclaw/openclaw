/**
 * node --import ./scripts/tsx.mjs scripts/perf/worktree-eviction-history-measure.ts
 *   seed|measure /absolute/fixture [absolute-base-owner.ts]
 *
 * Fresh classifier process per sample. Run two baseline controls, then five
 * alternating baseline/candidate pairs. Both passes must give the same reasons.
 * Expect one cold history render, one render after five commits, and lower
 * median/p95 Git and owner wall time without a >20% CPU/allocation regression.
 */
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { loadavg } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getHeapStatistics } from "node:v8";
import type { WorktreeEvictionCandidate } from "../../src/agents/worktrees/git-worktree-operations.js";

const [action, fixture, baseFile] = process.argv.slice(2);
assert(fixture && (action === "seed" || action === "measure"));
const root = path.resolve(fixture);
const repoRoot = path.join(root, "repo");
const git = (...args: string[]) =>
  execFileSync("git", ["-C", repoRoot, ...args], { encoding: "utf8" }).trim();
const records = Array.from({ length: 20 }, (_, index) => ({
  id: `branch-${index}`,
  branch: `branch-${index}`,
  repoRoot,
  path: path.join(root, `tree-${index}`),
}));

if (action === "seed") {
  mkdirSync(root);
  mkdirSync(repoRoot);
  git("init", "--quiet", "--template=", "-b", "main");
  git("config", "gc.auto", "0");
  git("config", "maintenance.auto", "false");
  const identity = "Fixture <fixture@example.invalid>";
  function blob(mark: number, body: string) {
    return `blob\nmark :${mark}\ndata ${Buffer.byteLength(body)}\n${body}\n`;
  }
  function commit(ref: string, mark: number, parent: number | undefined, changes: string) {
    return (
      `commit refs/heads/${ref}\nmark :${mark}\ncommitter ${identity} ${1700000000 + mark} +0000\n` +
      `data 7\nfixture\n${parent === undefined ? "" : `from :${parent}\n`}${changes}\n`
    );
  }
  const payload = Array.from({ length: 300 }, (_, index) =>
    createHash("sha256").update(String(index)).digest("hex").slice(0, 59),
  );
  const filename = (index: number) => `src/${Math.floor(index / 100)}/file-${index}.txt`;
  const update = (index: number, mark: number) => `M 100644 :${mark} ${filename(index)}\n`;
  const initial = payload.join("\n") + "\n";
  const history = [
    blob(1, initial),
    commit(
      "main",
      2,
      undefined,
      Array.from({ length: 62_000 }, (_, index) => update(index, 1)).join(""),
    ),
  ];
  for (let n = 1; n <= 605; n++) {
    const mark = 1000 + n;
    const changes = [];
    for (let file = 0; file < 6; file++) {
      const index = (n * 97 + file * 101) % 62_000;
      const lines = payload.toSpliced(
        20 * file,
        30,
        ...payload.slice(0, 30).map((line) => `${n} ${file} ${line}`),
      );
      const data = 10_000 + n * 6 + file;
      history.push(blob(data, lines.join("\n") + "\n"));
      changes.push(update(index, data));
    }
    const ref = n <= 600 ? "main" : "advanced";
    history.push(commit(ref, mark, n === 1 ? 2 : mark - 1, changes.join("")));
  }
  for (const [index, record] of records.entries()) {
    const mark = 20_000 + index;
    history.push(
      blob(mark, `unlanded ${index}\n`),
      commit(record.branch, 21_000 + index, index === 0 ? 2 : 1000 + index, update(index, mark)),
    );
  }
  execFileSync("git", ["-C", repoRoot, "fast-import", "--quiet"], { input: history.join("") });
  for (const record of records) {
    git("worktree", "add", "--no-checkout", record.path, record.branch);
  }
} else {
  const owner = new URL("../../src/agents/worktrees/eviction.runtime.ts", import.meta.url).href;
  if (baseFile) {
    registerHooks({
      load(url, context, next) {
        return next(url === owner ? pathToFileURL(path.resolve(baseFile)).href : url, context);
      },
    });
  }
  const { classifyWorktreeEvictions, prepareWorktreeEvictionRepositories } =
    await import("../../src/agents/worktrees/eviction.runtime.js");
  const [repository] = await prepareWorktreeEvictionRepositories([repoRoot]);
  assert(repository?.defaultHead);
  const upstream = [git("rev-parse", "main"), git("rev-parse", "advanced")];
  const spawn = childProcess.spawn;
  const samples = [];
  let gitWallMs = 0;
  let gitCalls = 0;
  let patchLogs = 0;
  Object.defineProperty(childProcess, "spawn", {
    value: (...args: Parameters<typeof spawn>) => {
      const start = performance.now();
      const child = spawn(...args);
      gitCalls++;
      if (Array.isArray(args[1]) && args[1].includes("log") && args[1].includes("-p")) {
        patchLogs++;
      }
      child.once("close", () => {
        gitWallMs += performance.now() - start;
      });
      return child;
    },
  });
  syncBuiltinESMExports();
  for (const defaultHead of upstream) {
    gitWallMs = gitCalls = patchLogs = 0;
    const cpu = process.cpuUsage();
    const allocated = getHeapStatistics().total_allocated_bytes;
    const start = performance.now();
    const results: WorktreeEvictionCandidate[] = [];
    for (let offset = 0; offset < records.length; offset += 8) {
      results.push(
        ...(await classifyWorktreeEvictions(
          records.slice(offset, offset + 8).map(({ id, branch, path: checkout }) => ({
            id,
            branch,
            repoRoot,
            head: repository.heads[checkout],
            defaultHead,
          })),
        )),
      );
    }
    const ownerWallMs = performance.now() - start;
    const used = process.cpuUsage(cpu);
    const ownerAllocatedBytes = getHeapStatistics().total_allocated_bytes - allocated;
    assert.deepEqual(
      results,
      records.map(({ id }) => ({ id, reason: "idle-age" })),
    );
    samples.push({
      ownerWallMs,
      gitWallMs,
      gitCalls,
      patchLogs,
      ownerCpuMs: (used.user + used.system) / 1000,
      ownerAllocatedBytes,
      load: loadavg(),
    });
  }
  console.log(JSON.stringify(samples));
}
