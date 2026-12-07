#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BASE, ARMS, writeJson, sha, command, remoteOnly, locations } from "./common.mjs";

remoteOnly();
assert.equal(
  process.env.KNOWLEDGE_EVAL_SCRATCH_BUILD,
  "1",
  "Source mutation is permitted only in a task-owned remote scratch build.",
);
const budget = Number(process.argv[2]);
assert(ARMS.includes(budget), "Usage: prepare-arm.mjs 0|8000|13000");
const { repo, control } = locations();
assert.equal(
  await fs.realpath(repo),
  await fs.realpath(path.join(locations().root, "source")),
  "Build only in the launcher-owned source worktree.",
);
await fs.mkdir(control, { recursive: true, mode: 0o700 });
assert.equal((await command(["git", "rev-parse", "HEAD"], { cwd: repo })).trim(), BASE);
const relative = "src/agents/tool-surface-plan.ts";
const original = await command(["git", "show", BASE + ":" + relative], { cwd: repo });
assert(original.includes("const PLUGIN_ALWAYS_LOADED_TOOL_BYTES = 8_000;"));
const current = await fs.readFile(path.join(repo, relative), "utf8");
const normalized = current.replace(
  /const PLUGIN_ALWAYS_LOADED_TOOL_BYTES = [\d_]+;/,
  "const PLUGIN_ALWAYS_LOADED_TOOL_BYTES = 8_000;",
);
assert.equal(normalized, original, "The budget owner has unrelated edits.");
const changed = (await command(["git", "diff", "--name-only", BASE], { cwd: repo }))
  .trim()
  .split("\n")
  .filter(Boolean);
assert(
  changed.every((x) => x === relative),
  "Remote source contains unrelated tracked edits.",
);
const patched = original.replace(
  "const PLUGIN_ALWAYS_LOADED_TOOL_BYTES = 8_000;",
  "const PLUGIN_ALWAYS_LOADED_TOOL_BYTES = " + budget + ";",
);
await fs.writeFile(path.join(repo, relative), patched);
const buildLog = path.join(control, "build-b" + budget + ".log");
await command(["pnpm", "build"], {
  cwd: repo,
  env: { ...process.env, NODE_USE_ENV_PROXY: "1" },
  log: buildLog,
  timeoutMs: 1800000,
});
const tracked = (await command(["git", "ls-files", "-z"], { cwd: repo }))
  .split("\0")
  .filter(Boolean)
  .sort();
const inputs = [];
for (const file of tracked) {
  const info = await fs.lstat(path.join(repo, file));
  if (info.isFile())
    inputs.push({
      path: file,
      bytes: info.size,
      sha256: sha(await fs.readFile(path.join(repo, file))),
    });
  else if (info.isSymbolicLink())
    inputs.push({ path: file, symlink: await fs.readlink(path.join(repo, file)) });
}
const outputs = [];
async function walk(dir) {
  for (const entry of (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full);
    else if (entry.isFile())
      outputs.push({ path: path.relative(repo, full), sha256: sha(await fs.readFile(full)) });
    else if (entry.isSymbolicLink())
      outputs.push({ path: path.relative(repo, full), symlink: await fs.readlink(full) });
  }
}
await walk(path.join(repo, "dist"));
const here = path.dirname(fileURLToPath(import.meta.url));
const harness = [];
for (const file of (await fs.readdir(here)).sort())
  if (/\.(mjs|json|md)$/.test(file))
    harness.push({ path: file, sha256: sha(await fs.readFile(path.join(here, file))) });
const manifest = {
  baseCommit: BASE,
  budget,
  builtAt: new Date().toISOString(),
  buildCommand: "pnpm build",
  buildLog,
  sourceSha256: sha(JSON.stringify(inputs)),
  outputSha256: sha(JSON.stringify(outputs)),
  harnessSha256: sha(JSON.stringify(harness)),
  sourceFiles: inputs,
  outputFiles: outputs,
  harnessFiles: harness,
  sourceDiff: await command(["git", "diff", "--", relative], { cwd: repo }),
  limitation:
    "Dependency provenance is lockfile/package-input based; no live proof or model result is established by a build receipt. Parent knowledge-orchestrator.mjs owns compiled-arm reuse.",
};
await writeJson(path.join(repo, ".openclaw", "tmp", "knowledge-eval-build.json"), manifest);
console.log(
  JSON.stringify({
    ok: true,
    budget,
    sourceSha256: manifest.sourceSha256,
    outputSha256: manifest.outputSha256,
    buildLog,
  }),
);
