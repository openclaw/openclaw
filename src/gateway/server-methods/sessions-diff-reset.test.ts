import "../../test-utils/prepare-compiled-subprocesses.js";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { prepareCommandSessionDiffBaseline } from "../../agents/command/session-preparation.js";
import { updateRegistryWorktree } from "../../agents/worktrees/registry.js";
import { finalizeInboundContext } from "../../auto-reply/reply/inbound-context.js";
import { initSessionState } from "../../auto-reply/reply/session.js";
import { captureRuntimeConfigAsyncReader } from "../../config/io.runtime.js";
import { SessionWorkStartInvalidatedError } from "../../config/sessions/lifecycle.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { dispatchAuthorizationRequest } from "../server-methods.authorization.test-support.js";
import * as sessionFileWorkspace from "../session-file-workspace.js";
import { performGatewaySessionReset } from "../session-reset-service.js";
import { loadGatewaySessionEntryReadOnlyAsync } from "../session-utils-store.js";
import { readLocalWorkspaceProjection } from "../worker-environments/local-workspace-store.test-support.js";
import { loadSessionDiff, sessionsDiffHandlers } from "./sessions-diff.js";
import { initRepo, seedManagedReview } from "./sessions-diff.test-support.js";

afterEach(() => resetPluginRuntimeStateForTest());

it.each([".", "app"])("reads the accepted base after reset in %s", async (directory) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    setActivePluginRegistry(createEmptyPluginRegistry());
    const workspace = state.workspaceDir;
    const repo = path.join(workspace, directory);
    const cwd = directory === "." ? repo : path.join(repo, "src");
    const cfg = {
      agents: { entries: { main: { workspace } } },
      session: { maintenance: { mode: "warn" as const } },
    };
    await state.writeConfig(cfg);
    await captureRuntimeConfigAsyncReader()();
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    initRepo(workspace);
    if (repo !== workspace) {
      await fs.mkdir(cwd, { recursive: true });
      git("config", "--local", "core.worktree", repo);
    }
    await fs.writeFile(path.join(repo, "base.txt"), "base\n");
    git("add", ".");
    git("commit", "-qm", "base");
    const staleBase = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", staleBase);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    await fs.writeFile(path.join(repo, "upstream.txt"), "upstream only\n");
    git("add", ".");
    git("commit", "-qm", "accepted upstream");
    const acceptedBase = git("rev-parse", "HEAD");
    git("checkout", "-qb", "task");
    await fs.writeFile(path.join(repo, "task.txt"), "authored change\n");
    const id = randomUUID();
    const sessionId = randomUUID();
    const sessionKey = "agent:main:review-reset";
    const worktree = {
      id,
      repoRoot: workspace,
      branch: "task",
      githubPullRequest: {
        url: "https://github.com/example/project/pull/7",
        host: "github.com",
        number: 7,
        origin: "external-pr" as const,
        base: {
          repository: "example/project",
          repositoryId: 1,
          branch: "main",
          commit: acceptedBase,
        },
        head: {
          repository: "example/project",
          repositoryId: 1,
          branch: "task",
          commit: acceptedBase,
        },
        preparedHeadCommit: acceptedBase,
      },
    };
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      {
        sessionId,
        updatedAt: 1,
        lifecycleRevision: "before-reset",
        spawnedCwd: cwd,
        execHost: "gateway",
        execNode: "test-node",
        worktree,
      },
    );
    await seedManagedReview(
      worktree,
      { sessionKey, sessionId, lifecycleRevision: "before-reset" },
      state.statePath("worktree-projections"),
      acceptedBase,
      "review-reset",
    );
    expect
      .soft((await loadSessionDiff({ sessionKey })).files.map((file) => file.path))
      .toEqual(["task.txt"]);
    const reset = {
      key: sessionKey,
      agentId: "main",
      reason: "reset" as const,
      commandSource: "test",
      operatorRoleActor: { kind: "system" as const },
      workerPlacementContext: {},
    };
    const load = () => loadGatewaySessionEntryReadOnlyAsync(sessionKey, { agentId: "main" }, cfg);
    expect(await performGatewaySessionReset(reset)).toMatchObject({ ok: true });
    const after = await load();
    expect(after.entry).toMatchObject({ sessionId, worktree });
    expect(after.entry?.lifecycleRevision).not.toBe("before-reset");
    expect((await readLocalWorkspaceProjection(id))?.lifecycle_revision).toBe("before-reset");
    const diff = await loadSessionDiff({ sessionKey });
    expect.soft(diff.files.map((file) => file.path)).toEqual(["task.txt"]);
    expect
      .soft(diff)
      .toMatchObject({ root: repo, baseRef: acceptedBase, additions: 1, deletions: 0 });
    expect((await readLocalWorkspaceProjection(id))?.lifecycle_revision).toBe("before-reset");

    const armed = { ...reset, armSessionDiffBaselineCapture: true };
    expect(await performGatewaySessionReset(armed)).toMatchObject({ ok: true });
    const { entry, storePath } = await load();
    expect(entry).toMatchObject({
      execNode: "test-node",
      execHost: "gateway",
      worktree,
      sessionDiffBaselineCapture: { status: "pending" },
    });
    if (!entry || !storePath) {
      throw new Error("Expected the reset session");
    }
    const start = (branch: string) =>
      prepareCommandSessionDiffBaseline({
        entry: { ...entry, worktree: { ...worktree, branch } },
        agentId: "main",
        sessionKey,
        storePath,
        cfg,
        cwd,
        isNewSession: false,
      });
    await expect(start("stale")).rejects.toBeInstanceOf(SessionWorkStartInvalidatedError);
    expect((await load()).entry?.sessionDiffBaselineCapture).toEqual(
      entry.sessionDiffBaselineCapture,
    );
    const captured = await start(worktree.branch);
    expect
      .soft(captured.sessionDiffBaseline)
      .toMatchObject({ root: repo, files: [{ path: "task.txt" }] });
    await fs.writeFile(path.join(repo, "first.txt"), "first edit\n");
    expect((await loadSessionDiff({ sessionKey })).files.map((file) => file.path)).toEqual([
      "first.txt",
    ]);
    git("add", "first.txt");
    git("commit", "-qm", "task commit");
    const commit = git("rev-parse", "HEAD");
    for (const summaryOnly of [false, true]) {
      const input = { sessionKey, summaryOnly };
      const all = await loadSessionDiff(input);
      const task = {
        root: repo,
        baseRef: acceptedBase,
        files: [{ path: "first.txt" }],
        additions: 1,
        deletions: 0,
      };
      expect.soft(all).toMatchObject(task);
      expect
        .soft(all.commits?.map((item) => item.subject))
        .toEqual(summaryOnly ? undefined : ["task commit"]);
      expect
        .soft(await loadSessionDiff({ ...input, scope: "commit", commit: acceptedBase }))
        .toMatchObject({
          files: [],
          unavailableReason: "unknown_commit",
        });
      expect.soft(await loadSessionDiff({ ...input, scope: "commit", commit })).toMatchObject(task);
    }

    expect(await performGatewaySessionReset({ ...armed, clearSpawnedCwd: true })).toMatchObject({
      ok: true,
    });
    const cleared = (await load()).entry;
    expect(cleared?.execNode).toBe("test-node");
    expect(cleared?.worktree).toBeUndefined();
    expect(cleared?.sessionDiffBaselineCapture).toBeUndefined();
  });
});

it.each([false, true])("shows no changes before the first turn (managed: %s)", async (managed) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    setActivePluginRegistry(createEmptyPluginRegistry());
    const repo = state.workspaceDir;
    const cfg = { agents: { entries: { main: { workspace: repo } } } };
    await state.writeConfig(cfg);
    await captureRuntimeConfigAsyncReader()();
    initRepo(repo);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    for (const name of ["base", "committed"]) {
      await fs.writeFile(path.join(repo, `${name}.txt`), `${name}\n`);
      git("add", ".");
      git("commit", "-qm", name);
      if (name === "base") {
        git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
        git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
        git("checkout", "-qb", "task");
      }
    }
    const commit = git("rev-parse", "HEAD");
    await fs.writeFile(path.join(repo, "before-session.txt"), "existing\n");
    const sessionKey = "agent:main:main";
    const { sessionEntry, storePath } = await initSessionState({
      ctx: finalizeInboundContext({
        Body: "hello",
        ChatType: "direct",
        SessionKey: sessionKey,
        SessionCreation: { via: "operator", actor: { type: "human", id: "profile-ada" } },
      }),
      cfg,
      commandAuthorized: true,
    });
    const worktree = managed ? { id: randomUUID(), repoRoot: repo, branch: "task" } : undefined;
    if (worktree) {
      await upsertSessionEntryCore(
        { sessionKey, agentId: "main" },
        { ...sessionEntry, worktree, spawnedCwd: repo },
      );
      await seedManagedReview(
        worktree,
        { sessionKey, sessionId: sessionEntry.sessionId },
        state.statePath("worktree-projections"),
        git("rev-parse", "refs/remotes/origin/main"),
      );
    }
    expect(await loadSessionDiff({ sessionKey })).toMatchObject({ files: [], additions: 0 });
    const named = await loadSessionDiff({ sessionKey, scope: "commit", commit });
    expect(named.files.map((file) => file.path)).toEqual(["committed.txt"]);
    if (worktree) {
      await updateRegistryWorktree(process.env, worktree.id, { removedAt: 0 });
      await expect(loadSessionDiff({ sessionKey })).rejects.toThrow("worktree was removed");
      await updateRegistryWorktree(process.env, worktree.id, { removedAt: undefined });
    }
    const prepareWorkspace = sessionFileWorkspace.prepareSessionFileWorkspace;
    using preparation = vi.spyOn(sessionFileWorkspace, "prepareSessionFileWorkspace");
    preparation.mockImplementationOnce(async (...args) => {
      const workspace = await prepareWorkspace(...args);
      await prepareCommandSessionDiffBaseline({
        entry: { ...sessionEntry, ...(worktree ? { worktree, spawnedCwd: repo } : {}) },
        agentId: "main",
        sessionKey,
        storePath,
        cfg,
        cwd: repo,
        isNewSession: false,
      });
      await fs.writeFile(path.join(repo, "first-edit.txt"), "session edit\n");
      return workspace;
    });
    const response = await dispatchAuthorizationRequest(
      "sessions.diff",
      { sessionKey },
      {
        client: null,
        context: createDirectChatContext({ getRuntimeConfig: () => cfg }),
        extraHandlers: sessionsDiffHandlers,
      },
    );
    expect(response.mock.calls[0]?.[0]).toBe(true);
    expect(response.mock.calls[0]?.[1]?.files.map((file: { path: string }) => file.path)).toEqual([
      "first-edit.txt",
    ]);
  });
});
