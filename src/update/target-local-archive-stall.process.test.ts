import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// What the review finding is actually about is when the CLI *process terminates*, not
// what resolveTarget returns. Before the fix the timeout error was already reported at
// the budget, yet the process stayed alive until the stalled mount answered: Node cannot
// cancel a filesystem call once it is in flight, and `process.exit()` waits for it too.
// Neither half is observable from an in-process assertion, so this drives a real child
// process and lets spawnSync's own timeout be the verdict -- a process that only ends
// when the stall ends cannot finish inside the limit.
//
// The stand-in for a stalled mount is a writerless FIFO at the staged-copy destination,
// which `fs.copyFile` blocks in the kernel trying to open. The staging directory belongs
// to this test, so nothing outside the update flow is affected. A genuinely hung mount
// blocks in TASK_KILLABLE rather than TASK_INTERRUPTIBLE sleep, which a FIFO cannot
// reproduce; the pull request states what that difference does and does not cover.

const STAGED_ARCHIVE_NAME = "openclaw.tgz";
const UPDATE_BUDGET_MS = 1_000;
// The fixed resolver terminates near the budget. The defect only ends when the FIFO is
// answered, which this test deliberately never does, so the limit separates the two
// without having to be tight: tsx transpilation costs a few seconds on every run.
const TERMINATION_LIMIT_MS = 30_000;

describe.skipIf(process.platform === "win32")(
  "a stalled local update archive does not hold the CLI process open",
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-target-stall-"));
    const staging = path.join(root, "staging");

    afterAll(() => {
      // The FIFO is still writerless here, so removing it cannot block.
      fs.rmSync(root, { recursive: true, force: true });
    });

    it("reports the update timeout and terminates at the budget", () => {
      const source = path.join(root, "package");
      fs.mkdirSync(source, { recursive: true });
      fs.writeFileSync(
        path.join(source, "package.json"),
        JSON.stringify({ name: "openclaw", version: "2027.1.2" }),
      );
      const archive = path.join(root, STAGED_ARCHIVE_NAME);
      execFileSync("tar", ["-czf", archive, "-C", root, "package"]);

      // The staged destination is the stall: the copy can never complete, so the update
      // has to give up at its budget and the process still has to be able to exit.
      fs.mkdirSync(staging, { recursive: true });
      execFileSync("mkfifo", [path.join(staging, STAGED_ARCHIVE_NAME)]);

      const result = spawnSync(
        process.execPath,
        [
          `--import=${new URL("../../scripts/tsx.mjs", import.meta.url).href}`,
          "--input-type=module",
          "-e",
          `
          import { resolveTarget } from ${JSON.stringify(new URL("./target.ts", import.meta.url).href)};
          try {
            await resolveTarget({
              kind: "package",
              channel: "stable",
              tag: ${JSON.stringify(archive)},
              staging: ${JSON.stringify(staging)},
              timeoutMs: ${UPDATE_BUDGET_MS},
            });
            console.log(JSON.stringify({ outcome: "resolved" }));
          } catch (error) {
            console.log(JSON.stringify({ outcome: "error", message: error.message }));
          }
          `,
        ],
        {
          encoding: "utf8",
          timeout: TERMINATION_LIMIT_MS,
          env: {
            ...process.env,
            HOME: root,
            USERPROFILE: root,
            OPENCLAW_STATE_DIR: path.join(root, "state"),
            TERM: "dumb",
          },
        },
      );

      // A process that waits for the stall trips the timeout instead of reporting.
      expect(result.error?.code, `child failed: ${result.stderr}`).not.toBe("ETIMEDOUT");
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}")).toEqual({
        outcome: "error",
        message:
          "Reading the local update archive exceeded the update timeout; try again or raise the update timeout.",
      });
      // Nothing was staged from an archive whose copy never finished: the abandoned
      // staged path is removed, so the update left the serving release untouched.
      expect(fs.existsSync(path.join(staging, STAGED_ARCHIVE_NAME))).toBe(false);
      expect(fs.existsSync(path.join(staging, "openclaw"))).toBe(false);
    });
  },
);
