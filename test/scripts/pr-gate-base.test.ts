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
    // Retain the native gate, aggregate scheduler, and real environment-name budget.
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

    const budget = "config/env-var-count-budget.txt";
    // The fixture includes the trusted wrapper’s real import closure.
    const inheritedNames = collectEnvVarNames(f.canonical).length;
    const setCount = (checkout: string, count: number) => {
      mkdirSync(join(checkout, "config"), { recursive: true });
      writeFileSync(join(checkout, budget), inheritedNames + count + "\n");
      writeFileSync(
        join(checkout, "src/inherited.ts"),
        Array.from({ length: count }, (_, index) => `process.env.OPENCLAW_VAR_${index};\n`).join(
          "",
        ),
      );
    };
    setCount(f.canonical, 0);
    f.git(f.canonical, "add", budget, "src/inherited.ts");
    f.git(f.canonical, "commit", "-qm", "test: original budget");
    const staleMain = f.git(f.canonical, "rev-parse", "HEAD");
    setCount(f.canonical, 2);
    f.git(f.canonical, "add", budget, "src/inherited.ts");
    f.git(f.canonical, "commit", "-qm", "test: inherited main debt");
    const integratedMain = f.git(f.canonical, "rev-parse", "HEAD");
    f.git(f.worktree, "merge", "--no-ff", integratedMain, "-m", "test: incorporate main");
    const candidate = f.git(f.worktree, "rev-parse", "HEAD");

    // Main later shrinks the debt; the candidate still owns its fork's allowance.
    setCount(f.canonical, 1);
    f.git(f.canonical, "commit", "-qam", "test: later main cleanup");
    const capturedMain = f.git(f.canonical, "rev-parse", "HEAD");
    f.git(f.canonical, "push", "origin", `${capturedMain}:refs/heads/main`);
    f.git(f.canonical, "checkout", "--detach", f.main);
    f.git(f.canonical, "update-ref", "refs/remotes/origin/main", staleMain);

    const accepted = f.run("prepare-gates");
    expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);
    expect(readFileSync(join(f.local, "gates-check.log"), "utf8")).toContain(
      `OPENCLAW_* count ${inheritedNames + 2}/${inheritedNames + 2}`,
    );
    const stampPath = join(f.local, "gates.env");
    const stamp = readFileSync(stampPath, "utf8");
    expect(stamp).toContain("GATES_MODE=full\n");
    expect(stamp).toContain(`FULL_GATES_HEAD_SHA=${candidate}\n`);
    expect(f.git(f.worktree, "rev-parse", "FETCH_HEAD")).toBe(capturedMain);
    expect(f.git(f.canonical, "rev-parse", "refs/remotes/origin/main")).toBe(staleMain);

    setCount(f.worktree, 3);
    f.git(f.worktree, "commit", "-qam", "test: candidate grows inherited debt");
    const rejected = f.run("prepare-gates");
    expect(rejected.status, rejected.stdout + rejected.stderr).not.toBe(0);
    expect(readFileSync(join(f.local, "gates-check.log"), "utf8")).toContain(
      `OPENCLAW_* budget grew from ${inheritedNames + 2} to ${inheritedNames + 3}`,
    );
    expect(readFileSync(stampPath, "utf8")).toBe(stamp);
    expect(f.git(f.worktree, "rev-parse", "FETCH_HEAD")).toBe(capturedMain);
    expect(f.git(f.canonical, "rev-parse", "refs/remotes/origin/main")).toBe(staleMain);
  });
});
