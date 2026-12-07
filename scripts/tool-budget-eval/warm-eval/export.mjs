#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { command } from "../knowledge-eval/common.mjs";
import { makePlan } from "./plan.mjs";
import { locations, readJson, writeJson, sha } from "./runtime.mjs";

const loc = locations(),
  plan = makePlan(),
  results = [];
for (const block of plan.blocks) {
  const file = path.join(loc.control, "runs", block.id, "block-result.json");
  try {
    results.push(await readJson(file));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}
const summary = {
  expectedBlocks: 24,
  expectedMeasuredRows: 72,
  retainedBlocks: results.length,
  completeBlocks: results.filter((r) => r.ok).length,
  validMeasuredRows: results.reduce((n, r) => n + r.valid, 0),
  correctMeasuredRows: results.reduce((n, r) => n + r.correct, 0),
  blocks: results.map((r) => ({
    blockId: r.block.id,
    ok: r.ok,
    valid: r.valid,
    correct: r.correct,
    accounting: r.accounting,
    failure: r.failure,
  })),
  warning:
    "Primer and measured-task costs are separate; missing/failed rows and unknown usage/cost are never zero or discarded. No noninferiority claim from this sample.",
};
await writeJson(path.join(loc.control, "summary.json"), summary);
const files = [];
async function scan(dir, rel = "") {
  for (const item of await fs.readdir(dir, { withFileTypes: true })) {
    const name = rel + item.name;
    if (item.isSymbolicLink()) continue;
    if (item.isDirectory()) {
      if (/^(plan|runs)(\/|$)/.test(name)) await scan(path.join(dir, item.name), name + "/");
    } else if (
      item.isFile() &&
      (/\.json$/.test(name) || /^runs\/[^/]+\/provider\/\d+\.response\.txt$/.test(name)) &&
      name !== "export-manifest.json"
    )
      files.push(name);
  }
}
await scan(loc.control);
files.sort();
const entries = await Promise.all(
  files.map(async (file) => ({
    path: file,
    bytes: (await fs.stat(path.join(loc.control, file))).size,
    sha256: sha(await fs.readFile(path.join(loc.control, file))),
  })),
);
await writeJson(path.join(loc.control, "export-manifest.json"), {
  entries,
  excludes: [
    "state",
    "participant",
    "home",
    "private process/browser profiles and logs",
    "unredacted openclaw.json",
    "environment and credentials",
  ],
});
files.push("export-manifest.json");
const list = path.join(loc.control, "export-files.nul");
await fs.writeFile(list, files.join("\0") + "\0", { mode: 0o600 });
const artifact = path.join(loc.root, "warm-eval-evidence.tar.gz");
await command(["tar", "-C", loc.control, "--null", "-T", list, "-czf", artifact], {
  timeoutMs: 120000,
});
console.log(
  "END " +
    JSON.stringify({
      phase: "warm-export",
      artifact,
      bytes: (await fs.stat(artifact)).size,
      sha256: sha(await fs.readFile(artifact)),
      summary: path.join(loc.control, "summary.json"),
      files: files.length,
    }),
);
