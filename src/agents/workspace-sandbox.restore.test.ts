import "../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { captureRuntimeConfigAsyncReader } from "../config/io.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  deleteSessionEntryLifecycle,
  resetSessionEntryLifecycle,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveAttemptWorkspaceSandbox } from "./workspace-sandbox.js";
import * as checkout from "./worktrees/checkout-materialize.js";
import {
  oweRecreatedNotice,
  readOwedRecreatedNotice,
  settleRecreatedNotice,
} from "./worktrees/recreated-notice.js";
import { updateRegistryWorktree } from "./worktrees/registry.js";
import { ManagedWorktreeService } from "./worktrees/service.js";
import {
  initializeManagedWorktreeTestRepository,
  materializeManagedWorktreeFixture,
} from "./worktrees/service.test-support.js";

it.each([
  "session",
  "subagent",
  "manual",
  "concurrent",
  "no-snapshot",
  "snapshot-invalid",
  "conflict",
  "owner-mismatch",
])("prepares the next turn after worktree removal (%s)", async (scenario) => {
  await withOpenClawTestState({ label: "worktree-next-turn" }, async (state) => {
    await captureRuntimeConfigAsyncReader()();
    const repoRoot = await initializeManagedWorktreeTestRepository(state.root);
    const sessionKey = scenario === "subagent" ? "agent:main:subagent:child" : "agent:main:task";
    const record = await materializeManagedWorktreeFixture({
      env: state.env,
      stateDir: state.stateDir,
      repoRoot,
      name: "resume",
      now: 1,
      ownerKind: "session",
      ownerId: scenario === "owner-mismatch" ? "agent:main:other" : sessionKey,
    });
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      {
        sessionId: "resume",
        updatedAt: 1,
        worktree: { id: record.id, repoRoot, branch: record.branch },
      },
    );
    const service = new ManagedWorktreeService({ env: state.env });
    const committed = await fs.readFile(path.join(record.path, "README.md"), "utf8");
    await fs.writeFile(path.join(record.path, "README.md"), "saved task edits\n");
    expect(await service.remove({ id: record.id, reason: "test" })).toMatchObject({
      removed: true,
    });
    if (scenario === "manual") {
      await service.restore({ id: record.id });
      // A shell deletion leaves both the live registry row and Git registration behind.
      await fs.rm(record.path, { recursive: true });
    } else if (scenario === "no-snapshot") {
      await updateRegistryWorktree(state.env, record.id, { snapshotRef: undefined });
    } else if (scenario === "snapshot-invalid") {
      await updateRegistryWorktree(state.env, record.id, {
        snapshotRef: "refs/openclaw/snapshots/unavailable",
      });
    } else if (scenario === "conflict") {
      await fs.mkdir(path.dirname(record.path), { recursive: true });
      await fs.mkdir(record.path);
      await fs.writeFile(path.join(record.path, "other.txt"), "another checkout's files\n");
    }
    using restore = vi.spyOn(checkout, "materializeManagedWorktree");
    const prepare = () =>
      resolveAttemptWorkspaceSandbox({
        workspaceDir: record.path,
        sessionId: "resume",
        sessionKey,
        agentId: "main",
        config: { agents: { defaults: { sandbox: { mode: "off" } } } },
      });
    if (scenario === "owner-mismatch") {
      await expect(prepare()).rejects.toThrow("Session worktree owner changed");
      expect(restore).not.toHaveBeenCalled();
      return;
    }
    if (scenario === "snapshot-invalid" || scenario === "conflict") {
      await expect(prepare()).rejects.toMatchObject({
        code: "SESSION_WORK_START_INVALIDATED",
        message: expect.stringContaining(
          scenario === "conflict"
            ? "destination or branch is occupied"
            : "snapshot is missing or invalid",
        ),
      });
      if (scenario === "conflict") {
        expect(await fs.readFile(path.join(record.path, "other.txt"), "utf8")).toBe(
          "another checkout's files\n",
        );
      } else {
        await expect(fs.access(record.path)).rejects.toMatchObject({ code: "ENOENT" });
      }
      return;
    }
    const prepared = await Promise.all(
      Array.from({ length: scenario === "concurrent" ? 2 : 1 }, prepare),
    );
    for (const workspace of prepared) {
      expect(workspace.effectiveCwd).toBe(record.path);
      expect(workspace.workspaceNotice).toEqual(
        scenario === "no-snapshot" || scenario === "manual"
          ? expect.stringContaining("workspace was recreated")
          : undefined,
      );
      settleRecreatedNotice(sessionKey, { prompt: workspace.workspaceNotice });
      expect(readOwedRecreatedNotice(sessionKey, record.id)).toBeUndefined();
      workspace[Symbol.dispose]();
    }
    expect(await fs.readFile(path.join(record.path, "README.md"), "utf8")).toBe(
      scenario === "no-snapshot" ? committed : "saved task edits\n",
    );
    expect(restore).toHaveBeenCalledOnce();
    expect(
      (await service.listRegistryRecords()).find(({ id }) => id === record.id)?.removedAt,
    ).toBeUndefined();
  });
});

const other = "agent:main:other";

it.each(["reset", "delete"])("forgets the owed notice when its chat is %s", async (action) => {
  await withOpenClawTestState({ label: "recreated-notice" }, async () => {
    const sessionKey = "agent:main:task";
    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey, storePath },
      { sessionId: "before", updatedAt: 1 },
    );
    oweRecreatedNotice(sessionKey, "tree");
    oweRecreatedNotice(other, "other-tree");
    const target = { canonicalKey: sessionKey, storeKeys: [sessionKey] };
    if (action === "reset") {
      await resetSessionEntryLifecycle({
        agentId: "main",
        storePath,
        target,
        buildNextEntry: () => ({ sessionId: "after", updatedAt: 2 }),
      });
    } else {
      await deleteSessionEntryLifecycle({
        agentId: "main",
        storePath,
        target,
        archiveTranscript: false,
      });
    }
    expect(readOwedRecreatedNotice(sessionKey, "tree")).toBeUndefined();
    expect(readOwedRecreatedNotice(other, "other-tree")).toBeDefined();
  });
});
