import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const driver = fileURLToPath(
  new URL("./lib/upgrade-survivor/published-driver.mjs", import.meta.url),
);

test("published driver reports the same elapsed time after the wall clock moves back", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "published-timing-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = path.join(dir, "clock.mjs");
  fs.writeFileSync(
    clock,
    `
    import { existsSync } from "node:fs";
    const running = () => existsSync(${JSON.stringify(path.join(dir, "phase.txt"))});
    const wall = Date.now();
    Date.now = () => wall - (running() ? 60000 : 0);
    performance.now = () => running() ? 137 : 100;
  `,
  );
  const run = spawnSync(process.execPath, ["--import", clock, driver, driver, dir], {
    env: { ...process.env, CELL_DEADLINE_EPOCH_SECONDS: "1" },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.match(run.stderr, /resolve-driver exhausted the cell budget/);
  const exit = JSON.parse(fs.readFileSync(path.join(dir, "resolve-driver-exit.json"), "utf8"));
  assert.equal(exit.code, "ETIMEDOUT");
  assert.equal(exit.durationMs, 37);
  assert.ok(run.stdout.includes(`durationMs=${exit.durationMs}\n`));
});
