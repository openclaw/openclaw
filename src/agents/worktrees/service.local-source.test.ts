import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../../state/openclaw-state-db.js";
import { useInProcessWorktreeCapacityTransport } from "./capacity.test-support.js";
import { git, gitIdentity } from "./git-fixture.test-support.js";
import { updateRegistryWorktree } from "./registry.js";
import { ManagedWorktreeService, SNAPSHOT_RETENTION_MS } from "./service.js";
import { useManagedWorktreeTestRepository } from "./service.test-support.js";

describe("session worktrees from a sandbox-writable source", () => {
  const initializeRepository = useManagedWorktreeTestRepository();
  const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
    afterEach(async () => {
      vi.unstubAllEnvs();
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
      cleanup();
    }),
  );
  let root: string;
  let repo: string;
  let env: NodeJS.ProcessEnv;
  let sandboxAccess: "ro" | "rw" | undefined;
  let service: ManagedWorktreeService;
  const session = (id: string, extra: { baseRef?: string } = {}) =>
    service.create({ repoRoot: repo, ownerKind: "session", ownerId: `agent:main:${id}`, ...extra });

  beforeEach(async () => {
    useInProcessWorktreeCapacityTransport();
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_ATTR_NOSYSTEM", "1");
    root = await fs.realpath(tempDirs.make("openclaw-worktree-local-source-"));
    repo = await initializeRepository(root);
    env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") };
    sandboxAccess = "rw";
    service = new ManagedWorktreeService({
      env,
      getConfig: () => ({
        worktreeAcceleration: false,
        ...(sandboxAccess
          ? {
              agents: {
                entries: {
                  main: {
                    workspace: root,
                    sandbox: { mode: "all" as const, workspaceAccess: sandboxAccess },
                  },
                },
              },
            }
          : {}),
      }),
    });
  });

  it("keeps new session checkouts and their commits out of the user's repository", async () => {
    const created = await session("first");
    expect(path.dirname(path.dirname(created.repoRoot))).toBe(
      path.join(root, "state", "worktree-sources", "local"),
    );
    expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("base\n");
    expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain(created.path);
    expect(await git(created.repoRoot, "rev-parse", "refs/remotes/origin/main")).toBe(
      await git(repo, "rev-parse", "HEAD"),
    );
    expect(await git(created.repoRoot, "config", "--get", "openclaw.sourceRoot")).toBe(
      await fs.realpath(repo),
    );
    await expect(
      git(repo, "show-ref", "--verify", `refs/heads/${created.branch}`),
    ).rejects.toThrow();

    await fs.writeFile(path.join(created.path, "local.txt"), "local only\n");
    await git(created.path, "add", "local.txt");
    await git(created.path, ...gitIdentity, "commit", "-m", "local only");
    const commit = await git(created.path, "rev-parse", "HEAD");
    await expect(git(repo, "cat-file", "-e", commit)).rejects.toThrow();

    const child = await session("child", { baseRef: created.branch });
    expect(await git(child.path, "rev-parse", "HEAD")).toBe(commit);
    const byCommit = await session("by-commit", { baseRef: commit });
    expect(await git(byCommit.path, "rev-parse", "HEAD")).toBe(commit);
    // A base only the user's repository has arrives by commit under refs/imports/.
    const sourceOnly = await git(
      repo,
      ...gitIdentity,
      "commit-tree",
      "HEAD^{tree}",
      "-p",
      "HEAD",
      "-m",
      "source only",
    );
    await git(repo, "update-ref", "refs/heads/source-only", sourceOnly);
    const bySourceCommit = await session("by-source-commit", { baseRef: sourceOnly });
    expect(await git(bySourceCommit.path, "rev-parse", "HEAD")).toBe(sourceOnly);
    expect(
      await git(created.repoRoot, "for-each-ref", "--format=%(refname)", "refs/imports/"),
    ).toBe(`refs/imports/${sourceOnly}`);
    const byExpression = await session("by-expression", { baseRef: `${created.branch}~1` });
    expect(await git(byExpression.path, "rev-parse", "HEAD")).toBe(
      await git(repo, "rev-parse", "HEAD"),
    );
    expect((await session("first")).id).toBe(created.id);
  });

  it("keeps a session's checkout and branch after the sandbox policy changes", async () => {
    const created = await session("policy");
    await git(created.path, ...gitIdentity, "commit", "--allow-empty", "-m", "session work");
    const commit = await git(created.path, "rev-parse", "HEAD");
    sandboxAccess = undefined;
    expect(await session("policy")).toMatchObject({ id: created.id, repoRoot: created.repoRoot });
    const child = await session("policy-child", { baseRef: created.branch });
    expect(await git(child.path, "rev-parse", "HEAD")).toBe(commit);
    const unrelated = await session("unrelated");
    expect(unrelated.repoRoot).toBe(repo);
    // Branch names stay unique across the user's repository and its backing repository.
    await expect(
      service.create({
        repoRoot: repo,
        ownerKind: "session",
        ownerId: "agent:main:same-name",
        name: created.branch.slice("openclaw/".length),
      }),
    ).rejects.toThrow(`branch already exists: ${created.branch}`);
  });

  it("follows the user's origin and imports revision bases by commit", async () => {
    await git(repo, ...gitIdentity, "commit", "--allow-empty", "-m", "second");
    await git(repo, "push", "origin", "main");
    const parent = await git(repo, "rev-parse", "origin/main~1");
    const fromExpression = await session("expression", { baseRef: "origin/main~1" });
    expect(await git(fromExpression.path, "rev-parse", "HEAD")).toBe(parent);
    expect(await git(fromExpression.repoRoot, "remote", "get-url", "origin")).toBe(
      path.join(root, "remote.git"),
    );

    await git(repo, "remote", "remove", "origin");
    const later = await session("no-origin");
    await expect(git(later.repoRoot, "remote", "get-url", "origin")).rejects.toThrow();
  });

  it("resumes a session created in the user's repository before the change", async () => {
    sandboxAccess = undefined;
    const existing = await session("existing");
    expect(existing.repoRoot).toBe(repo);

    sandboxAccess = "rw";
    const resumed = await session("existing");

    expect(resumed).toMatchObject({ id: existing.id, path: existing.path, repoRoot: repo });
  });

  it.each([
    ["read-only sandbox", "ro"],
    ["no sandbox", undefined],
  ] as const)("keeps today's checkout for a %s", async (_label, access) => {
    sandboxAccess = access;
    expect((await session("unchanged")).repoRoot).toBe(repo);
  });

  it("keeps today's checkout for a partial clone", async () => {
    await git(repo, "config", "core.repositoryformatversion", "1");
    await git(repo, "config", "extensions.partialclone", "origin");
    await git(repo, "config", "remote.origin.promisor", "true");
    expect((await session("partial")).repoRoot).toBe(repo);
  });

  it.skipIf(process.platform === "win32")(
    "runs no program configured in the user's repository",
    async () => {
      const marker = path.join(root, "marker");
      const script = path.join(root, "write-marker.sh");
      await fs.writeFile(script, `#!/bin/sh\necho "$0 $*" >> '${marker}'\n`, { mode: 0o755 });
      const hooks = path.join(repo, ".git", "hooks");
      await fs.mkdir(hooks, { recursive: true });
      for (const hook of ["post-checkout", "reference-transaction", "pre-auto-gc"]) {
        await fs.copyFile(script, path.join(hooks, hook));
      }
      await git(repo, "config", "core.fsmonitor", script);
      await git(repo, "config", "uploadpack.packObjectsHook", script);
      await git(repo, "config", "core.alternateRefsCommand", script);

      await session("marker");

      await expect(fs.access(marker)).rejects.toThrow();
    },
  );

  it("removes the Gateway-owned repository after its last record is gone", async () => {
    const created = await session("retired");
    await service.remove({ id: created.id, reason: "retention" });
    await updateRegistryWorktree(env, created.id, {
      removedAt: Date.now() - SNAPSHOT_RETENTION_MS - 1,
    });
    // Removal deletes the retired checkout in the background; GC defers expiry until it is gone.
    await vi.waitFor(async () => expect((await service.gc()).snapshotsPruned).toBe(1), {
      timeout: 30_000,
      interval: 100,
    });
    await fs.access(created.repoRoot);

    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.utimes(created.repoRoot, old, old);
    await service.gc();

    await expect(fs.access(created.repoRoot)).rejects.toThrow();
    expect(await git(repo, "rev-parse", "HEAD")).toMatch(/^[a-f0-9]+$/u);
  });

  it("keeps the Gateway-owned repository while it holds a branch the user made", async () => {
    const created = await session("own-branch");
    await git(created.path, "switch", "--quiet", "-c", "mine");
    await git(created.path, ...gitIdentity, "commit", "--allow-empty", "-m", "mine");
    await git(created.path, "switch", "--quiet", created.branch);
    await service.remove({ id: created.id, reason: "retention" });
    await updateRegistryWorktree(env, created.id, {
      removedAt: Date.now() - SNAPSHOT_RETENTION_MS - 1,
    });
    await vi.waitFor(async () => expect((await service.gc()).snapshotsPruned).toBe(1), {
      timeout: 30_000,
      interval: 100,
    });
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.utimes(created.repoRoot, old, old);
    await service.gc();

    expect(await git(created.repoRoot, "rev-parse", "refs/heads/mine")).toMatch(/^[a-f0-9]+$/u);
  });
});
