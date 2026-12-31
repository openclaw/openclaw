import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { copyPrWrapperSources, createIndependentPrFixtureEnv } from "./pr-wrapper.test-support.js";

const temps = useAutoCleanupTempDirTracker(afterEach);
const describePosix = process.platform === "win32" ? describe.skip : describe;

describePosix("scripts/pr workspace preflight", () => {
  it.for(["canonical", "linked", "materialized"])(
    "reports physical artifact paths without dependencies or PR state changes from %s code",
    async (route, { signal }) => {
      const root = realpathSync(temps.make("pr-workspace-"));
      const owner = join(root, "owner");
      const caller = join(root, "task");
      const artifacts = join(caller, "native-artifacts");
      const env: NodeJS.ProcessEnv = {
        ...createIndependentPrFixtureEnv(),
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        HOME: root,
        TMPDIR: root,
        OPENCLAW_PR_TOOLING_ROOT: join(root, "missing-dependencies"),
      };
      const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-C", cwd, ...args], { env, encoding: "utf8" }).trim();
      const origin = join(root, "origin.git");
      git(root, "init", "--bare", origin);
      copyPrWrapperSources(owner);
      git(owner, "init", "-q", "-b", "main");
      git(owner, "remote", "add", "origin", origin);
      git(owner, "config", "core.hooksPath", "/dev/null");
      git(owner, "config", "commit.gpgsign", "false");
      git(owner, "add", ".");
      git(owner, "commit", "-qm", "Trusted wrapper");
      git(owner, "update-ref", "refs/remotes/origin/main", "HEAD");
      git(owner, "worktree", "add", "-q", "-b", "task", caller, "HEAD");
      if (route === "materialized") {
        for (const cwd of [owner, caller]) {
          appendFileSync(join(cwd, "scripts/pr-lib/worktree.sh"), `\n# checkout drift in ${cwd}\n`);
          git(cwd, "add", "scripts/pr-lib/worktree.sh");
          git(cwd, "commit", "-qm", "Checkout drift");
        }
      }
      const refs = git(owner, "show-ref");
      const run = () =>
        spawnSync(
          join(route === "canonical" ? owner : caller, "scripts/pr"),
          ["workspace", "123"],
          {
            cwd: caller,
            env,
            encoding: "utf8",
            timeout: 15_000,
          },
        );
      for (const redirected of [false, true]) {
        if (redirected) {
          mkdirSync(artifacts);
          symlinkSync(artifacts, join(owner, ".worktrees"), "dir");
        }
        const result = run();
        expect(result.status, result.stdout + result.stderr).toBe(0);
        if (route === "materialized") {
          expect(result.stderr).toContain("running wrapper code materialized from");
        }
        const worktree = join(redirected ? artifacts : join(owner, ".worktrees"), "pr-123");
        expect(JSON.parse(result.stdout)).toEqual({
          canonicalRoot: owner,
          commonGitDir: join(owner, ".git"),
          worktree,
          artifactDirectory: join(worktree, ".local"),
          reviewJson: join(worktree, ".local/review.json"),
        });
        if (route === "canonical" && !redirected) {
          const args = [join(owner, "scripts/pr"), "workspace", "123"];
          const timedEnv = { ...env, OPENCLAW_PR_PHASE_TIMINGS: "1", LC_ALL: "C" };
          const timingBin = join(root, "timing-bin");
          mkdirSync(timingBin);
          writeFileSync(
            join(timingBin, "mktemp"),
            `#!/bin/sh
case "$1" in
  */openclaw-pr-timing.*) printf '%s/missing-timing-file\\n' "$TMPDIR" ;;
  *) PATH="$WORKSPACE_ORIGINAL_PATH" exec mktemp "$@" ;;
esac
`,
            { mode: 0o700 },
          );
          const missingTimingFileEnv = {
            ...timedEnv,
            PATH: `${timingBin}:${env.PATH ?? ""}`,
            WORKSPACE_ORIGINAL_PATH: env.PATH,
          };
          for (const [mode, timedCommandEnv, recordsTiming] of [
            ["noclobber", timedEnv, true],
            ["failed timing open", missingTimingFileEnv, false],
          ] as const) {
            const timed = spawnSync("/bin/bash", ["-C", ...args], {
              cwd: caller,
              env: timedCommandEnv,
              encoding: "utf8",
              timeout: 15_000,
            });
            expect(timed.status, `${mode}: ${timed.stderr}`).toBe(result.status);
            expect(timed.stdout, mode).toBe(result.stdout);
            expect(timed.stderr.includes("openclaw-pr-timing phase="), mode).toBe(recordsTiming);
          }
          for (const closed of ["descriptor", "reader"]) {
            const setup = closed === "descriptor" ? 'exec 2>&-; exec "$@"' : 'exec "$@"';
            const child = spawn(
              "/bin/bash",
              ["-c", `IFS= read -r ready && { ${setup}; }`, "--", ...args],
              {
                cwd: caller,
                env: timedEnv,
                signal,
                stdio: "pipe",
              },
            );
            const ended = once(child, "close");
            let stdout = "";
            child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
              stdout += chunk;
            });
            if (closed === "reader") {
              child.stderr.destroy();
            }
            child.stdin.end("\n");

            const [status, exitSignal] = await ended;
            expect(status, `closed stderr ${closed}: ${String(exitSignal)}`).toBe(result.status);
            expect(stdout).toBe(result.stdout);
          }
        }
        expect(git(owner, "show-ref")).toBe(refs);
        expect(existsSync(worktree)).toBe(false);
        expect(existsSync(join(owner, ".local"))).toBe(false);
        expect(existsSync(join(owner, "node_modules"))).toBe(false);
      }
    },
  );
});
