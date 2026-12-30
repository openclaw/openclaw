import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import * as gitExec from "../../infra/git-exec.js";
import { addManagedWorktree } from "./checkout.js";
import { detectWorktreeFilesystemBackend } from "./filesystem-backend.js";
import { createCopyWorktreeBackend } from "./filesystem-backend.test-support.js";
import { ManagedWorktreeService } from "./service.js";
import { git, useManagedWorktreeTestRepository } from "./service.test-support.js";
import { useWorktreeStateRoots } from "./state-fixture.test-support.js";
import { listTemplatesAsync } from "./template-registry-async.js";

// mock-isolation: exercise Btrfs selection on every host without native filesystem probes.
vi.mock("./filesystem-backend.js", () => ({ detectWorktreeFilesystemBackend: vi.fn() }));

const initializeRepository = useManagedWorktreeTestRepository();
const tempDirs = useWorktreeStateRoots();
let root: string;
let repo: string;
let env: NodeJS.ProcessEnv;
let backend: ReturnType<typeof createCopyWorktreeBackend>;
let service: ManagedWorktreeService;
beforeEach(async () => {
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_ATTR_NOSYSTEM", "1");
  root = tempDirs.make("openclaw-btrfs-");
  repo = await initializeRepository(root);
  env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") };
  backend = createCopyWorktreeBackend();
  vi.mocked(detectWorktreeFilesystemBackend).mockResolvedValue(backend);
  service = new ManagedWorktreeService({ env, getConfig: () => ({}) });
});
const create = (name: string) => service.create({ repoRoot: repo, name, baseRef: "HEAD" });
const read = (target: string, file: string) => fs.readFile(path.join(target, file), "utf8");

it("keeps cloning when disk admission is slow", async () => {
  const worktreeRoot = path.join(root, "worktrees");
  await fs.mkdir(worktreeRoot);
  let elapsed = 0;
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  const reserved = new Map<string, (number | undefined)[]>();
  for (const name of ["cold", "warm", "still-cloned", "new-commit"]) {
    const content = name === "new-commit" ? "changed source\n".repeat(4_096) : "base\n";
    if (name === "new-commit") {
      await fs.writeFile(path.join(repo, "README.md"), content);
      await git(repo, "commit", "-am", "changed source");
    }
    const destination = path.join(worktreeRoot, name);
    const result = await addManagedWorktree({
      env,
      now: Date.now,
      enabled: true,
      repoRoot: repo,
      commonDir: path.join(repo, ".git"),
      worktreeRoot,
      destination,
      base: "HEAD",
      commitGuard: () => {},
      requireSpace: async (bytes) => {
        reserved.set(name, [...(reserved.get(name) ?? []), bytes]);
        elapsed += 1_000;
      },
    });
    expect(result.code).toBe(0);
    expect(await read(destination, "README.md")).toBe(content);
    expect(await git(destination, "rev-parse", "HEAD")).toBe(await git(repo, "rev-parse", "HEAD"));
  }
  expect(backend.createTemplate).toHaveBeenCalledTimes(1);
  expect(backend.cloneTemplate).toHaveBeenCalledTimes(4);
  expect(reserved.get("new-commit")).not.toContain(undefined);
  const largest = (name: string) => Math.max(...(reserved.get(name) as number[]));
  const sameCommit = largest("still-cloned");
  expect(largest("new-commit")).toBeGreaterThanOrEqual(
    sameCommit + "changed source\n".length * 4_096,
  );
});

it("keeps cloning after a slow snapshot and advances private clones to changed commits", async () => {
  let elapsed = 0;
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  const clone = createCopyWorktreeBackend().cloneTemplate;
  const clonedMtimes = new Map<string, number>();
  vi.mocked(backend.cloneTemplate).mockImplementation(async (...args) => {
    await clone(...args);
    clonedMtimes.set(args[1], (await fs.stat(path.join(args[1], "unchanged.txt"))).mtimeMs);
    elapsed += 1_000;
  });
  await fs.writeFile(path.join(repo, "unchanged.txt"), "unchanged\n");
  await git(repo, "add", "unchanged.txt");
  await git(repo, "commit", "-m", "stable file");
  await fs.writeFile(path.join(repo, "private.txt"), "untracked source only\n");
  const createSourceOnly = (name: string) =>
    service.create({ repoRoot: repo, name, baseRef: "HEAD", provisionIgnoredFiles: false });
  for (const name of ["cold", "warm", "still-cloned"]) {
    const created = await createSourceOnly(name);
    expect(await read(created.path, "README.md")).toBe("base\n");
    expect(await git(created.path, "status", "--porcelain")).toBe("");
  }
  const original = (await listTemplatesAsync(env))[0]!;
  const addedPath = "[literal] file.txt";
  const hooks = path.join(root, "hooks");
  const hookMarker = path.join(root, "hook-ran");
  const hookCommand = `printf ran >> '${hookMarker.replaceAll("'", "'\\''")}'`;
  await fs.mkdir(hooks);
  await fs.writeFile(path.join(hooks, "post-index-change"), `#!/bin/sh\n${hookCommand}\n`, {
    mode: 0o755,
  });
  await git(repo, "config", "core.hooksPath", hooks);
  await git(repo, "config", "hook.index-marker.event", "post-index-change");
  await git(repo, "config", "hook.index-marker.command", hookCommand);
  using commands = vi.spyOn(gitExec, "executeGitCommand");
  for (const name of ["commit-b", "commit-c"]) {
    await fs.writeFile(path.join(repo, "README.md"), `${name}\n`);
    if (name === "commit-b") {
      await fs.writeFile(path.join(repo, addedPath), "new file\n");
      await git(repo, "--literal-pathspecs", "add", "--", addedPath);
    } else {
      await git(repo, "--literal-pathspecs", "rm", "--", addedPath);
    }
    await git(repo, "commit", "-am", name);
    const commit = await git(repo, "rev-parse", "HEAD");
    await fs.rm(hookMarker, { force: true });
    commands.mockClear();
    const next = await createSourceOnly(name);
    await expect(fs.access(hookMarker)).rejects.toMatchObject({ code: "ENOENT" });
    expect(commands.mock.calls.filter(([, args]) => args.includes("read-tree"))).toHaveLength(0);
    expect(await read(next.path, "README.md")).toBe(`${name}\n`);
    if (name === "commit-b") {
      expect(await read(next.path, addedPath)).toBe("new file\n");
    } else {
      await expect(fs.access(path.join(next.path, addedPath))).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
    expect(await git(next.path, "rev-parse", "HEAD")).toBe(commit);
    expect(await git(next.path, "write-tree")).toBe(
      await git(repo, "rev-parse", `${commit}^{tree}`),
    );
    expect(await git(next.path, "status", "--porcelain")).toBe("");
    await expect(fs.access(path.join(next.path, "private.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const kept = await fs.stat(path.join(next.path, "unchanged.txt"));
    expect(kept.mtimeMs).toBe(clonedMtimes.get(next.path));
  }
  const unchanged = expect.objectContaining({
    id: original.id,
    sourceCommit: original.sourceCommit,
    contentKey: original.contentKey,
    status: "ready",
  });
  expect(await listTemplatesAsync(env)).toEqual([unchanged]);
  expect(await git(original.path, "rev-parse", "HEAD")).toBe(original.sourceCommit);
  expect(await git(original.path, "status", "--porcelain")).toBe("");
  expect(await read(original.path, "README.md")).toBe("base\n");
  expect.soft(backend.createTemplate).toHaveBeenCalledTimes(1);
  expect.soft(backend.cloneTemplate).toHaveBeenCalledTimes(5);

  await fs.writeFile(path.join(repo, "README.md"), "interrupted clone\n");
  await git(repo, "commit", "-am", "interrupted clone");
  vi.mocked(backend.cloneTemplate).mockImplementationOnce(async (...args) => {
    await clone(...args);
    throw new Error("clone settled after interruption, before Git marker replacement");
  });
  const fallback = await createSourceOnly("interrupted");
  expect(await read(fallback.path, "README.md")).toBe("interrupted clone\n");
  expect(await git(fallback.path, "status", "--porcelain")).toBe("");
  expect(await listTemplatesAsync(env)).toEqual([unchanged]);
  expect(await git(original.path, "rev-parse", "HEAD")).toBe(original.sourceCommit);
  expect(await git(original.path, "status", "--porcelain")).toBe("");
});

it.each([".gitattributes", "nested/.gitattributes"])(
  "rebuilds unchanged blobs when %s changes checkout attributes",
  async (attributes) => {
    await fs.mkdir(path.join(repo, "nested"));
    await fs.writeFile(path.join(repo, "nested", "file.txt"), "line\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "text fixture");
    const first = await create("before");
    await fs.writeFile(path.join(repo, attributes), "*.txt text eol=crlf\n");
    await git(repo, "add", attributes);
    await git(repo, "commit", "-m", "checkout attributes");
    const next = await create("after");
    expect(await read(first.path, "nested/file.txt")).toBe("line\n");
    expect(await read(next.path, "nested/file.txt")).toBe("line\r\n");
    expect(await git(next.path, "status", "--porcelain")).toBe("");
    expect(backend.createTemplate).toHaveBeenCalledTimes(2);
  },
);

it("retires a template generation whose build fails, row and files together", async () => {
  let partial: string | undefined;
  vi.mocked(backend.createTemplate).mockImplementationOnce(async (destination) => {
    partial = destination;
    await fs.mkdir(destination);
    await fs.writeFile(path.join(destination, "partial.txt"), "partial\n");
    throw new Error("synthetic template build failure");
  });

  await create("failed-build").catch(() => undefined);

  expect(partial).toBeDefined();
  await expect(fs.access(partial!)).rejects.toMatchObject({ code: "ENOENT" });
  expect((await listTemplatesAsync(env)).filter((row) => row.status === "preparing")).toEqual([]);
});
