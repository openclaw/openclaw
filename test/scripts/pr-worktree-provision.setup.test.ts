import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { detectWorktreeFilesystemBackend } from "../../src/agents/worktrees/filesystem-backend.js";
import { createMainRefreshFixture } from "./pr-main-refresh.test-support.js";
import {
  coldFixture,
  describePosix,
  expectSeed,
  tempDirs,
} from "./pr-worktree-provision-cold.test-support.js";
import { createSettledPrCacheEntry } from "./pr-wrapper.test-support.js";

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
});
