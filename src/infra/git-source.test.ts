import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { runCommandWithTimeout } from "../process/exec.js";
import { withTestDir } from "../test-helpers/temp-dir.js";
import { acquireGitSource } from "./git-source.js";

type SourceOptions = Omit<Parameters<typeof acquireGitSource>[0], "repoDir" | "url" | "label">;
const gitConfig = [
  "user.name=Test",
  "user.email=test@openclaw.invalid",
  "commit.gpgsign=false",
].flatMap((value) => ["-c", value]);
async function git(cwd: string, ...args: string[]): Promise<string> {
  const argv = ["git", ...gitConfig, ...args];
  const result = await runCommandWithTimeout(argv, { cwd, timeoutMs: 30_000 });
  if (result.code !== 0) {
    throw new Error(result.stderr || result.stdout);
  }
  return result.stdout.trim();
}

it("preserves each caller's ref selection against a local repository", async () => {
  await withTestDir({ prefix: "openclaw-git-source-" }, async (root) => {
    const sourceDir = path.join(root, "source");
    await fs.mkdir(sourceDir);
    await git(sourceDir, "init", "--initial-branch=main");
    const commit = async (contents: string) => {
      await fs.writeFile(path.join(sourceDir, "payload.txt"), contents);
      await git(sourceDir, "add", "payload.txt");
      await git(sourceDir, "commit", "-m", contents);
      return await git(sourceDir, "rev-parse", "HEAD");
    };
    const mainCommit = await commit("main");
    await git(sourceDir, "switch", "-c", "feature/skill");
    const featureCommit = await commit("feature");
    await git(sourceDir, "tag", "v1");
    await git(sourceDir, "switch", "main");

    const source = { url: pathToFileURL(sourceDir).href, label: "fixture" };
    const acquire = (repoDir: string, options: SourceOptions) =>
      acquireGitSource({ ...source, repoDir, ...options });
    const cases = [
      [undefined, "detached"],
      ["feature/skill", "resolve-remote"],
      ["origin/feature/skill", "resolve-remote"],
      ["feature/skill", "shallow-branch"],
      ["v1", "shallow-branch"],
      [featureCommit, "detached"],
    ] as const;
    for (const [index, [ref, refMode]] of cases.entries()) {
      const repoDir = path.join(root, `checkout-${index}`);
      const result = await acquire(repoDir, { ref, refMode });
      expect(result).toEqual({ ok: true, commit: ref ? featureCommit : mainCommit });
      expect(await fs.readFile(path.join(repoDir, "payload.txt"), "utf8")).toBe(
        ref ? "feature" : "main",
      );
    }

    await expect(
      acquire(path.join(root, "unrecorded"), {
        ref: featureCommit.toUpperCase(),
        refMode: "detached",
        recordCommit: false,
      }),
    ).resolves.toEqual({ ok: true });

    const repoDir = path.join(root, "missing-ref");
    const failed = await acquire(repoDir, {
      ref: "missing",
      refMode: "resolve-remote",
      cleanupOnFailure: () => fs.rm(repoDir, { recursive: true, force: true }),
    });
    expect(failed).toEqual({ ok: false, error: "failed to resolve ref missing in fixture" });
    await expect(fs.access(repoDir)).rejects.toMatchObject({ code: "ENOENT" });

    const unsafeRef = "https://fixture-user:fixture-password@example.invalid/missing\u001b[31m";
    const checkoutFailure = await acquire(path.join(root, "unsafe-ref"), {
      ref: unsafeRef,
      refMode: "detached",
    });
    expect(checkoutFailure.ok).toBe(false);
    if (!checkoutFailure.ok) {
      expect(checkoutFailure.error).toContain("failed to checkout https://***:***@");
      for (const secret of ["fixture-user", "fixture-password", "\u001b"]) {
        expect(checkoutFailure.error).not.toContain(secret);
      }
    }
    expect(await fs.readFile(path.join(sourceDir, "payload.txt"), "utf8")).toBe("main");
  });
});

it.each([
  "remote URL",
  "template",
  "home",
  ...(process.platform === "linux" ? ["named home"] : []),
])(
  "clones the selected source through a %s rewrite and retains the requested origin",
  async (kind) => {
    await withTestDir({ prefix: "openclaw-git-remote-" }, async (root) => {
      const source = path.join(root, "source");
      await git(root, "init", "--initial-branch=main", source);
      await git(source, "commit", "--allow-empty", "-m", "selected");
      const commit = await git(source, "rev-parse", "HEAD");
      const requested = path.join(root, "requested");
      const url = kind === "remote URL" ? requested : pathToFileURL(requested).href;
      if (kind === "remote URL") {
        await git(root, "init", "--bare", `${requested}.git`);
      }
      const template = path.join(root, "template");
      await fs.mkdir(template);
      const config = path.join(root, "global");
      const rules = path.join(template, "config");
      if (kind === "template") {
        await git(root, "config", "--file", rules, "remote.origin.url", "file:///unused");
      }
      if (kind === "remote URL") {
        await git(
          root,
          "config",
          "--file",
          config,
          `includeIf.hasconfig:remote.*.url:${url}.path`,
          path.join(root, "rules"),
        );
      }
      let rewrite = pathToFileURL(source).href;
      if (kind === "home") {
        rewrite = "~/source";
      } else if (kind === "named home") {
        const { username, homedir } = os.userInfo();
        rewrite = `~${username}/${path.relative(homedir, source)}`;
      }
      await git(
        root,
        "config",
        "--file",
        kind === "remote URL" ? path.join(root, "rules") : kind === "template" ? rules : config,
        `url.${rewrite}.insteadOf`,
        url,
      );
      const repoDir = path.join(root, "checkout");
      const result = await acquireGitSource({
        url,
        label: "fixture",
        repoDir,
        refMode: "resolve-remote",
        commandEnv: () => ({
          env: {
            HOME: root,
            GIT_CONFIG: path.join(root, "operator-config"),
            GIT_CONFIG_GLOBAL:
              kind === "remote URL" ? path.relative(process.cwd(), config) : config,
            GIT_TEMPLATE_DIR: template,
          },
        }),
        resolveOriginPath: (value) =>
          kind.endsWith("home")
            ? path.normalize(value.toString())
            : fileURLToPath(value.toString()),
      });
      expect(result).toEqual({
        ok: true,
        commit,
        origins: [{ originPath: source, originGitDir: path.join(source, ".git") }],
      });
      expect(await git(repoDir, "config", "--get", "remote.origin.url")).toBe(url);
    });
  },
);

it("preserves clone object format, origin/HEAD and explicit refs without a default branch", async () => {
  await withTestDir({ prefix: "openclaw-git-refs-" }, async (root) => {
    const source = path.join(root, "source");
    await git(root, "init", "--object-format=sha256", "--initial-branch=main", source);
    await git(source, "commit", "--allow-empty", "-m", "selected");
    const commit = await git(source, "rev-parse", "HEAD");
    await git(source, "tag", "v1");
    const acquire = async (ref: string, name: string) => {
      const repoDir = path.join(root, name);
      const result = await acquireGitSource({
        url: pathToFileURL(source).href,
        label: "fixture",
        repoDir,
        ref,
        refMode: "resolve-remote",
        resolveOriginPath: (value) => fileURLToPath(value.toString()),
      });
      expect(result).toMatchObject({ ok: true, commit, origins: [{ originPath: source }] });
      expect(await git(repoDir, "rev-parse", "--show-object-format")).toBe("sha256");
      expect(await git(repoDir, "rev-parse", "HEAD")).toBe(commit);
    };
    await acquire("origin/HEAD", "default");
    await git(source, "symbolic-ref", "HEAD", "refs/heads/unborn");
    await acquire("main", "branch");
    await acquire("v1", "tag");
  });
});

it.skipIf(process.platform === "win32")(
  "keeps the configured clone remote and caller-relative newline rewrite",
  async () => {
    await withTestDir({ prefix: "openclaw-git-relative-" }, async (root) => {
      const name = "line\nbreak.git";
      const source = path.join(root, name);
      await git(root, "init", "--initial-branch=main", source);
      await git(source, "commit", "--allow-empty", "-m", "selected");
      const commit = await git(source, "rev-parse", "HEAD");
      const config = path.join(root, "global");
      const relative = path.relative(process.cwd(), root);
      await git(root, "config", "--file", config, "clone.defaultRemoteName", "upstream");
      await git(
        root,
        "config",
        "--file",
        config,
        `url.${relative}/.insteadOf`,
        "file:///requested/",
      );
      const url = `file:///requested/${name}`;
      const repoDir = path.join(root, "checkout");
      const result = await acquireGitSource({
        url,
        label: "fixture",
        repoDir,
        refMode: "resolve-remote",
        commandEnv: () => ({ env: { GIT_CONFIG_GLOBAL: config } }),
        resolveOriginPath: (value) => value.toString(),
      });
      expect(result).toMatchObject({
        ok: true,
        commit,
        origins: [{ originPath: `${relative}/${name}` }],
      });
      expect(await git(repoDir, "config", "--get", "remote.upstream.url")).toBe(url);
    });
  },
);

it.skipIf(process.platform === "win32")(
  "checks the absolute rewrite of an existing relative checkout without changing native clone",
  async () => {
    await withTestDir({ prefix: "openclaw-git-absolute-" }, async (root) => {
      const source = path.join(root, "source.git");
      const mirror = path.join(root, "mirror");
      for (const dir of [source, mirror]) {
        await git(root, "init", "--initial-branch=main", dir);
        await git(dir, "commit", "--allow-empty", "-m", path.basename(dir));
      }
      const config = path.join(root, "global");
      await fs.mkdir(path.join(root, "checkouts"));
      const url = `${path.relative(process.cwd(), root)}/checkouts/../source.git`;
      const absolute = `${process.cwd()}/${url}`;
      const acquire = (repoDir: string, pwd = process.cwd()) =>
        acquireGitSource({
          url,
          label: "fixture",
          repoDir,
          refMode: "resolve-remote",
          commandEnv: () => ({ env: { GIT_CONFIG_GLOBAL: config, PWD: pwd } }),
          resolveOriginPath: (value) => path.resolve(value.toString()),
        });
      await git(root, "config", "--file", config, `url.${mirror}.insteadOf`, url);
      const original = await acquire(path.join(root, "original"));
      expect(original).toMatchObject({
        ok: true,
        commit: await git(source, "rev-parse", "HEAD"),
        origins: [{ originPath: source }],
      });
      await git(root, "config", "--file", config, `url.${mirror}.insteadOf`, absolute);
      const rewritten = await acquire(path.join(root, "rewritten"));
      expect(rewritten).toMatchObject({
        ok: true,
        commit: await git(mirror, "rev-parse", "HEAD"),
        origins: [{ originPath: mirror }],
      });
      const logical = path.join(root, "logical");
      await fs.symlink(process.cwd(), logical);
      await git(root, "config", "--file", config, `url.${source}.insteadOf`, `${logical}/${url}`);
      for (const [name, pwd] of [
        ["aliased", logical],
        ["trailing-slash", `${logical}/`],
      ] as const) {
        const aliased = await acquire(path.join(root, name), pwd);
        expect(aliased).toMatchObject({
          ok: true,
          commit: await git(source, "rev-parse", "HEAD"),
          origins: [{ originPath: source }],
        });
      }
      await git(root, "config", "--file", config, "init.defaultBranch", "staging");
      const branchConfig = path.join(root, "branch-config");
      await git(root, "config", "--file", config, "includeIf.onbranch:staging.path", branchConfig);
      await git(root, "config", "--file", branchConfig, "clone.defaultRemoteName", "upstream");
      await git(root, "config", "--file", branchConfig, "remote.upstream.url", source);
      // Native branch setup differs by Git version. Compare with this host's clone.
      const reference = path.join(root, "reference");
      const cloned = await runCommandWithTimeout(
        ["git", "clone", "--depth", "1", "--", url, reference],
        {
          env: { GIT_CONFIG_GLOBAL: config, PWD: process.cwd() },
          timeoutMs: 30_000,
        },
      );
      expect(cloned.code).toBe(0);
      const configured = await acquire(path.join(root, "configured"));
      expect(configured).toMatchObject({
        ok: true,
        commit: await git(reference, "rev-parse", "HEAD"),
        origins: [{ originPath: source }, { originPath: mirror }],
      });
    });
  },
);
