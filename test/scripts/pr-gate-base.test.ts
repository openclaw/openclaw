import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectEnvVarNames } from "../../scripts/check-env-var-count.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createMainRefreshFixture } from "./pr-main-refresh.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const describePosix = process.platform === "win32" ? describe.skip : describe;

describePosix("native prepare-gates comparison base", () => {
  it("accepts inherited growth at the captured fork but rejects new candidate growth", () => {
    const f = createMainRefreshFixture(tempDirs.make("openclaw-pr-gate-base-"));
    const quote = (value: string) => `'${value.replace(/'/gu, `'\\''`)}'`;
    const loader = quote(join(process.cwd(), "scripts/tsx.mjs"));
    const node = quote(process.execPath);
    const pnpm = join(f.root, "bin/pnpm");
    // Retain the native gate, aggregate scheduler, and the real environment budget.
    // Other command bodies are outside this comparison contract.
    writeFileSync(
      pnpm,
      [
        "#!/bin/sh",
        'command="$1"',
        "shift",
        'case "$command" in',
        `  check) exec ${node} --import ${loader} ${quote(join(process.cwd(), "scripts/check.mts"))} "$@" ;;`,
        `  check:env-var-count) exec ${node} --import ${loader} ${quote(join(process.cwd(), "scripts/check-env-var-count.mts"))} "$@" ;;`,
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

    const source = (count: number) =>
      Array.from({ length: count }, (_, index) => `process.env.OPENCLAW_FIXTURE_${index};`).join(
        "\n",
      ) + "\n";
    const inheritedCount = collectEnvVarNames(f.canonical).length;
    mkdirSync(join(f.canonical, "config"), { recursive: true });
    writeFileSync(join(f.canonical, "config/env-var-count-budget.txt"), `${inheritedCount + 2}\n`);
    writeFileSync(join(f.canonical, "src/inherited.ts"), source(2));
    f.git(f.canonical, "add", "config/env-var-count-budget.txt", "src/inherited.ts");
    f.git(f.canonical, "commit", "-qm", "test: inherited main budget");
    const integratedMain = f.git(f.canonical, "rev-parse", "HEAD");
    f.git(f.worktree, "merge", "--no-ff", integratedMain, "-m", "test: incorporate main");
    const candidate = f.git(f.worktree, "rev-parse", "HEAD");

    // Main later shrinks the debt; the candidate still owns its fork's allowance.
    writeFileSync(join(f.canonical, "src/inherited.ts"), source(1));
    writeFileSync(join(f.canonical, "config/env-var-count-budget.txt"), `${inheritedCount + 1}\n`);
    f.git(f.canonical, "commit", "-qam", "test: later main cleanup");
    const capturedMain = f.git(f.canonical, "rev-parse", "HEAD");
    f.git(f.canonical, "push", "origin", `${capturedMain}:refs/heads/main`);
    f.git(f.canonical, "checkout", "--detach", f.main);
    f.git(f.canonical, "update-ref", "refs/remotes/origin/main", f.main);

    const accepted = f.run("prepare-gates");
    expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);
    expect(readFileSync(join(f.local, "gates-check.log"), "utf8")).toContain(
      `OPENCLAW_* count ${inheritedCount + 2}/${inheritedCount + 2}`,
    );
    const stampPath = join(f.local, "gates.env");
    const stamp = readFileSync(stampPath, "utf8");
    expect(stamp).toContain("GATES_MODE=full\n");
    expect(stamp).toContain(`FULL_GATES_HEAD_SHA=${candidate}\n`);
    expect(f.git(f.worktree, "rev-parse", "FETCH_HEAD")).toBe(capturedMain);
    expect(f.git(f.canonical, "rev-parse", "refs/remotes/origin/main")).toBe(f.main);

    writeFileSync(join(f.worktree, "src/inherited.ts"), source(3));
    writeFileSync(join(f.worktree, "config/env-var-count-budget.txt"), `${inheritedCount + 3}\n`);
    f.git(f.worktree, "commit", "-qam", "test: candidate grows inherited debt");
    const rejected = f.run("prepare-gates");
    expect(rejected.status, rejected.stdout + rejected.stderr).not.toBe(0);
    expect(readFileSync(join(f.local, "gates-check.log"), "utf8")).toContain(
      `OPENCLAW_* budget grew from ${inheritedCount + 2} to ${inheritedCount + 3}`,
    );
    expect(readFileSync(stampPath, "utf8")).toBe(stamp);
    expect(f.git(f.worktree, "rev-parse", "FETCH_HEAD")).toBe(capturedMain);
    expect(f.git(f.canonical, "rev-parse", "refs/remotes/origin/main")).toBe(f.main);
  });
});
