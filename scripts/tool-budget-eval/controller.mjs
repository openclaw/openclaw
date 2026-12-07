import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { command, locations, BASE, readJson, writeJson } from "./knowledge-eval/common.mjs";
const here = path.dirname(fileURLToPath(import.meta.url));
const H = path.resolve(here, "knowledge-eval");
const loc = locations();
const builds = path.join(loc.root, "builds");
const manifest = path.join(loc.repo, ".openclaw/tmp/knowledge-eval-build.json");
const owner = path.join(loc.repo, "src/agents/tool-surface-plan.ts");
const original = await command(["git", "show", BASE + ":src/agents/tool-surface-plan.ts"], {
  cwd: loc.repo,
});
let current = null;
async function stash() {
  if (current === null) return;
  await fs.rename(path.join(loc.repo, "dist"), path.join(builds, String(current), "dist"));
  current = null;
}
async function restore(budget) {
  assert.equal(current, null);
  await fs.writeFile(
    owner,
    original.replace(
      "const PLUGIN_ALWAYS_LOADED_TOOL_BYTES = 8_000;",
      "const PLUGIN_ALWAYS_LOADED_TOOL_BYTES = " + budget + ";",
    ),
  );
  await fs.rename(path.join(builds, String(budget), "dist"), path.join(loc.repo, "dist"));
  await fs.copyFile(path.join(builds, String(budget), "manifest.json"), manifest);
  current = budget;
}
if (process.argv[2] === "prepare") {
  await fs.mkdir(builds, { recursive: true });
  await command(["node", path.join(H, "plan.mjs"), "2", path.join(loc.control, "plan")], {
    cwd: loc.repo,
  });
  for (const budget of [0, 8000, 13000]) {
    await command(["node", path.join(H, "prepare-arm.mjs"), String(budget)], {
      cwd: loc.repo,
      log: path.join(loc.control, "prepare-" + budget + ".log"),
      timeoutMs: 1800000,
    });
    await fs.mkdir(path.join(builds, String(budget)), { recursive: true });
    await fs.copyFile(manifest, path.join(builds, String(budget), "manifest.json"));
    await fs.copyFile(manifest, path.join(loc.control, "build-b" + budget + ".manifest.json"));
    current = budget;
    await stash();
  }
  await restore(0);
  try {
    await command(["node", path.join(H, "seed.mjs")], {
      cwd: loc.repo,
      log: path.join(loc.control, "seed.log"),
      timeoutMs: 300000,
    });
    await command(["node", path.join(H, "qualify.mjs")], {
      cwd: loc.repo,
      log: path.join(loc.control, "qualify.log"),
      timeoutMs: 300000,
    });
    await command(["node", path.join(H, "accounting-check.mjs")], {
      cwd: loc.repo,
      log: path.join(loc.control, "accounting-check.log"),
      timeoutMs: 60000,
    });
    await command(["node", path.resolve(H, "../warm-eval/prepare.mjs")], {
      cwd: loc.repo,
      log: path.join(loc.control, "warm-prepare.log"),
      timeoutMs: 300000,
    });
  } finally {
    await stash();
  }
  await writeJson(path.join(loc.control, "prepared.json"), {
    base: BASE,
    budgets: [0, 8000, 13000],
    seed: "same vault reused at same absolute path for every block",
    builds: "each arm built once; restored without changing artifact bytes",
    preparedAt: new Date().toISOString(),
  });
  console.log("PREPARED");
} else if (process.argv[2] === "paid") {
  const plan = await readJson(path.join(loc.control, "plan/plan.json"));
  let error;
  try {
    for (const block of plan.blocks) {
      console.log("BLOCK_BEGIN " + block.id);
      await restore(block.budget);
      try {
        await command(
          [
            "node",
            path.join(H, "run-block.mjs"),
            path.join(loc.control, "plan", block.id + ".json"),
          ],
          {
            cwd: loc.repo,
            log: path.join(loc.control, "block-" + block.id + ".log"),
            timeoutMs: 900000,
          },
        );
      } finally {
        await stash();
      }
      console.log("BLOCK_END " + block.id);
    }
    const warmPlan = await readJson(
      path.join(process.env.WARM_EVAL_ROOT, "controller/plan/plan.json"),
    );
    for (const block of warmPlan.blocks) {
      console.log("WARM_BLOCK_BEGIN " + block.id);
      await restore(block.budget);
      try {
        await command(
          [
            "node",
            path.resolve(H, "../warm-eval/run-block.mjs"),
            path.join(process.env.WARM_EVAL_ROOT, "controller/plan", block.id + ".json"),
          ],
          {
            cwd: loc.repo,
            log: path.join(loc.control, "warm-block-" + block.id + ".log"),
            timeoutMs: 1200000,
          },
        );
      } finally {
        await stash();
      }
      console.log("WARM_BLOCK_END " + block.id);
    }
  } catch (e) {
    error = { name: e.name, message: e.message };
    process.exitCode = 1;
  } finally {
    await command(
      [
        "node",
        path.join(H, "summarize.mjs"),
        path.join(loc.control, "plan/plan.json"),
        loc.control,
        path.join(loc.control, "summary.json"),
      ],
      { cwd: loc.repo, timeoutMs: 60000 },
    ).catch((e) => {
      error ??= { name: e.name, message: e.message };
      process.exitCode = 1;
    });
    await writeJson(path.join(loc.control, "matrix-terminal.json"), {
      endedAt: new Date().toISOString(),
      error,
      completed: !error,
    });
    console.log("END " + JSON.stringify({ completed: !error, error }));
  }
} else throw new Error("Expected prepare or paid");
