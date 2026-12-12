import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import type { SandboxBackendHandle } from "../sandbox/backend-handle.types.js";
import {
  exportWorktreeSource,
  importWorktreeSource,
  inspectWorktreeSource,
  prepareWorktreeExportClone,
  validateCapturedWorktreeIndex,
  withCapturedWorktreeLocks,
} from "./source-capture.js";
import {
  configureCapturedWorktreeScopedTransport,
  configureCapturedWorktreeTransport,
  readTrustedWorktreeTransport,
} from "./source-transport.js";

const exec = promisify(execFile);
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

it("releases retained locks after the checkout Git pointer has been replaced", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-source-locks-"));
  roots.push(root);
  const source = path.join(root, "source");
  const checkout = path.join(root, "checkout");
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull };
  await fs.mkdir(source);
  await exec("git", ["-C", source, "init", "--quiet", "--template=", "-b", "main"], { env });
  await exec(
    "git",
    [
      "-C",
      source,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture",
    ],
    { env },
  );
  await exec("git", ["-C", source, "worktree", "add", "-qb", "openclaw/fixture", checkout], {
    env,
  });
  await exec("git", ["-C", source, "pack-refs", "--all", "--prune"], { env });
  await fs.rm(path.join(source, ".git", "refs", "heads", "openclaw"), {
    recursive: true,
    force: true,
  });
  const backend: SandboxBackendHandle = {
    id: "fixture",
    runtimeId: "fixture",
    runtimeLabel: "fixture",
    workdir: checkout,
    async runShellCommand({ script, args = [] }) {
      const result = await exec("sh", ["-c", script, "source-locks", ...args], {
        env,
        encoding: "buffer",
      });
      return { ...result, code: 0 };
    },
    async buildExecSpec({ command, env: overrides, stdin }) {
      return {
        argv: ["sh", "-c", command],
        env: { ...env, ...overrides },
        stdinMode: stdin ? "pipe-open" : "pipe-closed",
      };
    },
  };
  let retained: { token: string; paths: string[] } | undefined;
  const params = { backend, checkout, signal: AbortSignal.timeout(30_000), assertCurrent() {} };
  await withCapturedWorktreeLocks(
    {
      ...params,
      persist: async (value) => {
        retained = value;
      },
    },
    async () => {},
  );
  expect(retained?.paths.length).toBeGreaterThan(0);
  for (const target of retained!.paths) {
    await fs.writeFile(target, retained!.token, { flag: "wx" });
  }
  await fs.writeFile(
    path.join(checkout, ".git"),
    "gitdir: /unmounted/protected/worktrees/fixture\n",
  );
  await withCapturedWorktreeLocks({ ...params, retained }, async () => {});
  for (const target of retained!.paths) {
    await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
  }
});

it("preserves a partial clone and explains how to materialize its missing history", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-partial-capture-"));
  roots.push(root);
  const source = path.join(root, "source");
  const partial = path.join(root, "partial");
  const destination = path.join(root, "export.git");
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull };
  const git = async (cwd: string, ...args: string[]) =>
    (await exec("git", ["-C", cwd, ...args], { env })).stdout.trim();
  await fs.mkdir(source);
  await git(source, "init", "-qb", "main");
  await git(source, "config", "uploadpack.allowFilter", "true");
  for (const content of ["older", "current"]) {
    await fs.writeFile(path.join(source, "file.txt"), content);
    await git(source, "add", "file.txt");
    await git(
      source,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      content,
    );
  }
  await git(root, "clone", "--filter=blob:none", `file://${source}`, partial);
  const missing = await git(partial, "rev-list", "--objects", "--missing=print", "--all");
  expect(missing).toMatch(/^\?/m);
  const backend: SandboxBackendHandle = {
    id: "fixture",
    runtimeId: "fixture",
    runtimeLabel: "fixture",
    workdir: partial,
    async runShellCommand({ script, args = [], allowFailure }) {
      try {
        const result = await exec("sh", ["-c", script, "partial-capture", ...args], {
          env,
          encoding: "buffer",
        });
        return { ...result, code: 0 };
      } catch (error) {
        if (!allowFailure) {
          throw error;
        }
        const result = error as Error & { code: number; stdout: Buffer; stderr: Buffer };
        return { code: result.code, stdout: result.stdout, stderr: result.stderr };
      }
    },
    async buildExecSpec({ command, env: overrides, stdin }) {
      return {
        argv: ["sh", "-c", command],
        env: { ...env, ...overrides },
        stdinMode: stdin ? "pipe-open" : "pipe-closed",
      };
    },
  };
  await expect(
    prepareWorktreeExportClone({
      backend,
      source: partial,
      destination,
      signal: AbortSignal.timeout(30_000),
      assertCurrent() {},
    }),
  ).rejects.toThrow("partial clone is missing Git objects");
  expect(await fs.readFile(path.join(partial, "file.txt"), "utf8")).toBe("current");
  expect(await git(partial, "rev-list", "--objects", "--missing=print", "--all")).toBe(missing);
});

it.each(["sha1", "sha256"] as const)(
  "imports %s objects without repository configuration",
  async (format) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-source-capture-"));
    roots.push(root);
    const original = path.join(root, "original");
    const destination = path.join(root, "destination");
    const fetchOnly = path.join(root, "fetch-only.git");
    const packPath = path.join(root, "source.pack");
    const indexPath = path.join(root, "source.index");
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull };
    const git = async (cwd: string, ...args: string[]) =>
      (await exec("git", ["-C", cwd, ...args], { env })).stdout.trim();
    await fs.mkdir(original);
    await fs.mkdir(destination);
    await git(
      original,
      "init",
      "--quiet",
      "--template=",
      `--object-format=${format}`,
      "-b",
      "main",
    );
    await fs.writeFile(path.join(original, "file.txt"), "fixture\n");
    await git(original, "add", ".");
    await git(
      original,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    await git(
      original,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "second",
    );
    await git(original, "update-ref", "refs/remotes/origin/main", "HEAD");
    await git(original, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    await git(original, "config", "remote.origin.url", "/unmounted/private-repository");
    await git(original, "config", "branch.main.remote", "origin");
    await git(original, "config", "branch.main.merge", "refs/heads/main");
    await git(original, "config", "remote.other.url", "/unmounted/other-private-repository");
    await git(original, "config", "remote.origin.pushurl", fetchOnly);
    await git(original, "config", "branch.main.pushRemote", "fetch-only");
    await git(original, "config", "branch.other.remote", "fetch-only");
    await git(original, "config", "remote.pushDefault", "fetch-only");
    await git(original, "config", "push.default", "current");
    await git(original, "config", "core.sshCommand", "false");
    await git(original, "config", "credential.helper", "!false");
    await fs.appendFile(
      path.join(original, ".git", "config"),
      '\n[credential]\n\tuseHttpPath\n[branch "main"]\n\trebase\n',
    );
    const exclude = Buffer.from("private.env\n");
    await fs.mkdir(path.join(original, ".git", "info"), { recursive: true });
    await fs.writeFile(path.join(original, ".git", "info", "exclude"), exclude);
    const localExclude = Buffer.from("local.env\n");
    const localExcludePath = path.join(original, ".git", "info", "local-ignore");
    await fs.writeFile(localExcludePath, localExclude);
    await git(original, "config", "core.excludesFile", path.join(root, "missing-ignore"));
    await git(original, "config", "--add", "core.excludesFile", localExcludePath);
    for (const name of ["older", "newer"]) {
      await fs.writeFile(path.join(original, "file.txt"), `${name}\n`);
      await git(
        original,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "stash",
        "push",
        "-m",
        name,
      );
    }
    const expectedStashes = await git(original, "stash", "list", "--format=%H %gs");
    await fs.writeFile(path.join(original, "file.txt"), "staged\n");
    await git(original, "add", "file.txt");
    await fs.writeFile(path.join(original, "file.txt"), "unstaged\n");
    await git(original, "config", "core.autocrlf", "YES");
    await git(original, "config", "core.filemode", "false");
    const pool = path.join(root, "pool.git");
    await git(root, "clone", "--bare", "--no-local", original, pool);
    const unrelatedFile = path.join(root, "unrelated-pool-object");
    await fs.writeFile(unrelatedFile, "object belonging only to another repository\n");
    const unrelatedObject = await git(pool, "hash-object", "-w", unrelatedFile);
    await fs.mkdir(path.join(original, ".git", "objects", "info"), { recursive: true });
    await fs.writeFile(
      path.join(original, ".git", "objects", "info", "alternates"),
      `${pool}/objects\n`,
    );
    const backend: SandboxBackendHandle = {
      id: "fixture",
      runtimeId: "fixture",
      runtimeLabel: "fixture",
      workdir: original,
      async runShellCommand({ script, args = [] }) {
        const result = await exec("sh", ["-c", script, "source-capture", ...args], {
          env,
          encoding: "buffer",
        });
        return { ...result, code: 0 };
      },
      async buildExecSpec({ command, env: overrides, stdin }) {
        return {
          argv: ["sh", "-c", command],
          env: { ...env, ...overrides },
          stdinMode: stdin ? "pipe-open" : "pipe-closed",
        };
      },
    };
    const source = await exportWorktreeSource({
      backend,
      workspace: original,
      baseRef: "main",
      packPath,
      indexPath,
      signal: AbortSignal.timeout(30_000),
      assertCurrent() {},
    });
    const pinned = await git(original, "rev-parse", "HEAD^");
    expect(
      (
        await inspectWorktreeSource({
          backend,
          workspace: original,
          baseRef: "main",
          checkoutCommit: pinned,
          refreshDefault: true,
          signal: AbortSignal.timeout(30_000),
          assertCurrent() {},
        })
      ).commit,
    ).toBe(pinned);
    await expect(
      inspectWorktreeSource({
        backend,
        workspace: original,
        baseRef: "main",
        checkoutCommit: "f".repeat(pinned.length),
        signal: AbortSignal.timeout(30_000),
        assertCurrent() {},
      }),
    ).rejects.toThrow();
    await importWorktreeSource({
      root: destination,
      packPath,
      source: {
        ...source,
        refs: [...source.refs, { name: `refs/replace/${source.commit}`, object: pinned }],
      },
      assertCurrent() {},
    });
    await expect(
      git(destination, "show-ref", "--verify", `refs/replace/${source.commit}`),
    ).rejects.toThrow();
    await expect(git(destination, "cat-file", "-e", unrelatedObject)).rejects.toThrow();
    expect(await git(destination, "config", "--get", "core.autocrlf")).toBe("true");
    expect(await git(destination, "config", "--get", "core.filemode")).toBe("false");
    expect(await git(destination, "symbolic-ref", "refs/remotes/origin/HEAD")).toBe(
      "refs/remotes/origin/main",
    );
    await git(destination, "update-ref", "refs/remotes/origin/main", pinned);
    expect(await git(destination, "rev-parse", "refs/remotes/origin/HEAD")).toBe(pinned);
    const remote = path.join(root, "approved.git");
    await git(root, "clone", "--bare", "--no-local", original, remote);
    await configureCapturedWorktreeTransport({
      root: destination,
      source,
      trusted: [
        ["remote.origin.url", remote],
        ["remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
        ["remote.fetch-only.url", fetchOnly],
      ],
      assertCurrent() {},
    });
    expect(await git(destination, "remote", "get-url", "origin")).toBe(remote);
    expect(await git(destination, "config", "--get", "branch.main.remote")).toBe("origin");
    expect(await git(destination, "config", "--get", "branch.main.merge")).toBe("refs/heads/main");
    for (const key of [
      "remote.other.url",
      "branch.other.remote",
      "push.default",
      "remote.fetch-only.fetch",
      "core.sshCommand",
      "credential.helper",
    ]) {
      await expect(git(destination, "config", "--get", key)).rejects.toThrow();
    }
    const native = path.join(root, "native");
    await git(destination, "worktree", "add", native, "main");
    await fs.writeFile(path.join(native, "local.env"), "preserved local secret\n");
    await git(native, "add", "-A");
    expect(await git(native, "status", "--porcelain")).toBe("");
    expect(await git(native, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/main");
    await git(native, "pull", "--ff-only");
    expect(await git(native, "remote", "get-url", "--push", "origin")).toBe(os.devNull);
    const disabledPushRemote = await git(native, "config", "--get", "branch.main.pushRemote");
    expect(disabledPushRemote).toBe(os.devNull);
    await expect(git(native, "push")).rejects.toThrow();
    await git(native, "remote", "set-url", "--push", "origin", remote);
    await git(native, "config", "branch.main.pushRemote", "origin");
    await git(native, "config", "remote.pushDefault", "origin");
    await git(native, "push");
    await git(destination, "worktree", "remove", native);
    expect(await fs.readFile(path.join(destination, ".git", "info", "exclude"))).toEqual(exclude);
    expect(
      await fs.readFile(await git(destination, "config", "--get", "core.excludesFile")),
    ).toEqual(localExclude);
    expect(await git(destination, "check-ignore", "private.env")).toBe("private.env");
    expect(await git(destination, "check-ignore", "local.env")).toBe("local.env");
    const capturedIndex = await validateCapturedWorktreeIndex({
      root: destination,
      indexPath,
      source,
      assertCurrent() {},
    });
    expect(capturedIndex).toEqual(await fs.readFile(path.join(original, ".git", "index")));
    await fs.writeFile(path.join(destination, ".git", "index"), capturedIndex);
    expect(await git(destination, "show", ":file.txt")).toBe("staged");
    expect(await fs.readFile(path.join(original, "file.txt"), "utf8")).toBe("unstaged\n");
    expect(await git(destination, "show", "HEAD:file.txt")).toBe("fixture");
    expect(await git(destination, "rev-parse", "refs/heads/main")).toBe(source.commit);
    expect(await git(destination, "stash", "list", "--format=%H %gs")).toBe(expectedStashes);
    const retainedHead = await git(
      destination,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit-tree",
      `${source.commit}^{tree}`,
      "-p",
      source.commit,
      "-m",
      "retained local branch",
    );
    await git(destination, "update-ref", "refs/heads/main", retainedHead);
    await git(destination, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    await importWorktreeSource({
      root: destination,
      packPath,
      source: {
        ...source,
        refs: [
          { name: "refs/heads/main", object: source.commit },
          { name: "refs/remotes/origin/main", object: pinned },
          { name: "refs/remotes/origin/HEAD", object: pinned },
        ],
      },
      merge: {
        refs: ["refs/heads/main", "refs/remotes/origin/main", "refs/remotes/origin/HEAD"],
      },
      assertCurrent() {},
    });
    expect(await git(destination, "rev-parse", "refs/heads/main")).toBe(retainedHead);
    const replacementRef = `refs/replace/${source.commit}`;
    await importWorktreeSource({
      root: destination,
      packPath,
      source: { ...source, refs: [...source.refs, { name: replacementRef, object: pinned }] },
      merge: { refs: [replacementRef] },
      assertCurrent() {},
    });
    await expect(git(destination, "show-ref", "--verify", replacementRef)).rejects.toThrow();
    expect(await git(destination, "log", "-1", "--format=%s", source.commit)).toBe("second");
    expect(await git(destination, "rev-parse", "refs/remotes/origin/main")).toBe(pinned);
    expect(await git(destination, "symbolic-ref", "refs/remotes/origin/HEAD")).toBe(
      "refs/remotes/origin/main",
    );
    await importWorktreeSource({
      root: destination,
      packPath,
      source,
      merge: { refs: ["refs/stash"] },
      assertCurrent() {},
    });
    expect(await git(destination, "stash", "list", "--format=%H %gs")).toBe(expectedStashes);
    const hiddenCommit = await git(
      original,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit-tree",
      `${source.commit}^{tree}`,
      "-p",
      source.commit,
      "-m",
      "hidden local branch",
    );
    for (const ref of ["refs/heads/hidden", "refs/openclaw/snapshots/hidden/retained"]) {
      await git(original, "update-ref", ref, hiddenCommit);
      await git(original, "config", "--add", "transfer.hideRefs", ref);
    }
    const mirror = path.join(root, "mirror");
    await prepareWorktreeExportClone({
      backend,
      source: original,
      destination: mirror,
      signal: AbortSignal.timeout(30_000),
      assertCurrent() {},
    });
    expect(await git(mirror, "config", "--get", "credential.useHttpPath")).toBe("true");
    expect(await git(mirror, "config", "--get", "branch.main.rebase")).toBe("true");
    expect(await git(mirror, "rev-parse", "refs/openclaw/snapshots/hidden/retained")).toBe(
      hiddenCommit,
    );
    expect(
      (
        await inspectWorktreeSource({
          backend,
          workspace: mirror,
          baseRef: "hidden",
          signal: AbortSignal.timeout(30_000),
          assertCurrent() {},
        })
      ).commit,
    ).toBe(hiddenCommit);
    expect(await git(mirror, "reflog", "show", "--format=%H %gs", "refs/stash")).toBe(
      expectedStashes,
    );
    const relativeUpstream = path.join(root, "relative-upstream.git");
    const relativeSource = path.join(root, "relative-source");
    const relativeExport = path.join(root, "exports", "relative.git");
    await git(root, "clone", "--bare", "--no-local", original, relativeUpstream);
    await git(root, "clone", "--no-local", relativeUpstream, relativeSource);
    await git(relativeSource, "remote", "set-url", "origin", "../relative-upstream.git");
    await git(relativeSource, "config", "extensions.worktreeConfig", "true");
    await git(relativeSource, "config", "--local", "core.autocrlf", "false");
    await git(relativeSource, "config", "--worktree", "core.autocrlf", "true");
    await git(
      relativeSource,
      "config",
      "--local",
      "core.excludesFile",
      path.join(root, "missing-shared-ignore"),
    );
    await git(relativeSource, "config", "--worktree", "core.excludesFile", localExcludePath);
    const advancedRemote = await git(
      relativeUpstream,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit-tree",
      `${source.commit}^{tree}`,
      "-p",
      source.commit,
      "-m",
      "remote advanced",
    );
    await git(relativeUpstream, "update-ref", "refs/heads/main", advancedRemote);
    await prepareWorktreeExportClone({
      backend,
      source: relativeSource,
      destination: relativeExport,
      signal: AbortSignal.timeout(30_000),
      assertCurrent() {},
    });
    const relativeInventory = await inspectWorktreeSource({
      backend,
      workspace: relativeExport,
      signal: AbortSignal.timeout(30_000),
      assertCurrent() {},
    });
    expect(relativeInventory.checkoutSettings).toContainEqual([
      ["core.autocrlf", "false"],
      "local",
    ]);
    expect(relativeInventory.checkoutSettings).toContainEqual([
      ["core.autocrlf", "true"],
      "worktree",
    ]);
    expect(relativeInventory.excludesFiles).toContainEqual([
      localExclude.toString("base64"),
      "worktree",
    ]);
    expect(
      (
        await inspectWorktreeSource({
          backend,
          workspace: relativeExport,
          refreshDefault: true,
          signal: AbortSignal.timeout(30_000),
          assertCurrent() {},
        })
      ).commit,
    ).toBe(advancedRemote);
    await git(relativeUpstream, "update-ref", "refs/heads/trunk", source.commit);
    await git(relativeUpstream, "symbolic-ref", "HEAD", "refs/heads/trunk");
    for (const baseRef of ["origin/main", "refs/remotes/origin/main"]) {
      expect(
        (
          await inspectWorktreeSource({
            backend,
            workspace: relativeExport,
            baseRef,
            refreshDefault: true,
            signal: AbortSignal.timeout(30_000),
            assertCurrent() {},
          })
        ).commit,
      ).toBe(advancedRemote);
    }
    expect(
      (
        await inspectWorktreeSource({
          backend,
          workspace: relativeExport,
          refreshDefault: true,
          signal: AbortSignal.timeout(30_000),
          assertCurrent() {},
        })
      ).commit,
    ).toBe(source.commit);
    await git(relativeUpstream, "symbolic-ref", "HEAD", "refs/heads/main");
    const shallowCheckout = path.join(root, "shallow-source");
    const shallowTarget = path.join(root, "shallow-target");
    const shallowPack = path.join(root, "shallow.pack");
    await git(root, "clone", "--depth=1", `file://${relativeUpstream}`, shallowCheckout);
    const obsoleteBoundary = await git(
      shallowCheckout,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit-tree",
      "HEAD^{tree}",
      "-m",
      "obsolete shallow boundary",
    );
    await fs.appendFile(path.join(shallowCheckout, ".git", "shallow"), `${obsoleteBoundary}\n`);
    const shallow = await exportWorktreeSource({
      backend,
      workspace: shallowCheckout,
      packPath: shallowPack,
      signal: AbortSignal.timeout(30_000),
      assertCurrent() {},
    });
    expect(shallow.shallow).toContain(advancedRemote);
    expect(shallow.shallow).not.toContain(obsoleteBoundary);
    await fs.mkdir(shallowTarget);
    await importWorktreeSource({
      root: shallowTarget,
      packPath: shallowPack,
      source: shallow,
      assertCurrent() {},
    });
    expect(await git(shallowTarget, "rev-parse", "HEAD")).toBe(advancedRemote);
    expect(
      (
        await inspectWorktreeSource({
          backend,
          workspace: mirror,
          refreshDefault: true,
          signal: AbortSignal.timeout(30_000),
          assertCurrent() {},
        })
      ).commit,
    ).toBe(source.commit);
    await git(mirror, "update-ref", "--no-deref", "-d", "refs/remotes/origin/HEAD");
    expect(
      (
        await inspectWorktreeSource({
          backend,
          workspace: mirror,
          refreshDefault: true,
          signal: AbortSignal.timeout(30_000),
          assertCurrent() {},
        })
      ).commit,
    ).toBe(source.commit);
    expect(
      (
        await inspectWorktreeSource({
          backend,
          workspace: mirror,
          baseRef: "refs/heads/openclaw/missing",
          fallbackBaseRef: "main",
          signal: AbortSignal.timeout(30_000),
          assertCurrent() {},
        })
      ).commit,
    ).toBe(source.commit);
    const unreferenced = await git(
      original,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit-tree",
      `${source.commit}^{tree}`,
      "-m",
      "unreferenced pin",
    );
    const pinnedMirror = path.join(root, "pinned-mirror");
    await prepareWorktreeExportClone({
      backend,
      source: original,
      destination: pinnedMirror,
      checkoutCommit: unreferenced,
      signal: AbortSignal.timeout(30_000),
      assertCurrent() {},
    });
    expect(await git(pinnedMirror, "rev-parse", `${unreferenced}^{commit}`)).toBe(unreferenced);
    await git(original, "symbolic-ref", "HEAD", "refs/heads/unborn");
    const unbornMirror = path.join(root, "unborn-mirror");
    await prepareWorktreeExportClone({
      backend,
      source: original,
      destination: unbornMirror,
      checkoutCommit: unreferenced,
      signal: AbortSignal.timeout(30_000),
      assertCurrent() {},
    });
    expect(await git(unbornMirror, "rev-parse", `${unreferenced}^{commit}`)).toBe(unreferenced);
    expect(
      (
        await inspectWorktreeSource({
          backend,
          workspace: unbornMirror,
          baseRef: "main",
          signal: AbortSignal.timeout(30_000),
          assertCurrent() {},
        })
      ).commit,
    ).toBe(source.commit);
    await git(original, "symbolic-ref", "HEAD", "refs/heads/main");
    const brokenPack = path.join(root, "broken.pack");
    await fs.writeFile(brokenPack, "invalid pack");
    const shallowSource = { ...source, shallow: [source.commit] };
    await expect(
      importWorktreeSource({
        root: destination,
        packPath: brokenPack,
        source: shallowSource,
        merge: { refs: [] },
        assertCurrent() {},
      }),
    ).rejects.toThrow("index-pack");
    await expect(fs.stat(path.join(destination, ".git", "shallow"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await importWorktreeSource({
      root: destination,
      packPath,
      source: shallowSource,
      merge: { refs: [] },
      assertCurrent() {},
    });
    expect(await git(destination, "rev-list", "--count", "HEAD")).toBe("2");
    await expect(fs.stat(path.join(destination, ".git", "shallow"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await git(destination, "remote", "get-url", "origin")).toBe(remote);
    await git(original, "config", "--local", "extensions.worktreeConfig", "true");
    await git(original, "config", "--worktree", "core.sshCommand", "source-only");
    await git(original, "config", "--local", "--unset-all", "remote.origin.pushurl");
    await git(original, "config", "--worktree", "remote.origin.pushurl", "scoped-destination");
    const trusted = await readTrustedWorktreeTransport(original, { env });
    expect(trusted).toContainEqual(["core.sshcommand", "source-only", "worktree", original]);
    const scoped = path.join(root, "scoped");
    const sibling = path.join(root, "scoped-sibling");
    await git(root, "clone", "--no-local", destination, scoped);
    await git(scoped, "worktree", "add", "-qb", "sibling", sibling);
    await configureCapturedWorktreeTransport({
      root: scoped,
      source: { transport: [], pushDestinations: [], pushFallback: null },
      trusted,
      worktree: { originPath: original },
      assertCurrent() {},
    });
    await configureCapturedWorktreeScopedTransport({
      root: scoped,
      worktree: { originPath: sibling },
      trusted,
      assertCurrent() {},
    });
    expect(await git(scoped, "config", "--local", "--get", "core.sshCommand")).toBe("false");
    await expect(
      git(scoped, "config", "--local", "--get", "remote.origin.pushurl"),
    ).rejects.toThrow();
    expect(await git(scoped, "config", "--worktree", "--get", "remote.origin.pushurl")).toBe(
      path.join(original, "scoped-destination"),
    );
    expect(await git(scoped, "config", "--get", "core.sshCommand")).toBe("source-only");
    expect(await git(sibling, "config", "--get", "core.sshCommand")).toBe("false");
    for (const scope of ["local", "worktree", "mixed"] as const) {
      const guarded = path.join(root, `guarded-${scope}`);
      const guardedSibling = path.join(root, `guarded-${scope}-sibling`);
      await git(root, "clone", "--no-local", destination, guarded);
      await git(guarded, "remote", "remove", "origin");
      await git(guarded, "worktree", "add", "-qb", "guarded-sibling", guardedSibling);
      await configureCapturedWorktreeTransport({
        root: guarded,
        source: {
          pushFallback: null,
          pushDestinations: [["origin", [path.join(root, "unapproved-fork.git")]]],
          transport:
            scope === "local"
              ? [["remote.origin.url", path.join(root, "unapproved-fork.git")]]
              : [
                  ["remote.origin.url", remote],
                  ...(scope === "mixed" ? [["remote.origin.url", remote] as [string, string]] : []),
                  ["remote.origin.pushurl", path.join(root, "unapproved-fork.git")],
                ],
        },
        trusted:
          scope === "local"
            ? [["remote.origin.url", remote]]
            : [
                ...(scope === "mixed" ? [["remote.origin.url", remote] as [string, string]] : []),
                ["remote.origin.url", remote, "worktree", original],
              ],
        worktree: { originPath: original },
        assertCurrent() {},
      });
      expect(await git(guarded, "remote", "get-url", "origin")).toBe(remote);
      expect(await git(guarded, "remote", "get-url", "--push", "origin")).toBe(os.devNull);
      if (scope === "worktree") {
        await expect(git(guardedSibling, "remote", "get-url", "origin")).rejects.toThrow();
      } else if (scope === "mixed") {
        expect(await git(guardedSibling, "remote", "get-url", "--push", "origin")).toBe(remote);
      }
      await expect(git(guarded, "push", "origin", "HEAD:refs/heads/main")).rejects.toThrow();
      await git(
        guarded,
        "config",
        scope === "local" ? "--local" : "--worktree",
        "remote.origin.pushurl",
        remote,
      );
      await git(guarded, "push", "origin", "HEAD:refs/heads/main");
    }
    const linkedAuthority = path.join(root, "linked-authority");
    const restrictedCheckout = path.join(root, "restricted-checkout");
    const allowedCheckout = path.join(root, "allowed-checkout");
    const privatePush = path.join(root, "primary-push.git");
    await git(root, "clone", "--no-local", destination, linkedAuthority);
    await git(linkedAuthority, "remote", "set-url", "origin", remote);
    await git(linkedAuthority, "config", "extensions.worktreeConfig", "true");
    await git(linkedAuthority, "worktree", "add", "--detach", restrictedCheckout, "HEAD");
    await git(linkedAuthority, "worktree", "add", "--detach", allowedCheckout, "HEAD");
    await git(linkedAuthority, "config", "--worktree", "remote.origin.pushurl", privatePush);
    await configureCapturedWorktreeTransport({
      root: linkedAuthority,
      source: {
        pushFallback: null,
        transport: [
          ["remote.origin.url", remote],
          ["remote.pushdefault", "unapproved"],
        ],
        pushDestinations: [["origin", [fetchOnly]]],
      },
      trusted: [],
      capturedFrom: restrictedCheckout,
      worktree: {
        originPath: restrictedCheckout,
        gitdir: await git(restrictedCheckout, "rev-parse", "--absolute-git-dir"),
      },
      assertCurrent() {},
    });
    expect(await git(restrictedCheckout, "remote", "get-url", "--push", "origin")).toBe(os.devNull);
    expect(await git(linkedAuthority, "remote", "get-url", "--push", "origin")).toBe(privatePush);
    expect(await git(allowedCheckout, "remote", "get-url", "--push", "origin")).toBe(remote);
    expect(await git(restrictedCheckout, "config", "--get", "remote.pushdefault")).toBe(os.devNull);
    await expect(git(allowedCheckout, "config", "--get", "remote.pushdefault")).rejects.toThrow();
    await git(linkedAuthority, "remote", "add", "backup", fetchOnly);
    await git(linkedAuthority, "config", "--local", "remote.pushdefault", "backup");
    const changedDefault = path.join(root, "changed-default-checkout");
    await git(linkedAuthority, "worktree", "add", "--detach", changedDefault, "HEAD");
    await configureCapturedWorktreeTransport({
      root: linkedAuthority,
      source: {
        transport: [],
        pushDestinations: [
          ["origin", [remote]],
          ["backup", [fetchOnly]],
        ],
        pushFallback: ["origin", [remote]],
      },
      trusted: [],
      capturedFrom: changedDefault,
      worktree: {
        originPath: changedDefault,
        gitdir: await git(changedDefault, "rev-parse", "--absolute-git-dir"),
      },
      assertCurrent() {},
    });
    expect(await git(changedDefault, "config", "--get", "remote.pushdefault")).toBe(os.devNull);
    expect(await git(allowedCheckout, "config", "--get", "remote.pushdefault")).toBe("backup");
    await git(restrictedCheckout, "config", "--worktree", "remote.relative.url", "./approved.git");
    expect(
      await readTrustedWorktreeTransport(
        linkedAuthority,
        { env },
        {
          gitdir: await git(restrictedCheckout, "rev-parse", "--absolute-git-dir"),
          root: restrictedCheckout,
        },
      ),
    ).toContainEqual([
      "remote.relative.url",
      path.join(restrictedCheckout, "approved.git"),
      "worktree",
      restrictedCheckout,
    ]);
    const relative = path.join(root, "known-relative");
    await git(root, "clone", "--no-local", destination, relative);
    await git(relative, "remote", "remove", "origin");
    await configureCapturedWorktreeTransport({
      root: relative,
      source: {
        pushFallback: null,
        transport: [["remote.origin.url", "../approved.git"]],
        pushDestinations: [["origin", ["../approved.git"]]],
      },
      trusted: [["remote.origin.url", remote]],
      capturedFrom: original,
      assertCurrent() {},
    });
    expect(await git(relative, "remote", "get-url", "--push", "origin")).toBe(remote);
    const rewriteOriginal = path.join(root, "rewrite-original");
    const rewriteTarget = path.join(root, "relocated", "rewrite-target");
    await git(root, "clone", "--no-local", destination, rewriteOriginal);
    await git(rewriteOriginal, "remote", "set-url", "origin", "legacy/approved.git");
    await git(rewriteOriginal, "config", "url.../.insteadOf", "legacy/");
    await git(rewriteOriginal, "config", "url.../.pushInsteadOf", "legacy/");
    const relativeRewrites = await readTrustedWorktreeTransport(rewriteOriginal, { env });
    expect(relativeRewrites).toContainEqual([`url.${root}/.insteadof`, "legacy/"]);
    expect(relativeRewrites).toContainEqual([`url.${root}/.pushinsteadof`, "legacy/"]);
    const rewriteSource = await inspectWorktreeSource({
      backend,
      workspace: rewriteOriginal,
      baseRef: source.commit,
      signal: AbortSignal.timeout(30_000),
      assertCurrent() {},
    });
    await fs.mkdir(path.dirname(rewriteTarget));
    await git(root, "clone", "--no-local", destination, rewriteTarget);
    await git(rewriteTarget, "remote", "remove", "origin");
    await configureCapturedWorktreeTransport({
      root: rewriteTarget,
      source: rewriteSource,
      trusted: relativeRewrites,
      capturedFrom: rewriteOriginal,
      assertCurrent() {},
    });
    expect(await git(rewriteTarget, "remote", "get-url", "origin")).toBe(remote);
    expect(await git(rewriteTarget, "remote", "get-url", "--push", "origin")).toBe(remote);
    await git(rewriteOriginal, "config", "--unset-all", `url.../.insteadOf`);
    await git(rewriteOriginal, "remote", "set-url", "origin", "../approved.git");
    await git(rewriteOriginal, "config", "--unset-all", `url.../.pushInsteadOf`);
    await git(rewriteOriginal, "config", `url.${fetchOnly}.pushInsteadOf`, "../approved.git");
    const pushOnlySource = await inspectWorktreeSource({
      backend,
      workspace: rewriteOriginal,
      baseRef: source.commit,
      signal: AbortSignal.timeout(30_000),
      assertCurrent() {},
    });
    const pushOnlyTransport = await readTrustedWorktreeTransport(rewriteOriginal, { env });
    const pushOnlyTarget = path.join(root, "relocated", "push-only-target");
    await git(root, "clone", "--no-local", destination, pushOnlyTarget);
    await git(pushOnlyTarget, "remote", "remove", "origin");
    await configureCapturedWorktreeTransport({
      root: pushOnlyTarget,
      source: pushOnlySource,
      trusted: pushOnlyTransport,
      capturedFrom: rewriteOriginal,
      assertCurrent() {},
    });
    expect(await git(pushOnlyTarget, "remote", "get-url", "origin")).toBe(remote);
    expect(await git(pushOnlyTarget, "remote", "get-url", "--push", "origin")).toBe(fetchOnly);
    await git(pushOnlyTarget, "fetch", "origin");
    await git(rewriteOriginal, "config", "extensions.worktreeConfig", "true");
    const scopedPush = path.join(root, "scoped-push.git");
    await git(
      rewriteOriginal,
      "config",
      "--worktree",
      `url.${scopedPush}.pushInsteadOf`,
      "../approved.git",
    );
    await git(rewriteOriginal, "config", `url.${fetchOnly}.pushInsteadOf`, "../");
    const scopedTransport = await readTrustedWorktreeTransport(rewriteOriginal, { env });
    expect(scopedTransport).toContainEqual([
      "remote.origin.pushurl",
      scopedPush,
      "worktree",
      rewriteOriginal,
    ]);
    const scopedTarget = path.join(root, "scoped-push-target");
    const scopedSibling = path.join(root, "scoped-push-sibling");
    await git(root, "clone", "--no-local", destination, scopedTarget);
    await git(scopedTarget, "remote", "remove", "origin");
    await git(scopedTarget, "worktree", "add", "--detach", scopedSibling, "HEAD");
    await configureCapturedWorktreeTransport({
      root: scopedTarget,
      source: { transport: [], pushDestinations: [], pushFallback: null },
      trusted: scopedTransport,
      worktree: { originPath: rewriteOriginal },
      assertCurrent() {},
    });
    expect(await git(scopedTarget, "remote", "get-url", "--push", "--all", "origin")).toBe(
      scopedPush,
    );
    expect(await git(scopedSibling, "remote", "get-url", "--push", "--all", "origin")).toBe(
      fetchOnly + "approved.git",
    );
    const soleSource = path.join(root, "sole-source");
    const soleTarget = path.join(root, "sole-target");
    const personalRemote = path.join(root, "personal.git");
    await git(root, "clone", "--bare", "--no-local", destination, personalRemote);
    await git(root, "clone", "--no-local", destination, soleSource);
    await git(soleSource, "remote", "remove", "origin");
    await git(soleSource, "remote", "add", "personal", personalRemote);
    await git(soleSource, "switch", "-c", "legacy-default");
    await git(soleSource, "config", "push.default", "current");
    await git(soleSource, "push");
    const sole = await inspectWorktreeSource({
      backend,
      workspace: soleSource,
      baseRef: source.commit,
      signal: AbortSignal.timeout(30_000),
      assertCurrent() {},
    });
    expect(sole.pushFallback).toEqual(["personal", [personalRemote]]);
    await git(root, "clone", "--no-local", destination, soleTarget);
    await git(soleTarget, "remote", "remove", "origin");
    await git(soleTarget, "switch", "-c", "legacy-default");
    await configureCapturedWorktreeTransport({
      root: soleTarget,
      source: sole,
      trusted: [
        ["remote.origin.url", remote],
        ["push.default", "current"],
      ],
      capturedFrom: soleSource,
      assertCurrent() {},
    });
    expect(await git(soleTarget, "remote", "get-url", "origin")).toBe(remote);
    expect(await git(soleTarget, "config", "--get", "remote.pushdefault")).toBe(os.devNull);
    await expect(git(soleTarget, "push")).rejects.toThrow();
    await git(soleTarget, "config", "remote.pushdefault", "origin");
    await git(soleTarget, "push");
    const redirected = path.join(root, "redirected");
    const redirectedTarget = path.join(root, "redirected-target");
    const fork = path.join(root, "unapproved-rewrite.git");
    await git(root, "clone", "--no-local", destination, redirected);
    await git(redirected, "remote", "set-url", "origin", remote);
    await git(redirected, "config", `url.${fork}.pushInsteadOf`, remote);
    await git(redirected, "config", "--add", "remote.multiple.url", remote);
    await git(redirected, "config", "--add", "remote.multiple.url", fork);
    await git(redirected, "config", "--add", "remote.unapproved-first.url", fork);
    await git(redirected, "config", "--add", "remote.unapproved-first.url", remote);
    const redirectedSource = await inspectWorktreeSource({
      backend,
      workspace: redirected,
      baseRef: source.commit,
      signal: AbortSignal.timeout(30_000),
      assertCurrent() {},
    });
    expect(redirectedSource.pushDestinations).toContainEqual(["origin", [fork]]);
    await git(root, "clone", "--no-local", destination, redirectedTarget);
    await git(redirectedTarget, "remote", "remove", "origin");
    await configureCapturedWorktreeTransport({
      root: redirectedTarget,
      source: redirectedSource,
      trusted: [["remote.origin.url", remote]],
      capturedFrom: redirected,
      assertCurrent() {},
    });
    expect(await git(redirectedTarget, "remote", "get-url", "--push", "origin")).toBe(os.devNull);
    expect(await git(redirectedTarget, "remote", "get-url", "multiple")).toBe(remote);
    expect(await git(redirectedTarget, "remote", "get-url", "--push", "multiple")).toBe(os.devNull);
    await expect(git(redirectedTarget, "remote", "get-url", "unapproved-first")).rejects.toThrow();
    const authorizedRewrite = path.join(root, "authorized-rewrite");
    await git(root, "clone", "--no-local", destination, authorizedRewrite);
    await git(authorizedRewrite, "remote", "remove", "origin");
    await configureCapturedWorktreeTransport({
      root: authorizedRewrite,
      source: redirectedSource,
      trusted: [
        ["remote.origin.url", remote],
        [`url.${fork}.pushinsteadof`, remote],
      ],
      capturedFrom: redirected,
      assertCurrent() {},
    });
    expect(await git(authorizedRewrite, "remote", "get-url", "--push", "origin")).toBe(fork);
    await expect(
      git(authorizedRewrite, "config", "--get", "remote.origin.pushurl"),
    ).rejects.toThrow();
    expect(await fs.lstat(path.join(destination, ".git", "objects"))).toMatchObject({});
    await fs.rm(original, { recursive: true });
    expect(await git(destination, "show", "HEAD:file.txt")).toBe("fixture");
  },
);
