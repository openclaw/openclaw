import { execFile } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { createWarnLogCapture } from "../../logging/test-helpers/warn-log-capture.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../../state/openclaw-state-db.js";
import { InvalidWorktreeBaseRefError } from "./base-ref.js";
import { readRepositoryBranches } from "./branches.runtime.js";
import {
  createWorktreeCapacityStatfs,
  useInProcessWorktreeCapacityTransport,
} from "./capacity.test-support.js";
import { createWorktreeBranchGitFixture, git } from "./git-fixture.test-support.js";
import { ManagedWorktreeService } from "./service.js";

const execFileAsync = promisify(execFile);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("ManagedWorktreeService branch discovery", () => {
  let root: string;
  let repo: string;
  let createRemote: (mainCommit?: string) => Promise<string>;
  let createChildCommit: (tree?: string, message?: string) => Promise<string>;
  let service: ManagedWorktreeService;

  beforeEach(async () => {
    root = tempDirs.make("openclaw-worktree-branches-", await fs.realpath(os.tmpdir()));
    // Keep inherited command-line config out of the repository fixtures.
    vi.stubEnv("GIT_CONFIG_PARAMETERS", undefined);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(root, "global.gitconfig"));
    ({ repo, createRemote, createChildCommit } = await createWorktreeBranchGitFixture(root));
    setRuntimeConfigSnapshot({});
    service = new ManagedWorktreeService({
      env: { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    vi.unstubAllEnvs();
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    clearRuntimeConfigSnapshot();
    await fs.rm(root, { recursive: true, force: true });
  });

  it.each([false, true])(
    "starts explicit and default branch bases at origin's tip, not a stale local branch (offline: %s)",
    async (offline) => {
      const localHead = await git(repo, "rev-parse", "HEAD");
      const remoteHead = await createChildCommit();
      const remote = await createRemote();
      await git(repo, "fetch", "origin");
      await git(repo, "remote", "set-head", "origin", "-a");
      // Origin moves on; nothing advances the local main branch.
      await git(remote, "update-ref", "refs/heads/main", remoteHead, localHead);
      if (offline) {
        // An earlier refresh fetched the tip, but origin is unreachable now.
        await git(repo, "fetch", "origin");
        await git(repo, "remote", "set-url", "origin", path.join(root, "unavailable.git"));
      }
      const logs = createWarnLogCapture("worktree-base-fetch");
      try {
        for (const baseRef of ["main", "origin/main", undefined]) {
          const created = await service.create({
            repoRoot: repo,
            name: `base-${baseRef?.replace("/", "-") ?? "default"}`,
            baseRef,
          });
          expect(created.baseRef).toBe(baseRef ?? "origin/main");
          expect(await git(created.path, "rev-parse", "HEAD"), baseRef).toBe(remoteHead);
        }
        expect(await git(repo, "rev-parse", "main")).toBe(localHead);
        if (offline) {
          const warning = await logs.findText("worktree base origin/main");
          expect(warning).toContain("fetch failed");
          expect(warning).toContain("unavailable.git");
        }
      } finally {
        logs.cleanup();
      }
    },
  );

  it("discovers a renamed remote default without substituting local HEAD", async () => {
    useInProcessWorktreeCapacityTransport();
    const disk = fsSync.statfsSync(root);
    vi.spyOn(fsSync, "statfsSync").mockReturnValue(
      createWorktreeCapacityStatfs(disk, 100 * 1024 ** 3),
    );
    const remote = await createRemote();
    await git(repo, "fetch", "origin");
    await git(repo, "remote", "set-head", "origin", "-a");
    const localHead = await git(repo, "rev-parse", "HEAD");
    await git(remote, "branch", "-m", "main", "next");
    await git(repo, "config", "fetch.prune", "true");
    await git(repo, "config", "remote.origin.followRemoteHEAD", "never");

    await expect(
      service.create({ repoRoot: repo, name: "explicit-base", baseRef: "origin/missing" }),
    ).rejects.toThrow(InvalidWorktreeBaseRefError);
    const created = await service.create({ repoRoot: repo, name: "default-base" });

    expect(created.baseRef).toBe("origin/next");
    expect(await git(created.path, "rev-parse", "HEAD")).toBe(localHead);
    expect(await git(repo, "symbolic-ref", "refs/remotes/origin/HEAD")).toBe(
      "refs/remotes/origin/next",
    );
    expect(await git(repo, "branch", "--list", "openclaw/explicit-base")).toBe("");
    expect(await service.listRegistryRecords()).toEqual([created]);
  });

  it("warns when the fetched default commit is more than seven days old", async () => {
    const timestamp = Math.floor(Date.now() / 1000) - 8 * 86_400;
    const date = new Date(timestamp * 1000).toISOString();
    await execFileAsync(
      "git",
      ["-C", repo, "commit", "--allow-empty", "-m", "old default fixture"],
      {
        env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      },
    );
    await createRemote();
    service = new ManagedWorktreeService({
      env: { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") },
    });
    const logs = createWarnLogCapture("worktree-base-age");
    try {
      await service.create({ repoRoot: repo, name: "old-default" });
      const warning = await logs.findText("worktree base origin/main");
      expect(warning).toContain("commit age 8.0 days; fetch succeeded");
      expect(warning).toContain("base is older than 7 days");
    } finally {
      logs.cleanup();
    }
  });

  it("reports Git, plain-directory, and unavailable repository status", async () => {
    const nested = path.join(repo, "packages", "app");
    await fs.mkdir(nested, { recursive: true });
    await expect(
      service.listRepositoryBranches(nested, { includeRepositoryStatus: true }),
    ).resolves.toMatchObject({ repositoryStatus: "git" });

    const plain = path.join(root, "plain");
    await fs.mkdir(plain);
    await expect(
      service.listRepositoryBranches(plain, { includeRepositoryStatus: true }),
    ).resolves.toEqual({ branches: [], repositoryStatus: "not_git" });
    await expect(service.listRepositoryBranches(plain)).rejects.toThrow("not a git checkout");

    const malformed = path.join(root, "malformed");
    await fs.mkdir(malformed);
    await fs.writeFile(path.join(malformed, ".git"), "not a gitdir pointer\n");
    await expect(
      service.listRepositoryBranches(malformed, { includeRepositoryStatus: true }),
    ).resolves.toEqual({ branches: [], repositoryStatus: "unavailable" });
    await expect(
      service.listRepositoryBranches(path.join(root, "missing"), {
        includeRepositoryStatus: true,
      }),
    ).resolves.toEqual({ branches: [], repositoryStatus: "unavailable" });

    const unborn = path.join(root, "unborn");
    await fs.mkdir(unborn);
    await git(unborn, "init", "-b", "main", `--template=${path.join(root, "git-template")}`);
    await expect(
      service.listRepositoryBranches(unborn, { includeRepositoryStatus: true }),
    ).resolves.toEqual({ branches: [], repositoryStatus: "not_git" });
    await expect(service.listRepositoryBranches(unborn)).rejects.toThrow(
      "Create an initial commit, then retry.",
    );
    await expect(service.create({ repoRoot: unborn, name: "requires-commit" })).rejects.toThrow(
      "Create an initial commit, then retry.",
    );

    for (const ref of ["broken-ref\n", `${"a".repeat(40)}\n`]) {
      await fs.writeFile(path.join(unborn, ".git", "refs", "heads", "main"), ref);
      await expect(
        service.listRepositoryBranches(unborn, { includeRepositoryStatus: true }),
      ).resolves.toEqual({ branches: [], repositoryStatus: "unavailable" });
    }
  });

  it.skipIf(process.platform !== "win32")(
    "lists branches when Windows Git emits MSYS paths and preserves HEAD^{commit}",
    async () => {
      const result = await service.listRepositoryBranches(repo);

      expect(result.headBranch).toBe("main");
      expect(result.branches).toContainEqual({ name: "main", kind: "local" });
    },
  );

  it.each([false, true])(
    "reads the selected linked checkout's HEAD (detached: %s)",
    async (detached) => {
      const linked = path.join(root, "linked");
      await git(repo, "worktree", "add", "-b", "selected-work", linked, "HEAD");
      if (detached) {
        await git(linked, "switch", "--detach");
      }
      const nested = path.join(linked, "packages", "app");
      await fs.mkdir(nested, { recursive: true });

      for (const includeRepositoryStatus of [false, true]) {
        const result = await service.listRepositoryBranches(nested, { includeRepositoryStatus });
        expect(result.headBranch).toBe(detached ? undefined : "selected-work");
        expect(result.branches).toContainEqual({ name: "main", kind: "local" });
        expect(result.branches).toContainEqual({ name: "selected-work", kind: "local" });
      }
    },
  );

  it("observes loose, packed, tag, and HEAD changes during discovery", async () => {
    const linked = path.join(root, "linked");
    await git(repo, "worktree", "add", "-b", "tasks/selected", linked, "HEAD");
    const first = await readRepositoryBranches(linked);
    expect(first.headBranch).toBe("tasks/selected");

    await git(repo, "branch", "tasks/added");
    expect((await readRepositoryBranches(linked)).branches).toContainEqual({
      name: "tasks/added",
      kind: "local",
    });
    await git(repo, "pack-refs", "--all", "--prune");
    await git(repo, "branch", "-d", "tasks/added");
    expect((await readRepositoryBranches(linked)).branches).not.toContainEqual({
      name: "tasks/added",
      kind: "local",
    });
    await git(repo, "tag", "tasks/selected");
    expect((await readRepositoryBranches(linked)).headBranch).toBe("heads/tasks/selected");
    await git(linked, "switch", "--detach");
    expect((await readRepositoryBranches(linked)).headBranch).toBeUndefined();
    expect((await readRepositoryBranches(repo)).headBranch).toBe("main");

    const commit = await git(repo, "rev-parse", "HEAD");
    const refs = path.join(repo, ".git", "refs", "heads", "fleet");
    await fs.mkdir(refs);
    await Promise.all(
      Array.from({ length: 810 }, (_, index) =>
        fs.writeFile(path.join(refs, String(index).padStart(4, "0")), `${commit}\n`),
      ),
    );
    expect((await readRepositoryBranches(repo)).branches).toContainEqual({
      name: "fleet/0000",
      kind: "local",
    });
    await fs.unlink(path.join(refs, "0000"));
    expect((await readRepositoryBranches(repo)).branches).not.toContainEqual({
      name: "fleet/0000",
      kind: "local",
    });
  });

  it("discovers branches with more than 1,024 pack metadata files", async () => {
    const packs = path.join(repo, ".git", "objects", "pack");
    await fs.mkdir(packs, { recursive: true });
    // Git ignores keep markers during discovery.
    await Promise.all(
      Array.from({ length: 1_100 }, (_, index) =>
        fs.writeFile(path.join(packs, `pack-${index}.keep`), "synthetic keep marker\n"),
      ),
    );
    expect((await readRepositoryBranches(repo)).headBranch).toBe("main");
    await git(repo, "branch", "new-branch");
    expect((await readRepositoryBranches(repo)).branches).toContainEqual({
      name: "new-branch",
      kind: "local",
    });
  });

  it.each(["missing loose", "corrupt loose", "missing pack", "missing index", "corrupt pack"])(
    "rejects a %s HEAD object when branch suggestions refresh",
    async (damage) => {
      const head = await git(repo, "rev-parse", "HEAD");
      let object = path.join(repo, ".git", "objects", head.slice(0, 2), head.slice(2));
      if (!damage.endsWith("loose")) {
        await git(repo, "gc", "--prune=now");
        const packs = path.join(repo, ".git", "objects", "pack");
        const suffix = damage === "missing index" ? ".idx" : ".pack";
        object = path.join(
          packs,
          (await fs.readdir(packs)).find((name) => name.endsWith(suffix))!,
        );
      }
      if (damage.startsWith("corrupt")) {
        await fs.chmod(object, 0o600);
      }
      expect((await readRepositoryBranches(repo)).headBranch).toBe("main");
      if (damage.startsWith("missing")) {
        await fs.unlink(object);
      } else {
        await fs.writeFile(object, Buffer.alloc((await fs.stat(object)).size));
      }

      await expect(
        readRepositoryBranches(repo, { includeRepositoryStatus: true }),
      ).resolves.toEqual({
        branches: [],
        repositoryStatus: "unavailable",
      });
      await expect(readRepositoryBranches(repo)).rejects.toThrow("Git metadata is unavailable");
    },
  );

  it.each(["global", "worktree", "included", "environment", "relative", "parameters"])(
    "observes changed %s config on branch suggestion refresh",
    async (source) => {
      let config = path.join(root, "global.gitconfig");
      if (source === "worktree") {
        await git(repo, "config", "extensions.worktreeConfig", "true");
        config = path.join(repo, ".git", "config.worktree");
      } else if (source === "included") {
        config = path.join(root, "included.gitconfig");
        await git(repo, "config", "include.path", config);
      } else if (source === "relative") {
        config = path.join(repo, "global.gitconfig");
        vi.stubEnv("GIT_CONFIG_GLOBAL", "global.gitconfig");
      } else if (source === "parameters") {
        config = path.join(root, "included.gitconfig");
        vi.stubEnv("GIT_CONFIG_PARAMETERS", `'include.path=${config}'`);
      }
      const readBranches =
        source === "environment"
          ? service.listRepositoryBranches.bind(service)
          : readRepositoryBranches;
      expect((await readBranches(repo)).headBranch).toBe("main");
      if (source === "environment") {
        config = path.join(root, "redirected.gitconfig");
        vi.stubEnv("GIT_CONFIG_GLOBAL", config);
      }
      await fs.writeFile(config, "[malformed\n");
      expect(await readBranches(repo, { includeRepositoryStatus: true })).toEqual({
        branches: [],
        repositoryStatus: "unavailable",
      });
    },
  );

  it("supports tag HEADs and alternate object storage through native Git refresh", async () => {
    const head = await git(repo, "rev-parse", "HEAD");
    await git(repo, "tag", "-a", "tag-head", "-m", "tagged commit");
    const tag = await git(repo, "rev-parse", "tag-head");
    const alternate = path.join(root, "alternate");
    await git(root, "clone", "--shared", "--no-checkout", repo, alternate);
    await fs.writeFile(path.join(repo, ".git", "HEAD"), `${tag}\n`);
    for (const checkout of [repo, alternate]) {
      expect(
        (await readRepositoryBranches(checkout, { includeRepositoryStatus: true }))
          .repositoryStatus,
      ).toBe("git");
    }
    await fs.unlink(path.join(repo, ".git", "objects", head.slice(0, 2), head.slice(2)));
    for (const checkout of [repo, alternate]) {
      expect(await readRepositoryBranches(checkout, { includeRepositoryStatus: true })).toEqual({
        branches: [],
        repositoryStatus: "unavailable",
      });
    }
  });

  it("keeps large repositories usable with bounded suggestions and an explicit unlisted base", async () => {
    const commit = await git(repo, "rev-parse", "HEAD");
    const refs = [
      ...["refs/heads", "refs/remotes/origin"].flatMap((prefix) =>
        Array.from(
          { length: 3_000 },
          (_, index) => `${prefix}/overflow-${String(index).padStart(80, "0")}`,
        ),
      ),
      "refs/remotes/origin/z-default",
    ].toSorted();
    await fs.writeFile(
      path.join(repo, ".git", "packed-refs"),
      "# pack-refs with: peeled fully-peeled sorted\n" +
        refs.map((ref) => `${commit} ${ref}`).join("\n") +
        "\n",
    );

    await git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/z-default");
    await git(repo, "switch", "-c", "z-current");
    const inventory = await execFileAsync("git", [
      "-C",
      repo,
      "for-each-ref",
      "--format=%(refname)",
      "refs/remotes",
    ]);
    expect(Buffer.byteLength(inventory.stdout)).toBeGreaterThan(256 * 1024);

    const result = await service.listRepositoryBranches(repo, { includeRepositoryStatus: true });
    expect(result.repositoryStatus).toBe("git");
    expect(result.branches.length).toBeLessThanOrEqual(202);
    expect(result.defaultBranch).toBe("origin/z-default");
    expect(result.headBranch).toBe("z-current");
    expect(result.branches).toEqual([
      { name: "origin/z-default", kind: "remote" },
      { name: "z-current", kind: "local" },
      { name: "main", kind: "local" },
      ...Array.from({ length: 99 }, (_, index) => ({
        name: `overflow-${String(index).padStart(80, "0")}`,
        kind: "local",
      })),
    ]);
    const baseRef = `origin/overflow-${String(2_999).padStart(80, "0")}`;
    expect(result.branches.some((branch) => branch.name === baseRef)).toBe(false);
    const worktree = await service.create({ repoRoot: repo, name: "unlisted-base", baseRef });
    expect(await git(worktree.path, "rev-parse", "HEAD")).toBe(commit);
    await expect(
      service.create({ repoRoot: repo, name: "invalid-base", baseRef: "missing-branch" }),
    ).rejects.toThrow(/base ref|resolve|revision/i);
  });

  it.each([
    { label: "fits the original byte guard", segments: 161, width: 8, available: true },
    { label: "exceeds the original byte guard", segments: 400, width: 3, available: false },
  ])(
    "retains Git availability when the bounded inventory $label",
    async ({ segments, width, available }) => {
      const commit = await git(repo, "rev-parse", "HEAD");
      const prefix = "segment/".repeat(segments);
      const names = Array.from(
        { length: 100 },
        (_, index) => `${prefix}${String(index).padStart(width, "0")}`,
      );
      const refs = names.map((name) => `${commit} refs/remotes/origin/${name}`);
      await fs.writeFile(path.join(repo, ".git", "packed-refs"), `${refs.join("\n")}\n`);
      if (available) {
        // Combined-probe metadata must not shrink the original fallback's byte budget.
        for (const [format, bytes] of [
          ["%(refname)%00%(refname:short)", 262_100],
          ["%(refname)%00%(refname:short)%00%(symref)%00%(HEAD)", 262_400],
        ] as const) {
          const result = await execFileAsync("git", [
            "-C",
            repo,
            "for-each-ref",
            `--format=${format}`,
            "refs/remotes/",
          ]);
          expect(Buffer.byteLength(result.stdout)).toBe(bytes);
        }
      }
      await expect(
        service.listRepositoryBranches(repo, { includeRepositoryStatus: true }),
      ).resolves.toEqual({
        repositoryStatus: "git",
        ...(available ? {} : { branchesUnavailable: true }),
        branches: [
          { name: "main", kind: "local" },
          ...(available ? names.map((name) => ({ name: `origin/${name}`, kind: "remote" })) : []),
        ],
        headBranch: "main",
      });
    },
  );

  it.each(["local", "current", "default", "remote"] as const)(
    "keeps ambiguous %s branch suggestions usable even when Git warnings are disabled",
    async (selection) => {
      const initial = await git(repo, "rev-parse", "HEAD");
      const commit = await createChildCommit("HEAD^{tree}", "branch target");
      const remote = selection === "remote";
      const ref = remote ? "refs/remotes/origin/z-selected" : "refs/heads/z-selected";
      await git(repo, "config", "core.warnAmbiguousRefs", "false");
      await git(repo, "tag", remote ? "origin/z-selected" : "z-selected");
      await git(repo, "update-ref", ref, commit);
      if (selection !== "local") {
        const fillers = ["refs/heads", "refs/remotes/origin"].flatMap((prefix) =>
          Array.from(
            { length: 150 },
            (_, index) => `${initial} ${prefix}/filler-${String(index).padStart(3, "0")}`,
          ),
        );
        await fs.writeFile(path.join(repo, ".git", "packed-refs"), `${fillers.join("\n")}\n`);
      }
      if (selection === "current") {
        await git(repo, "symbolic-ref", "HEAD", ref);
      }
      if (selection === "default" || remote) {
        await git(repo, "update-ref", "refs/remotes/origin/z-selected", commit);
        await git(
          repo,
          "symbolic-ref",
          "refs/remotes/origin/HEAD",
          "refs/remotes/origin/z-selected",
        );
      }

      const result = await service.listRepositoryBranches(repo, { includeRepositoryStatus: true });
      const expected = remote ? "remotes/origin/z-selected" : "heads/z-selected";
      expect(result.branches).toContainEqual({ name: expected, kind: remote ? "remote" : "local" });
      expect(result.branches.length).toBeLessThanOrEqual(202);
      if (selection === "current") {
        expect(result.headBranch).toBe(expected);
      }
      if (selection === "default" || remote) {
        expect(result.defaultBranch).toBe(expected);
      }
      const created = await service.create({
        repoRoot: repo,
        name: "disambiguated",
        baseRef: expected,
      });
      expect(await git(created.path, "rev-parse", "HEAD")).toBe(commit);
    },
  );
});
