import { chmodSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { listTemplatesAsync } from "../../src/agents/worktrees/template-registry-async.js";
import {
  coldFixture,
  describePosix,
  expectSeed,
} from "./pr-worktree-provision-cold.test-support.js";

function nextPr(f: ReturnType<typeof coldFixture>, pr: number) {
  f.configure({
    metadata: {
      ...f.metadata,
      number: pr,
      url: `https://github.com/fixture/repo/pull/${pr}`,
    },
  });
  const result = f.run(["review-init", String(pr)]);
  expect(result.status, result.stderr).toBe(0);
  return { worktree: join(f.canonical, ".worktrees", `pr-${pr}`), stderr: result.stderr };
}

describePosix("native PR source provisioning", () => {
  it("preserves a caller fsmonitor hook without enabling it in managed Git", () => {
    const f = coldFixture(false);
    const monitor = join(f.root, "fsmonitor's hook");
    const monitorCommand = `'${monitor.replace(/'/gu, `'\\''`)}'`;
    const receipt = join(f.root, "fsmonitor.txt");
    writeFileSync(monitor, `#!/bin/sh\nprintf '%s\\n' "$PWD" >> "${receipt}"\nexit 1\n`);
    chmodSync(monitor, 0o755);
    f.git(f.canonical, "config", "core.fsmonitor", monitorCommand);
    const result = f.run("review-init");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("PR source checkout: Git checkout.");
    expect(readFileSync(receipt, "utf8").trim().split("\n")).toContain(f.worktree);
    expectSeed(f);
    expect(f.git(f.worktree, "config", "--get", "core.fsmonitor")).toBe(monitorCommand);
    expect(existsSync(join(f.canonical, ".worktrees", ".templates"))).toBe(false);
  });

  it("preserves the caller branch and initialized checkout after a nonzero hook exit", () => {
    const f = coldFixture(false);
    f.git(f.canonical, "config", "--unset", "core.hooksPath");
    const hook = join(f.canonical, ".git", "hooks", "post-checkout");
    writeFileSync(
      hook,
      "#!/bin/sh\nprintf 'retained hook evidence\\n' > hook-evidence.txt\nexit 31\n",
    );
    chmodSync(hook, 0o755);
    const result = f.run("review-init");
    expect(result.status).not.toBe(0);
    expectSeed(f);
    expect(readFileSync(join(f.worktree, "hook-evidence.txt"), "utf8")).toBe(
      "retained hook evidence\n",
    );
    expect(f.git(f.canonical, "for-each-ref", "refs/openclaw/pr-operation-locks")).toBe("");
  });

  it("does not repair a caller seed moved by a checkout hook", () => {
    const f = coldFixture(false);
    f.git(f.canonical, "config", "--unset", "core.hooksPath");
    const hook = join(f.canonical, ".git", "hooks", "post-checkout");
    writeFileSync(hook, `#!/bin/sh\ngit update-ref refs/heads/temp/pr-42 ${f.head} ${f.main}\n`);
    chmodSync(hook, 0o755);
    const result = f.run("review-init");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/identity changed|seed branch moved/);
    expect(f.git(f.canonical, "rev-parse", "refs/heads/temp/pr-42")).toBe(f.head);
    expect(f.git(f.worktree, "symbolic-ref", "HEAD")).toBe("refs/heads/temp/pr-42");
    expect(f.git(f.worktree, "write-tree")).toBe(
      f.git(f.canonical, "rev-parse", `${f.main}^{tree}`),
    );
  });

  it.each(["replaced", "deleted"] as const)(
    "retains native checkout evidence when a hook leaves the PR lock %s",
    (change) => {
      const f = coldFixture(false);
      f.git(f.canonical, "config", "--unset", "core.hooksPath");
      const lockRef = "refs/openclaw/pr-operation-locks/42";
      const receipt = join(f.root, "hook-lock-change.txt");
      const hook = join(f.canonical, ".git", "hooks", "post-checkout");
      const changeLock =
        change === "replaced"
          ? `replacement=$(printf 'successor-owned lock evidence\\n' | git hash-object -w --stdin) || exit 32
git update-ref --no-deref "${lockRef}" "$replacement" "$previous" || exit 33
printf '%s\\n' "$replacement" > "${receipt}"`
          : `git update-ref --no-deref -d "${lockRef}" "$previous" || exit 34
printf 'deleted\\n' > "${receipt}"`;
      writeFileSync(
        hook,
        `#!/bin/sh
previous=$(git rev-parse --verify "${lockRef}") || exit 31
printf 'hook-owned state after lock loss\\n' > src/subject.ts
${changeLock}
`,
      );
      chmodSync(hook, 0o755);

      const result = f.run("review-init");
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("PR operation lock check failed (status=1, signal=null)");
      expectSeed(f);
      expect(readFileSync(join(f.worktree, "src", "subject.ts"), "utf8")).toBe(
        "hook-owned state after lock loss\n",
      );
      expect(f.git(f.worktree, "write-tree")).toBe(
        f.git(f.canonical, "rev-parse", `${f.main}^{tree}`),
      );
      expect(f.git(f.canonical, "worktree", "list", "--porcelain")).toContain(f.worktree);
      expect(f.git(f.canonical, "status", "--porcelain")).toBe("");
      expect(existsSync(join(f.canonical, ".worktrees", ".templates"))).toBe(false);
      const observed = readFileSync(receipt, "utf8").trim();
      if (change === "replaced") {
        expect(observed).toMatch(/^[0-9a-f]{40}$/);
        expect(f.git(f.canonical, "rev-parse", "--verify", lockRef)).toBe(observed);
        expect(f.git(f.canonical, "cat-file", "blob", observed)).toBe(
          "successor-owned lock evidence",
        );
      } else {
        expect(observed).toBe("deleted");
        expect(f.git(f.canonical, "for-each-ref", "--format=%(refname)", lockRef)).toBe("");
      }
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "removes a failed template clone after losing its PR registration, then retries",
    () => {
      const f = coldFixture(false);
      const fault = join(f.root, "lose-registration.mjs");
      const receipt = join(f.root, "lost-registration");
      writeFileSync(
        fault,
        `import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
const marker = ${JSON.stringify(join(f.worktree, ".git"))};
const admin = ${JSON.stringify(join(f.canonical, ".git/worktrees/pr-42"))};
if (process.argv.includes('.git/worktrees/pr-42') && existsSync(marker) &&
    !readFileSync(marker, 'utf8').includes('/pr-42')) {
  writeFileSync(${JSON.stringify(receipt)}, readFileSync(marker));
  rmSync(admin, { recursive: true, force: true });
}
`,
      );
      const gitShim = join(f.root, "bin/git");
      writeFileSync(
        gitShim,
        readFileSync(gitShim, "utf8").replace(
          "#!/bin/sh\n",
          `#!/bin/sh\ncase "$*" in *'.git/worktrees/pr-42 rev-parse HEAD --symbolic-full-name HEAD'*) node '${fault}' "$@" || exit $? ;; esac\n`,
        ),
      );
      const failed = f.run("review-init");
      expect(failed.status).not.toBe(0);
      expect(readFileSync(receipt, "utf8")).toMatch(/worktrees\/[0-9a-f-]{36}\n$/);
      expect(failed.stderr).toContain("not a git repository");
      expect(existsSync(f.worktree)).toBe(false);
      expect(f.git(f.canonical, "rev-parse", "refs/heads/temp/pr-42")).toBe(f.main);
      writeFileSync(fault, "");
      const retried = f.run("review-init");
      expect(retried.status, retried.stderr).toBe(0);
      expectSeed(f);
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "materializes full cold/warm PR siblings, then preserves native sparse transitions",
    async () => {
      const f = coldFixture(false);
      const first = f.run("review-init");
      expect(first.status, first.stderr).toBe(0);
      const templates = join(f.canonical, ".worktrees", ".templates");
      expect(existsSync(templates), first.stderr).toBe(true);
      const templateNames = readdirSync(templates).toSorted();
      expect(templateNames.length).toBeGreaterThan(0);
      expect(first.stderr).toContain("PR source checkout: filesystem template clone.");
      const template = (
        await listTemplatesAsync({
          ...f.env,
          OPENCLAW_STATE_DIR: join(f.canonical, ".local", "pr-state"),
        })
      ).find((entry) => entry.sourceCommit === f.main);
      expect(template?.backend).toBe("apfs");
      expect(template?.status).toBe("ready");
      const warmResult = nextPr(f, 43);
      expect(warmResult.stderr).toContain("PR source checkout: filesystem template clone.");
      const warm = warmResult.worktree;
      expect(readdirSync(templates).toSorted()).toEqual(templateNames);
      expectSeed(f, 43);
      const firstIndex = f.git(
        f.worktree,
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "index",
      );
      const warmIndex = f.git(warm, "rev-parse", "--path-format=absolute", "--git-path", "index");
      expect(warmIndex).not.toBe(firstIndex);
      writeFileSync(join(f.worktree, "src", "subject.ts"), "first sibling edit\n");
      expect(readFileSync(join(warm, "src", "subject.ts"), "utf8")).toBe(
        "export const subject = 'base';\n",
      );
      writeFileSync(join(warm, "src", "subject.ts"), "warm sibling edit\n");

      const sparse = nextPr(f, 44).worktree;
      f.git(sparse, "sparse-checkout", "set", "--cone", "src");
      const origins = f.git(sparse, "config", "--show-origin", "--show-scope", "--list");
      expect(origins).toContain("extensions.worktreeconfig=true");
      expect(f.git(sparse, "config", "--bool", "core.sparseCheckout")).toBe("true");
      const whileSparseResult = nextPr(f, 45);
      expect(whileSparseResult.stderr).toContain("PR source checkout: filesystem template clone.");
      const whileSparse = whileSparseResult.worktree;
      expect(existsSync(join(whileSparse, "scripts", "pr"))).toBe(true);
      expect(f.git(sparse, "config", "--bool", "core.sparseCheckout")).toBe("true");
      f.git(sparse, "sparse-checkout", "disable");
      f.git(f.canonical, "config", "--worktree", "core.hooksPath", "/dev/null");
      const afterDisableResult = nextPr(f, 46);
      expect(afterDisableResult.stderr).toContain("PR source checkout: Git checkout.");
      const afterDisable = afterDisableResult.worktree;
      expect(existsSync(join(afterDisable, "scripts", "pr"))).toBe(true);
      const laterSparseResult = nextPr(f, 47);
      expect(laterSparseResult.stderr).toContain("PR source checkout: Git checkout.");
      f.git(laterSparseResult.worktree, "sparse-checkout", "set", "--cone", "src");
      expect(f.git(laterSparseResult.worktree, "config", "--bool", "core.sparseCheckout")).toBe(
        "true",
      );
      expect(f.git(sparse, "config", "--bool", "core.sparseCheckout")).toBe("false");
      expect(
        f.git(
          laterSparseResult.worktree,
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          "index",
        ),
      ).not.toBe(f.git(sparse, "rev-parse", "--path-format=absolute", "--git-path", "index"));
      expect(f.git(f.canonical, "config", "--bool", "extensions.worktreeConfig")).toBe("true");
      expect(readFileSync(join(f.worktree, "src", "subject.ts"), "utf8")).toBe(
        "first sibling edit\n",
      );
      expect(readFileSync(join(warm, "src", "subject.ts"), "utf8")).toBe("warm sibling edit\n");
      expect(readFileSync(join(template!.path, "src", "subject.ts"), "utf8")).toBe(
        "export const subject = 'base';\n",
      );
      for (const pr of [43, 44, 45, 46, 47]) {
        expectSeed(f, pr);
      }
    },
  );
});
