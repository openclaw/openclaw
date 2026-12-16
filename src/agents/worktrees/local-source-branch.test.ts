import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { getRuntimeConfig } from "../../config/config.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { ensureSandboxContainer, execContainer } from "../sandbox/docker.js";
import { scheduleSandboxPrune } from "../sandbox/prune.js";
import { useInProcessWorktreeCapacityTransport } from "./capacity.test-support.js";
import { git, gitIdentity } from "./git-fixture.test-support.js";
import {
  publishSessionWorktreeBranchCopy,
  retireSessionWorktreeBranchCopy,
} from "./local-source-branch.js";
import { collectOrphanWorktreeBranches } from "./orphan-branches.js";
import { ManagedWorktreeService } from "./service.js";
import { useManagedWorktreeTestRepository } from "./service.test-support.js";
import type { ManagedWorktreeRecord } from "./types.js";

// The container engine is replaced by a host shell in the mounted directory; the rest is real.
vi.mock("../sandbox/docker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sandbox/docker.js")>()),
  ensureSandboxContainer: vi.fn(),
  execContainer: vi.fn(),
}));
vi.mock("../sandbox/prune.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sandbox/prune.js")>()),
  scheduleSandboxPrune: vi.fn(),
}));
vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  getRuntimeConfig: vi.fn(),
}));

const exec = promisify(execFile);

describe.skipIf(process.platform === "win32")("session branch copies", () => {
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
  let record: ManagedWorktreeRecord;
  let mounted: string | undefined;
  const cfg = {
    agents: {
      entries: {
        main: { workspace: "", sandbox: { mode: "all" as const, workspaceAccess: "rw" as const } },
      },
    },
  };
  const publish = () =>
    publishSessionWorktreeBranchCopy(record.id, captureOpenClawStateWorkerContext());
  const visible = () => git(repo, "rev-parse", "-q", "--verify", `refs/heads/${record.branch}`);
  // Final retirement runs after the backing branch is gone, as ordinary removal leaves it.
  const retire = async () => {
    await git(record.repoRoot, "update-ref", "-d", `refs/heads/${record.branch}`);
    await retireSessionWorktreeBranchCopy(record);
  };
  const commit = async (cwd: string, message: string) => {
    await git(cwd, ...gitIdentity, "commit", "--allow-empty", "-m", message);
    return await git(cwd, "rev-parse", "HEAD");
  };

  beforeEach(async () => {
    useInProcessWorktreeCapacityTransport();
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    root = await fs.realpath(tempDirs.make("openclaw-worktree-branch-copy-"));
    repo = await initializeRepository(root);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    cfg.agents.entries.main.workspace = root;
    vi.mocked(getRuntimeConfig).mockReturnValue(cfg as never);
    record = await new ManagedWorktreeService({ getConfig: () => cfg }).create({
      repoRoot: repo,
      ownerKind: "session",
      ownerId: "agent:main:copy",
    });
    mounted = undefined;
    vi.clearAllMocks();
    vi.mocked(ensureSandboxContainer).mockImplementation(async (params) => {
      mounted = params.workspaceDir;
      return { containerId: "c".repeat(64), containerName: "openclaw-branch-copy" } as never;
    });
    vi.mocked(execContainer).mockImplementation(async (_engine, args, opts) => {
      if (args[0] === "kill") {
        return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) } as never;
      }
      // args: exec -i --workdir <dir> <container> /bin/sh -c <script> sh ...
      const child = exec("sh", ["-c", args[7]!, ...args.slice(8)], { cwd: mounted });
      child.child.stdin?.end(opts?.input);
      return await child.then(
        ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
        (error: unknown) => {
          const failed = error as { code?: number; stderr?: string };
          return { code: failed.code ?? 1, stdout: "", stderr: failed.stderr ?? "" };
        },
      );
    });
  });

  it("shows the session branch in the user's repository after each turn", async () => {
    const first = await commit(record.path, "first");
    await publish();
    expect(await visible()).toBe(first);
    const [params] = vi.mocked(ensureSandboxContainer).mock.calls[0]!;
    const gitDir = path.join(repo, ".git");
    expect(params).toMatchObject({ workspaceDir: gitDir, agentWorkspaceDir: gitDir });
    expect(params.cfg.docker).toMatchObject({ network: "none", env: {}, binds: undefined });
    expect(execContainer).toHaveBeenLastCalledWith(expect.anything(), ["kill", "c".repeat(64)], {
      allowFailure: true,
    });
    expect(scheduleSandboxPrune).toHaveBeenCalled();

    const second = await commit(record.path, "second");
    await publish();
    expect(await visible()).toBe(second);
    await publish();
    expect(ensureSandboxContainer).toHaveBeenCalledTimes(2);
  });

  it("keeps a branch copy the user moved", async () => {
    const first = await commit(record.path, "first");
    await publish();
    const users = await git(
      repo,
      ...gitIdentity,
      "commit-tree",
      `${first}^{tree}`,
      "-p",
      first,
      "-m",
      "user",
    );
    await git(repo, "update-ref", `refs/heads/${record.branch}`, users);

    await commit(record.path, "second");
    await publish();
    expect(await visible()).toBe(users);

    await retire();
    expect(await visible()).toBe(users);
    // The changed copy stays out of later orphan cleanup in the user's repository.
    await expect(
      collectOrphanWorktreeBranches({ env: process.env, repoRoot: repo, commitGuard: () => {} }),
    ).resolves.toMatchObject({
      branches: [{ branch: record.branch, outcome: "preserved" }],
    });
    expect(await visible()).toBe(users);
  });

  it("keeps a branch copy the user rewound", async () => {
    const first = await commit(record.path, "first");
    await publish();
    const base = await git(repo, "rev-parse", `${first}^`);
    await git(repo, "update-ref", `refs/heads/${record.branch}`, base);

    await commit(record.path, "second");
    await publish();
    expect(await visible()).toBe(base);
  });

  it("never follows a branch copy the user made symbolic", async () => {
    const first = await commit(record.path, "first");
    await publish();
    const main = await git(repo, "rev-parse", "HEAD");
    await git(repo, "branch", "--quiet", "other", first);
    await git(repo, "symbolic-ref", `refs/heads/${record.branch}`, "refs/heads/other");

    await commit(record.path, "second");
    await publish();
    await retire();
    expect(await git(repo, "rev-parse", "refs/heads/other")).toBe(first);
    expect(await git(repo, "symbolic-ref", `refs/heads/${record.branch}`)).toBe("refs/heads/other");
    expect(await git(repo, "rev-parse", "HEAD")).toBe(main);
  });

  it("deletes the copy at final retirement while it names the published commit", async () => {
    await commit(record.path, "first");
    await publish();
    await retireSessionWorktreeBranchCopy(record);
    expect(await visible()).toBeTruthy();

    await retire();
    await expect(visible()).rejects.toThrow();
  });

  it("never moves or deletes a branch the user checked out", async () => {
    const first = await commit(record.path, "first");
    await publish();
    await git(repo, "switch", "--quiet", record.branch);
    await commit(record.path, "second");
    await publish();
    expect(await visible()).toBe(first);

    await retire();
    expect(await visible()).toBe(first);
  });

  it("never moves a branch an interrupted rebase occupies", async () => {
    const first = await commit(record.path, "first");
    await publish();
    // As `git rebase` leaves it when it stops: HEAD detached, the branch named in rebase-merge.
    await git(repo, "switch", "--quiet", "--detach", first);
    await fs.mkdir(path.join(repo, ".git", "rebase-merge"));
    await fs.writeFile(
      path.join(repo, ".git", "rebase-merge", "head-name"),
      `refs/heads/${record.branch}\n`,
    );
    await commit(record.path, "second");
    await publish();
    expect(await visible()).toBe(first);
  });

  it("keeps the copy out of the user's repository's orphan cleanup", async () => {
    const first = await commit(record.path, "first");
    await publish();
    const cleanup = await collectOrphanWorktreeBranches({
      env: process.env,
      repoRoot: repo,
      commitGuard: () => {},
    });
    expect(cleanup.branches).toEqual([
      expect.objectContaining({ branch: record.branch, outcome: "preserved" }),
    ]);
    expect(await visible()).toBe(first);
  });

  it("leaves the user's repository alone without a local container sandbox", async () => {
    await commit(record.path, "first");
    vi.mocked(getRuntimeConfig).mockReturnValue({
      agents: { entries: { main: { workspace: root } } },
    } as never);
    await publish();
    expect(ensureSandboxContainer).not.toHaveBeenCalled();
    await expect(visible()).rejects.toThrow();
  });
});
