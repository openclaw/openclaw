import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { requireGit } from "../../agents/worktrees/git.js";
import { deleteRegistryWorktree, insertRegistryWorktree } from "../../agents/worktrees/registry.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { gitNullConfigPath } from "../../infra/git-exec.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseByPathAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { withLocalWorkspaceProjection } from "./local-workspace-projection.js";
import { withLocalWorkspaceStore } from "./local-workspace-store.js";
import { readLocalWorkspaceProjection } from "./local-workspace-store.test-support.js";
import type { LocalWorkspaceOwner } from "./local-workspace-types.js";

export const git = (cwd: string, ...args: string[]) => requireGit(cwd, args);
export const readText = (directory: string, ...parts: string[]) =>
  fs.readFile(path.join(directory, ...parts), "utf8");
export const writeText = (directory: string, relative: string, data: string) =>
  fs.writeFile(path.join(directory, relative), data);
export async function expectText(directory: string, relative: string, expected: string) {
  expect(await readText(directory, relative)).toBe(expected);
}

export function useLocalWorkspaceProjectionFixture(
  suite: "conflict" | { assertCurrent: () => void; cleanup: () => Promise<void> },
) {
  const prefix =
    suite === "conflict" ? "openclaw-local-projection-conflict-" : "openclaw-local-projection-";
  let root: string;
  let stateRoot: string;
  let owner: LocalWorkspaceOwner;
  const suiteDirs = useAutoCleanupTempDirTracker((cleanup) =>
    afterAll(async () => {
      await closeOpenClawAgentDatabasesAsync();
      await closeOpenClawStateDatabaseAsync();
      cleanup();
    }),
  );
  beforeAll(() => {
    stateRoot = suiteDirs.make(`${prefix}state-`);
    openOpenClawStateDatabase({ env: { ...process.env, OPENCLAW_STATE_DIR: stateRoot } });
  });

  async function setup() {
    const temp = suite === "conflict" ? os.tmpdir() : await fs.realpath(os.tmpdir());
    root = await fs.mkdtemp(path.join(temp, prefix));
    vi.stubEnv("OPENCLAW_STATE_DIR", stateRoot);
    vi.stubEnv("GIT_CONFIG_GLOBAL", gitNullConfigPath());
    vi.stubEnv("GIT_CONFIG_SYSTEM", gitNullConfigPath());
    setRuntimeConfigSnapshot({});
    const repo = path.join(root, "source");
    const canonical = path.join(root, "canonical");
    await fs.mkdir(repo);
    await git(repo, "init", "--quiet", "-b", "main");
    await git(repo, "config", "user.name", "Test");
    await git(repo, "config", "user.email", "test@example.invalid");
    await writeText(repo, "source.txt", "original\n");
    if (suite === "conflict") {
      await writeText(repo, "other.txt", "original other\n");
      await fs.mkdir(path.join(repo, "sub"));
      await writeText(repo, "sub/handover.md", "initial handover\n");
    }
    await writeText(repo, ".gitignore", ".env.local\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "--quiet", "-m", "base");
    await git(repo, "worktree", "add", "--quiet", "-b", "openclaw/guest", canonical);
    if (suite === "conflict") {
      await writeText(canonical, ".env.local", "host-only-secret\n");
    } else {
      await writeText(canonical, ".env.local", "host-only-secret");
      await git(repo, "config", "credential.helper", "!echo host-credential");
    }
    const sessionKey = `agent:main:dashboard:guest-${randomUUID()}`;
    owner = {
      agentId: "main",
      sessionKey,
      sessionId: randomUUID(),
      lifecycleRevision: null,
      assertCurrent: suite === "conflict" ? () => {} : () => suite.assertCurrent(),
      worktree: {
        id: randomUUID(),
        name: "guest",
        repoFingerprint: "test",
        repoRoot: repo,
        path: canonical,
        branch: "openclaw/guest",
        baseRef: "main",
        ownerKind: "session",
        ownerId: sessionKey,
        createdAt: 0,
        lastActiveAt: 0,
      },
    };
    if (suite === "conflict") {
      await insertRegistryWorktree(process.env, owner.worktree);
    }
    return { root, stateRoot, owner, repo, canonical };
  }

  afterEach(async () => {
    if (suite !== "conflict") {
      await suite.cleanup();
    }
    vi.restoreAllMocks();
    await withLocalWorkspaceStore({ worktreeId: owner.worktree.id }, async (store) => {
      let row = store.get();
      if (row) {
        if (suite === "conflict" && (row.pending_ref || row.journal_json)) {
          row = await store.update(row, { pending_ref: null, journal_json: null });
        }
        await store.delete(row);
        await fs.rm(path.dirname(row.projection_path), { recursive: true, force: true });
      }
    });
    await deleteRegistryWorktree(process.env, owner.worktree.id);
    if (process.env.OPENCLAW_STATE_DIR !== stateRoot) {
      await closeOpenClawStateDatabaseByPathAsync(resolveOpenClawStateSqlitePath());
    }
    clearRuntimeConfigSnapshot();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  return {
    setup,
    prepare: () => withLocalWorkspaceProjection(owner, (state) => state.prepare()),
    synchronize: () =>
      withLocalWorkspaceProjection(owner, (state) => state.synchronize("canonical")),
    settleProjection: () => withLocalWorkspaceProjection(owner, (state) => state.settle()),
    readProjection: () => readLocalWorkspaceProjection(owner.worktree.id),
  };
}
