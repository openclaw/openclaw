import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const helpers = path.resolve("skills/tmux/scripts");
const optionCases = [
  ["find-sessions.sh", ["-L", "--socket", "-S", "--socket-path", "-q", "--query"]],
  [
    "wait-for-text.sh",
    ["-t", "--target", "-p", "--pattern", "-T", "--timeout", "-i", "--interval", "-l", "--lines"],
  ],
] as const;

describe.runIf(process.platform === "darwin" || process.platform === "linux")(
  "bundled tmux helpers",
  () => {
    for (const [script, options] of optionCases) {
      it.each([...options])(`${script} names a missing value for %s`, (option) => {
        const result = spawnSync("/bin/bash", [path.join(helpers, script), option], {
          encoding: "utf8",
          timeout: 5_000,
        });
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain(option);
      });
    }

    const tmuxError = spawnSync("tmux", ["-V"], { timeout: 5_000 }).error;
    it.skipIf(tmuxError && "code" in tmuxError && tmuxError.code === "ENOENT")(
      "reports the pane that could not be captured",
      () => {
        // TMUX_TMPDIR keeps the helper's default socket private. A short path fits Darwin's socket limit.
        const root = mkdtempSync("/tmp/oc-tmux-");
        const socketDir = path.join(root, `tmux-${process.getuid!()}`);
        const socket = path.join(socketDir, "default");
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          TMUX_TMPDIR: root,
          LC_ALL: "C",
          SHELL: "/bin/sh",
        };
        delete env.TMUX;
        const run = (command: string, args: string[]) =>
          spawnSync(command, args, { encoding: "utf8", env, timeout: 10_000 });
        try {
          mkdirSync(socketDir, { mode: 0o700 });
          const session = run("tmux", [
            "-S",
            socket,
            "-f",
            "/dev/null",
            "new-session",
            "-d",
            "-s",
            "probe",
            "sleep 60",
          ]);
          expect(session.status, session.error?.message ?? session.stderr).toBe(0);
          try {
            const result = run("/bin/bash", [
              path.join(helpers, "wait-for-text.sh"),
              "-t",
              "probe:0.9",
              "-F",
              "-p",
              "ready",
              "-T",
              "0",
            ]);
            expect(result.status, result.error?.message ?? result.stderr).toBe(1);
            expect(result.stderr).toContain("probe:0.9");
            expect(result.stderr).toContain("can't find pane: 9");
          } finally {
            const close = run("tmux", ["-S", socket, "kill-session", "-t", "=probe"]);
            expect(close.status, close.error?.message ?? close.stderr).toBe(0);
          }
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    );
  },
);
