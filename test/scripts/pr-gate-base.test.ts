import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createMainRefreshFixture } from "./pr-main-refresh.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const describePosix = process.platform === "win32" ? describe.skip : describe;

describePosix("native prepare-gates comparison base", () => {
  it("compares process lifecycle declarations against the captured fork and rejects new candidate changes", () => {
    const f = createMainRefreshFixture(tempDirs.make("openclaw-pr-gate-base-"));
    const quote = (value: string) => `'${value.replace(/'/gu, `'\\''`)}'`;
    const loader = quote(join(process.cwd(), "scripts/tsx.mjs"));
    const node = quote(process.execPath);
    const pnpm = join(f.root, "bin/pnpm");
    writeFileSync(
      pnpm,
      [
        "#!/bin/sh",
        'command="$1"',
        "shift",
        'case "$command" in',
        `  check) exec ${node} --import ${loader} ${quote(join(process.cwd(), "scripts/check.mts"))} "$@" ;;`,
        '  check:runtime-process-lifecycle) git diff --exit-code "$2" HEAD -- src/inherited.ts ;;',
        "  *) exit 0 ;;",
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(pnpm, 0o755);
    Object.assign(f.env, {
      OPENCLAW_TESTBOX: "",
      OPENCLAW_PR_GATES_REMOTE: "local",
      GITHUB_ACTIONS: "",
    });
    const prepared = f.run("prepare-init");
    expect(prepared.status, prepared.stdout + prepared.stderr).toBe(0);

    const setFixture = (checkout: string, value: number) => {
      writeFileSync(join(checkout, "src/inherited.ts"), `export const value = ${value};\n`);
    };
    setFixture(f.canonical, 0);
    f.git(f.canonical, "add", "src/inherited.ts");
    f.git(f.canonical, "commit", "-qm", "test: original fixture");
    const staleMain = f.git(f.canonical, "rev-parse", "HEAD");
    setFixture(f.canonical, 2);
    f.git(f.canonical, "add", "src/inherited.ts");
    f.git(f.canonical, "commit", "-qm", "test: inherited main change");
    const integratedMain = f.git(f.canonical, "rev-parse", "HEAD");
    f.git(f.worktree, "merge", "--no-ff", integratedMain, "-m", "test: incorporate main");
    const candidate = f.git(f.worktree, "rev-parse", "HEAD");

    setFixture(f.canonical, 1);
    f.git(f.canonical, "commit", "-qam", "test: later main cleanup");
    const capturedMain = f.git(f.canonical, "rev-parse", "HEAD");
    f.git(f.canonical, "push", "origin", `${capturedMain}:refs/heads/main`);
    f.git(f.canonical, "checkout", "--detach", f.main);
    f.git(f.canonical, "update-ref", "refs/remotes/origin/main", staleMain);

    const accepted = f.run("prepare-gates");
    expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);
    const stampPath = join(f.local, "gates.env");
    const stamp = readFileSync(stampPath, "utf8");
    expect(stamp).toContain("GATES_MODE=full\n");
    expect(stamp).toContain(`FULL_GATES_HEAD_SHA=${candidate}\n`);
    expect(f.git(f.worktree, "rev-parse", "FETCH_HEAD")).toBe(capturedMain);
    expect(f.git(f.canonical, "rev-parse", "refs/remotes/origin/main")).toBe(staleMain);

    setFixture(f.worktree, 3);
    f.git(f.worktree, "commit", "-qam", "test: candidate changes inherited file");
    const rejected = f.run("prepare-gates");
    expect(rejected.status, rejected.stdout + rejected.stderr).not.toBe(0);
    expect(readFileSync(stampPath, "utf8")).toBe(stamp);
    expect(f.git(f.worktree, "rev-parse", "FETCH_HEAD")).toBe(capturedMain);
    expect(f.git(f.canonical, "rev-parse", "refs/remotes/origin/main")).toBe(staleMain);
  });
});
