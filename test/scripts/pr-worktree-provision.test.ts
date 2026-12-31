import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { detectWorktreeFilesystemBackend } from "../../src/agents/worktrees/filesystem-backend.js";
import { listTemplatesAsync } from "../../src/agents/worktrees/template-registry-async.js";
import { closeStateDatabaseForTest } from "../../src/test-utils/database-cleanup.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createMainRefreshFixture } from "./pr-main-refresh.test-support.js";
import { createSettledPrCacheEntry } from "./pr-wrapper.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeStateDatabaseForTest();
    cleanup();
  }),
);
const describePosix = process.platform === "win32" ? describe.skip : describe;

function coldFixture(perWorktreeConfig = true, partialCloneFilter?: string) {
  const f = createMainRefreshFixture(tempDirs.make("openclaw-pr-provision-"), {
    perWorktreeConfig,
    partialCloneFilter,
    precreateWorktree: false,
  });
  f.env.OPENCLAW_STATE_DIR = join(f.root, "state");
  f.env.OPENCLAW_CONFIG_PATH = join(f.root, "config.json");
  writeFileSync(f.env.OPENCLAW_CONFIG_PATH, "{}\n");
  return {
    ...f,
    run(...args: Parameters<typeof f.run>) {
      const result = f.run(...args);
      f.assertPrivateHandoffVerified();
      return result;
    },
  };
}

function expectSeed(f: ReturnType<typeof coldFixture>, pr = 42) {
  const worktree = join(f.canonical, ".worktrees", `pr-${pr}`);
  expect(f.git(worktree, "symbolic-ref", "HEAD")).toBe(`refs/heads/temp/pr-${pr}`);
  expect(f.git(worktree, "rev-parse", "HEAD")).toBe(f.main);
  expect(f.git(f.canonical, "rev-parse", `refs/heads/temp/pr-${pr}`)).toBe(f.main);
  return worktree;
}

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
  it("starts a materialized review after the dependency cache device is renumbered", () => {
    const f = createMainRefreshFixture(tempDirs.make("pr-device-"), { precreateWorktree: false });
    writeFileSync(join(f.canonical, "package.json"), readFileSync("package.json"));
    f.git(f.canonical, "commit", "-qam", "test: pin the installed wrapper dependencies");
    f.git(f.canonical, "push", "origin", "HEAD:main");
    const main = f.git(f.canonical, "rev-parse", "HEAD");
    f.git(f.canonical, "checkout", "--detach", f.main);
    const cache = join(f.env.HOME!, ".cache/openclaw/pr-dependencies/v3");
    const entry = createSettledPrCacheEntry(cache, "a".repeat(64));
    const path = join(cache, "lifetime.sqlite");
    const db = new DatabaseSync(path);
    db.exec(`UPDATE owner SET cache_dev = cache_dev + 1, db_dev = db_dev + 1;
             UPDATE installations SET dev = dev + 1, settled = 0;
             INSERT INTO holds SELECT key, 'retained', dev, ino, uid, mode FROM installations`);
    db.close();
    const before = readFileSync(path);
    const result = f.run("review-init");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("running wrapper code materialized from");
    f.assertPrivateHandoffVerified();
    expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(main);
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(existsSync(entry)).toBe(true);
    expect(readdirSync(f.root).filter((name) => name.startsWith("openclaw-pr-anchor-v3."))).toEqual(
      [],
    );
  });

  it("hydrates a cold native PR checkout with 20,000 unrelated config entries", () => {
    const f = coldFixture(true, "blob:none");
    f.git(f.origin, "update-ref", "refs/heads/main", f.movedMain);
    const blob = f.git(f.origin, "rev-parse", `${f.movedMain}:src/subject.ts`);
    expect(
      f.git(f.canonical, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)"),
    ).not.toContain(blob);
    appendFileSync(
      join(f.canonical, ".git", "config"),
      Array.from(
        { length: 20_000 },
        (_, index) =>
          `[branch "session-${index}-task-owned-workspace-checkout"]\n\tremote = origin\n`,
      ).join(""),
    );
    const result = f.run("review-init");
    expect(result.status, result.stderr).toBe(0);
    expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.movedMain);
    expect(readFileSync(join(f.worktree, "src", "subject.ts"), "utf8")).toBe(
      "export const subject = 'main moved';\n",
    );
    expect(f.git(f.canonical, "for-each-ref", "refs/openclaw/pr-operation-locks")).toBe("");
  });

  it("keeps disabled-acceleration seed, private checkpoint, and cleanup custody", () => {
    const f = coldFixture(false);
    writeFileSync(f.env.OPENCLAW_CONFIG_PATH!, '{"worktreeAcceleration":false}\n');
    const shared = f.git(f.canonical, "rev-parse", "refs/remotes/origin/main");
    const result = f.run("review-init");
    expect(result.status, result.stderr).toBe(0);
    expectSeed(f);
    expect(f.git(f.worktree, "rev-parse", "FETCH_HEAD")).toBe(f.main);
    expect(f.git(f.canonical, "rev-parse", "refs/remotes/origin/main")).toBe(shared);
    expect(f.git(f.canonical, "for-each-ref", "refs/openclaw/pr-operation-locks")).toBe("");
    expect(existsSync(join(f.canonical, ".worktrees", ".templates"))).toBe(false);
  });

  it("preserves a symlinked parent through native Git with acceleration enabled", () => {
    const f = coldFixture(false);
    writeFileSync(f.env.OPENCLAW_CONFIG_PATH!, JSON.stringify({ worktreeAcceleration: true }));
    const preload = join(f.root, "native-provision-imports.mjs");
    const guardReceipt = join(f.root, "native-provision-imports.txt");
    writeFileSync(
      preload,
      `import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";
if (process.argv[1]?.endsWith("/worktree-provision.mts")) {
  registerHooks({ load(url, context, nextLoad) {
    if (url.endsWith("/src/config/config.ts") || url.endsWith("/src/agents/worktrees/checkout.ts")) {
      throw new Error("Native Git provisioning must not load the acceleration implementation.");
    }
    return nextLoad(url, context);
  } });
  appendFileSync(${JSON.stringify(guardReceipt)}, String(process.pid) + "\\n");
}
`,
    );
    f.env.NODE_OPTIONS = `--import=${pathToFileURL(preload).href} ${f.env.NODE_OPTIONS}`;
    const parent = join(f.canonical, ".worktrees");
    const physicalParent = join(f.root, "pr-worktrees");
    rmdirSync(parent);
    mkdirSync(physicalParent);
    symlinkSync(physicalParent, parent, "dir");
    const result = f.run("review-init");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("PR source checkout: Git checkout.");
    expect(readFileSync(guardReceipt, "utf8")).toMatch(/^[1-9]\d*\n$/);
    expectSeed(f);
    expect(f.git(f.worktree, "rev-parse", "--show-toplevel")).toBe(join(physicalParent, "pr-42"));
    expect(f.git(f.worktree, "rev-parse", "FETCH_HEAD")).toBe(f.main);
    expect(f.git(f.canonical, "for-each-ref", "refs/openclaw/pr-operation-locks")).toBe("");
    expect(existsSync(join(physicalParent, ".templates"))).toBe(false);
  });

  it.runIf(process.platform === "linux")(
    "keeps native Git provisioning on an unsupported source filesystem",
    async (context) => {
      const f = coldFixture(false);
      const backend = await detectWorktreeFilesystemBackend(f.canonical, {
        commitGuard() {},
      });
      if (backend) {
        context.skip();
        return;
      }
      const result = f.run("review-init");
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain("PR source checkout: Git checkout.");
      expectSeed(f);
      expect(f.git(f.worktree, "write-tree")).toBe(
        f.git(f.canonical, "rev-parse", `${f.main}^{tree}`),
      );
      expect(existsSync(join(f.worktree, "scripts", "pr"))).toBe(true);
      expect(existsSync(join(f.canonical, ".worktrees", ".templates"))).toBe(false);
    },
  );

  it.each(["count", "parameters"] as const)(
    "preserves command-scoped safe.directory through cold provisioning (%s transport)",
    (transport) => {
      const f = coldFixture(false);
      f.env.GIT_CONFIG_GLOBAL = join(f.root, "gitconfig");
      f.git(f.canonical, "config", "--global", "--add", "safe.directory", f.origin);
      f.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
      if (transport === "count") {
        f.env.GIT_CONFIG_COUNT = "1";
        f.env.GIT_CONFIG_KEY_0 = "safe.directory";
        f.env.GIT_CONFIG_VALUE_0 = "*";
      } else {
        f.env.GIT_CONFIG_PARAMETERS = "'safe.directory=*'";
      }
      const result = f.run("review-init");
      expect(result.status, result.stderr).toBe(0);
      expectSeed(f);
      if (process.platform === "darwin") {
        expect(result.stderr).toContain("PR source checkout: filesystem template clone.");
      }
      expect(f.git(f.worktree, "rev-parse", "FETCH_HEAD")).toBe(f.main);
      expect(f.git(f.canonical, "for-each-ref", "refs/openclaw/pr-operation-locks")).toBe("");
    },
  );

  it.each([
    "default",
    "absolute",
    "relative",
    "command-scoped",
    "parameter-scoped",
    "branch",
  ] as const)("executes the %s checkout hook once and preserves its tracked edit", (policy) => {
    const f = coldFixture(false);
    const hooks =
      policy === "default" ? join(f.canonical, ".git", "hooks") : join(f.root, "configured-hooks");
    const receipt = join(f.root, "configured-hook.txt");
    if (policy !== "default") {
      mkdirSync(hooks);
    }
    const hook = join(hooks, "post-checkout");
    const edit =
      policy === "default"
        ? "hook-owned edit"
        : policy === "branch"
          ? "branch hook edit"
          : "configured hook edit";
    const record =
      policy === "default"
        ? 'printf \'%s\\t%s\\t%s\\t%s\\n\' "$PWD" "$1" "$2" "$3"'
        : "printf '%s\\n' \"$PWD\"";
    writeFileSync(
      hook,
      `#!/bin/sh
${record} >> "${receipt}"
printf '${edit}\\n' > src/subject.ts
`,
    );
    chmodSync(hook, 0o755);
    if (policy === "default") {
      f.git(f.canonical, "config", "--unset", "core.hooksPath");
    } else if (policy === "branch") {
      const config = join(f.root, "branch.gitconfig");
      writeFileSync(config, `[core]\n\thooksPath = ${JSON.stringify(hooks)}\n`);
      f.git(f.canonical, "config", "includeIf.onbranch:temp/pr-*.path", config);
      expect(f.git(f.canonical, "config", "--get", "core.hooksPath")).toBe("/dev/null");
    } else if (policy === "command-scoped") {
      f.env.GIT_CONFIG_COUNT = "1";
      f.env.GIT_CONFIG_KEY_0 = "core.hooksPath";
      f.env.GIT_CONFIG_VALUE_0 = hooks;
    } else if (policy === "parameter-scoped") {
      f.env.GIT_CONFIG_PARAMETERS = `'core.hooksPath=${hooks}'`;
    } else {
      f.git(
        f.canonical,
        "config",
        "core.hooksPath",
        policy === "relative" ? relative(f.worktree, hooks) : hooks,
      );
    }
    const result = f.run("review-init");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      policy === "relative" || policy === "branch"
        ? "the journaled transition did not complete cleanly"
        : "foreign state blocks a new transition",
    );
    expectSeed(f);
    if (policy === "default") {
      const calls = readFileSync(receipt, "utf8").trim().split("\n");
      expect(calls).toHaveLength(1);
      expect(calls[0]!.split("\t")).toEqual([f.worktree, "0".repeat(40), f.main, "1"]);
    } else {
      expect(readFileSync(receipt, "utf8")).toBe(`${f.worktree}\n`);
    }
    expect(readFileSync(join(f.worktree, "src", "subject.ts"), "utf8")).toBe(`${edit}\n`);
    expect(existsSync(join(f.canonical, ".worktrees", ".templates"))).toBe(false);
    expect(f.git(f.canonical, "status", "--porcelain")).toBe("");
    expect(f.git(f.canonical, "for-each-ref", "refs/openclaw/pr-operation-locks")).toBe("");
  });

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

  it("keeps managed provisioning when core.hooksPath only has non-checkout hooks, and falls back for post-checkout in seed", () => {
    const f = coldFixture(false);
    const managedReceipt = join(f.root, "managed-checkout-loaded.txt");
    const preload = join(f.root, "observe-managed-load.mjs");
    writeFileSync(
      preload,
      `import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";
if (process.argv[1]?.endsWith("/worktree-provision.mts")) {
  registerHooks({ load(url, context, nextLoad) {
    if (url.endsWith("/src/agents/worktrees/checkout.ts")) {
      appendFileSync(${JSON.stringify(managedReceipt)}, "loaded\\n");
    }
    return nextLoad(url, context);
  } });
}
`,
    );
    f.env.NODE_OPTIONS = `--import=${pathToFileURL(preload).href} ${f.env.NODE_OPTIONS}`;
    mkdirSync(join(f.canonical, "git-hooks"), { recursive: true });
    writeFileSync(join(f.canonical, "git-hooks", "pre-commit"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(f.canonical, "git-hooks", "pre-commit"), 0o755);
    f.git(f.canonical, "add", "git-hooks/pre-commit");
    f.git(f.canonical, "commit", "-qm", "test: add pre-commit hook");
    f.git(f.canonical, "push", "-f", "origin", "HEAD:main");
    const withPreCommit = f.git(f.canonical, "rev-parse", "HEAD");
    f.git(f.canonical, "config", "core.hooksPath", "git-hooks");
    const first = f.run("review-init");
    expect(first.status, first.stderr).toBe(0);
    expect(readFileSync(managedReceipt, "utf8")).toContain("loaded");
    if (process.platform === "darwin") {
      expect(first.stderr).toContain("PR source checkout: filesystem template clone.");
    }
    expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(withPreCommit);

    const hookReceipt = join(f.root, "seed-post-checkout.txt");
    writeFileSync(
      join(f.canonical, "git-hooks", "post-checkout"),
      `#!/bin/sh\nprintf '%s\\n' "$PWD" >> "${hookReceipt}"\n`,
    );
    chmodSync(join(f.canonical, "git-hooks", "post-checkout"), 0o755);
    f.git(f.canonical, "add", "git-hooks/post-checkout");
    f.git(f.canonical, "commit", "-qm", "test: add post-checkout hook");
    f.git(f.canonical, "push", "-f", "origin", "HEAD:main");
    f.git(f.canonical, "checkout", "--detach", withPreCommit);
    const runObservedPr = (pr: number) => {
      f.configure({
        metadata: {
          ...f.metadata,
          number: pr,
          url: `https://github.com/fixture/repo/pull/${pr}`,
        },
      });
      f.env.NODE_OPTIONS = `--import=${pathToFileURL(preload).href} ${f.env.NODE_OPTIONS}`;
      const result = f.run(["review-init", String(pr)]);
      expect(result.status, result.stderr).toBe(0);
      return { worktree: join(f.canonical, ".worktrees", `pr-${pr}`), stderr: result.stderr };
    };
    writeFileSync(managedReceipt, "");
    const second = runObservedPr(43);
    expect(second.stderr).toContain("PR source checkout: Git checkout.");
    expect(readFileSync(managedReceipt, "utf8")).toBe("");
    expect(readFileSync(hookReceipt, "utf8")).toBe(`${second.worktree}\n`);
  });

  it("falls back to native Git for config-defined hooks and malformed acceleration config", () => {
    const f = coldFixture(false);
    const managedReceipt = join(f.root, "managed-checkout-loaded.txt");
    const preload = join(f.root, "observe-managed-load.mjs");
    writeFileSync(
      preload,
      `import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";
if (process.argv[1]?.endsWith("/worktree-provision.mts")) {
  registerHooks({ load(url, context, nextLoad) {
    if (url.endsWith("/src/agents/worktrees/checkout.ts")) {
      appendFileSync(${JSON.stringify(managedReceipt)}, "loaded\\n");
    }
    return nextLoad(url, context);
  } });
}
`,
    );
    const hookReceipt = join(f.root, "config-hook.txt");
    f.git(f.canonical, "config", "hook.setup.event", "post-checkout");
    f.git(f.canonical, "config", "hook.setup.command", `printf 'cfg\\n' >> "${hookReceipt}"`);
    f.env.NODE_OPTIONS = `--import=${pathToFileURL(preload).href} ${f.env.NODE_OPTIONS}`;
    const first = f.run("review-init");
    expect(first.status, first.stderr).toBe(0);
    expect(first.stderr).toContain("PR source checkout: Git checkout.");
    expect(existsSync(managedReceipt)).toBe(false);
    const gitVersion = /git version (\d+)\.(\d+)/u.exec(f.git(f.canonical, "--version"));
    const supportsConfigHooks =
      gitVersion !== null &&
      (Number(gitVersion[1]) > 2 || (Number(gitVersion[1]) === 2 && Number(gitVersion[2]) >= 54));
    if (supportsConfigHooks) {
      expect(readFileSync(hookReceipt, "utf8")).toContain("cfg\n");
    }

    f.git(f.canonical, "config", "--remove-section", "hook.setup");
    writeFileSync(f.env.OPENCLAW_CONFIG_PATH!, "{ invalid json\n");
    const second = nextPr(f, 43);
    expect(second.stderr).toContain("PR source checkout: Git checkout.");
  });
});
