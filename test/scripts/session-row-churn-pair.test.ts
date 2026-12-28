import { spawnSync, type StdioOptions } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

const coordinator = new URL("../../scripts/perf/session-row-churn-pair.mjs", import.meta.url).href;
describe.skipIf(process.platform !== "linux")("session row churn campaign descriptor", () => {
  it("uses the parent's sparse descriptor and keeps it out of the guard", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "session-row-churn-pair-"));
    onTestFinished(() => rmSync(sandbox, { recursive: true, force: true }));
    const root = join(sandbox, "task", "run");
    for (const side of ["base", "fix"]) {
      const state = join(root, side, "state");
      mkdirSync(state, { recursive: true });
      writeFileSync(join(state, "team-shape-summary.json"), "{}");
      writeFileSync(join(state, "openclaw.json"), '{"gateway":{"port":62000}}');
    }
    const lock = join(sandbox, ".quiet-b.lock");
    const log = join(sandbox, "guard-result");
    writeFileSync(
      join(sandbox, "slot-b-guard.sh"),
      [
        "#!/bin/sh",
        "for f in /proc/$$/fd/*; do",
        '  if [ "$f" -ef "$PAIR_TEST_LOCK" ]; then echo leak > "$PAIR_TEST_LOG"; exit 91; fi',
        "done",
        'echo "$1" > "$PAIR_TEST_LOG"',
        "exit 11",
      ].join("\n") + "\n",
      { mode: 0o700 },
    );
    const fd = openSync(lock, "a");
    try {
      const acquired = spawnSync("flock", ["-nx", "3"], {
        stdio: ["ignore", "ignore", "ignore", fd],
      });
      expect(acquired.status).toBe(0);
      // Leaving holes before 83 exercises libuv's sparse inherited-descriptor case.
      const stdio: Exclude<StdioOptions, string> = Array(84).fill("ignore");
      stdio[1] = "pipe";
      stdio[2] = "pipe";
      stdio[83] = fd;
      const run = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `import {runSessionRowChurnPair as run} from ${JSON.stringify(coordinator)}; await run(process.argv[1],process.argv.slice(2))`,
          sandbox,
          "--root",
          root,
          "--checkout",
          sandbox,
          "--pair",
          "1",
          "--base-entry",
          "base",
          "--fix-entry",
          "fix",
          "--lock-fd",
          "83",
        ],
        {
          stdio,
          env: { ...process.env, PAIR_TEST_LOCK: lock, PAIR_TEST_LOG: log },
          timeout: 5000,
          encoding: "utf8",
        },
      );
      expect(run.error).toBeUndefined();
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("Team guard wait failed");
      expect(readFileSync(log, "utf8")).toBe("wait\n");
      expect(existsSync(join(root, "pair.json"))).toBe(false);
      expect(spawnSync("flock", ["-nx", lock, "true"]).status).toBe(1);
    } finally {
      closeSync(fd);
    }
    expect(spawnSync("flock", ["-nx", lock, "true"]).status).toBe(0);
  });
});
