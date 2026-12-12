import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  nextEventLoopTurn,
  withinTest,
} from "../../test/helpers/promise.js";
import { resolveBootstrapContextForRun } from "../agents/bootstrap-files.js";
import * as worktreeGit from "../agents/worktrees/git.js";
import { requireGit } from "../agents/worktrees/git.js";
import { getRegistryWorktree } from "../agents/worktrees/registry.test-support.js";
import * as sourceOwner from "../agents/worktrees/source-owner.js";
import { registerAuthorizedHostWorktreeSource } from "../agents/worktrees/source-owner.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  loadSessionEntry,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.sqlite-entry.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import bootstrapExtraFilesHook from "../hooks/bundled/bootstrap-extra-files/handler.js";
import { registerInternalHook, unregisterInternalHook } from "../hooks/internal-hooks.js";
import * as backoff from "../infra/backoff.js";
import {
  ProjectCheckoutBusyError,
  withProjectCheckoutLifecycle,
} from "../projects/project-checkout.js";
import {
  registerProjectRegistry,
  selectStoredProjectRegistry,
} from "../projects/project-registry.js";
import * as writerQueue from "../shared/store-writer-queue.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { runOpenClawAgentWriteAdmission } from "../state/openclaw-agent-write-admission.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { createRequestGate } from "./server-methods.request-gate.test-support.js";
import { commitPreparedSessionWorkspace } from "./session-lifecycle-preparation.js";
import {
  prepareSessionWorktree,
  prepareSessionWorktreeCreation,
} from "./session-worktree-preparation.js";

async function initializeWorkspace(workspace: string) {
  await requireGit(workspace, ["init", "-b", "main"]);
  await requireGit(workspace, ["config", "user.name", "Workspace Fixture"]);
  await requireGit(workspace, ["config", "user.email", "fixture@example.invalid"]);
  for (const [file, content] of [
    ["AGENTS.md", "Committed instructions.\n"],
    ["src/remaining.txt", "Complete checkout.\n"],
    ["packages/core/AGENTS.md", "Nested project rules.\n"],
  ] as const) {
    const destination = path.join(workspace, file);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, content);
  }
  await requireGit(workspace, ["add", "."]);
  await requireGit(workspace, ["commit", "-qm", "prompt fixture"]);
}

it("defers legacy source capture while retaining an accepted source and commit", () =>
  withOpenClawTestState({ label: "worktree-deferred-capture" }, async (state) => {
    await initializeWorkspace(state.workspaceDir);
    const cfg: OpenClawConfig = {
      agents: { defaults: { workspace: state.workspaceDir } },
      worktreeAcceleration: false,
    };
    setRuntimeConfigSnapshot(cfg);
    using capture = vi.spyOn(sourceOwner, "withSessionWorktreeSource");
    const pending = {
      workspace: state.workspaceDir,
      source: { kind: "source" as const, id: "retained-source" },
      baseRef: "retained-base",
      baseCommit: "a".repeat(40),
    };
    const create = (workspace: string, accepted?: typeof pending, baseRef?: string) =>
      prepareSessionWorktreeCreation({
        cfg,
        target: {
          agentId: "main",
          key: "agent:main:deferred-capture",
          storePath: path.join(state.sessionsDir(), "sessions.sqlite"),
          ...(accepted
            ? { entry: { sessionId: "deferred-capture", updatedAt: 1, pendingWorktree: accepted } }
            : {}),
        },
        ...(accepted ? { inheritParentKey: "agent:main:parent" } : {}),
        workspace,
        baseRef,
        projectRequester: { kind: "internal" },
        deferWorktree: true,
        titleSource: "Deferred capture",
        useRequestedTitleSelection: false,
        runSetupScript: false,
        commitGuard() {},
        onTitleError() {},
        onTitleStateChanged() {},
      });
    for (const accepted of [undefined, pending]) {
      const prepared = await create(state.workspaceDir, accepted);
      assert(prepared.ok, JSON.stringify(prepared));
      expect(prepared.value.pendingWorktree).toMatchObject(
        accepted ?? { workspace: state.workspaceDir },
      );
    }
    const overridden = await create(state.workspaceDir, pending, "other-base");
    assert(overridden.ok, JSON.stringify(overridden));
    expect(overridden.value.pendingWorktree).toMatchObject({ baseRef: "other-base" });
    expect(overridden.value.pendingWorktree?.baseCommit).toBeUndefined();
    const empty = state.path("not-a-checkout");
    await fs.mkdir(empty);
    expect(await create(empty)).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST", message: `not a git checkout: ${empty}` },
    });
    expect(capture).not.toHaveBeenCalled();
    await requireGit(state.workspaceDir, ["branch", "selected-feature"]);
    const source = await registerAuthorizedHostWorktreeSource({
      env: state.env,
      repoRoot: state.workspaceDir,
      assertCurrent() {},
    });
    const selectedCommit = await requireGit(state.workspaceDir, ["rev-parse", "selected-feature"]);
    const pinned = await create(state.workspaceDir, undefined, "selected-feature");
    assert(pinned.ok, JSON.stringify(pinned));
    await requireGit(state.workspaceDir, ["branch", "-D", "selected-feature"]);
    expect(pinned.value.pendingWorktree).toMatchObject({
      source: { kind: "source", id: source.id },
      baseRef: "selected-feature",
      baseCommit: selectedCommit,
    });
    const head = await create(state.workspaceDir, undefined, "HEAD");
    assert(head.ok, JSON.stringify(head));
    expect(head.value.pendingWorktree?.baseCommit).toBeUndefined();
    expect(capture).not.toHaveBeenCalled();
  }));

it("retains the admitted default base name during immediate creation", () =>
  withOpenClawTestState({ label: "worktree-immediate-default" }, async (state) => {
    const workspace = state.path("registered-source");
    await fs.mkdir(workspace);
    await initializeWorkspace(workspace);
    const remote = state.path("origin.git");
    await requireGit(workspace, ["clone", "--bare", "--no-local", workspace, remote]);
    await requireGit(workspace, ["remote", "add", "origin", remote]);
    await requireGit(workspace, ["fetch", "origin"]);
    await requireGit(workspace, ["remote", "set-head", "origin", "main"]);
    await registerAuthorizedHostWorktreeSource({
      env: state.env,
      repoRoot: workspace,
      assertCurrent() {},
    });
    const cfg: OpenClawConfig = {
      agents: { defaults: { workspace } },
      worktreeAcceleration: false,
    };
    setRuntimeConfigSnapshot(cfg);
    const prepared = await prepareSessionWorktreeCreation({
      cfg,
      target: {
        agentId: "main",
        key: "agent:main:immediate-default",
        storePath: path.join(state.sessionsDir(), "sessions.sqlite"),
      },
      workspace,
      projectRequester: { kind: "internal" },
      deferWorktree: false,
      titleSource: "Immediate default",
      useRequestedTitleSelection: false,
      runSetupScript: false,
      commitGuard() {},
      onTitleError() {},
      onTitleStateChanged() {},
    });
    assert(prepared.ok, JSON.stringify(prepared));
    try {
      assert(prepared.value.worktree);
      expect(getRegistryWorktree(process.env, prepared.value.worktree.id)?.baseRef).toBe(
        "origin/main",
      );
    } finally {
      await prepared.value.rollback?.();
    }
  }));

it("resolves a changed inherited base before immediate creation", () =>
  withOpenClawTestState({ label: "worktree-inherited-base-change" }, async (state) => {
    const workspace = state.path("registered-source");
    await fs.mkdir(workspace);
    await initializeWorkspace(workspace);
    const inherited = await requireGit(workspace, ["rev-parse", "HEAD"]);
    await requireGit(workspace, ["switch", "-c", "feature"]);
    await requireGit(workspace, ["commit", "--allow-empty", "-qm", "feature"]);
    const feature = await requireGit(workspace, ["rev-parse", "HEAD"]);
    await requireGit(workspace, ["switch", "main"]);
    const source = await registerAuthorizedHostWorktreeSource({
      env: state.env,
      repoRoot: workspace,
      assertCurrent() {},
    });
    const cfg: OpenClawConfig = {
      agents: { defaults: { workspace } },
      worktreeAcceleration: false,
    };
    setRuntimeConfigSnapshot(cfg);
    const entry = {
      sessionId: "inherited-base-change",
      updatedAt: 1,
      pendingWorktree: {
        workspace,
        source: { kind: "source" as const, id: source.id },
        baseRef: "main",
        baseCommit: inherited,
      },
    };
    const storePath = path.join(state.sessionsDir(), "sessions.sqlite");
    await replaceSessionEntry(
      { agentId: "main", sessionKey: "agent:main:inherited-base-change", storePath },
      entry,
    );
    const prepared = await prepareSessionWorktreeCreation({
      cfg,
      target: {
        agentId: "main",
        key: "agent:main:inherited-base-change",
        storePath,
        entry,
      },
      inheritParentKey: "agent:main:parent",
      workspace,
      baseRef: "feature",
      projectRequester: { kind: "internal" },
      deferWorktree: false,
      titleSource: "Changed base",
      useRequestedTitleSelection: false,
      runSetupScript: false,
      commitGuard() {},
      onTitleError() {},
      onTitleStateChanged() {},
    });
    assert(prepared.ok, JSON.stringify(prepared));
    try {
      assert(prepared.value.sessionRoot);
      expect(await requireGit(prepared.value.sessionRoot, ["rev-parse", "HEAD"])).toBe(feature);
    } finally {
      await prepared.value.rollback?.();
    }
  }));

it("reuses a bound checkout after its original base branch was deleted", () =>
  withOpenClawTestState({ label: "worktree-deleted-base-retry" }, async (state) => {
    const workspace = state.path("registered-source");
    await fs.mkdir(workspace);
    await initializeWorkspace(workspace);
    await requireGit(workspace, ["branch", "feature"]);
    await registerAuthorizedHostWorktreeSource({
      env: state.env,
      repoRoot: workspace,
      assertCurrent() {},
    });
    const cfg: OpenClawConfig = {
      agents: { defaults: { workspace } },
      worktreeAcceleration: false,
    };
    setRuntimeConfigSnapshot(cfg);
    const target = {
      agentId: "main",
      key: "agent:main:deleted-base-retry",
      storePath: path.join(state.sessionsDir(), "sessions.sqlite"),
    };
    const prepared = await prepareSessionWorktree({
      cfg,
      target,
      workspace,
      baseRef: "feature",
      runSetupScript: false,
    });
    assert(prepared.ok, JSON.stringify(prepared));
    assert(prepared.value.worktree);
    try {
      const other = state.path("other-source");
      await fs.mkdir(other);
      await initializeWorkspace(other);
      const rejected = await prepareSessionWorktree({
        cfg,
        target: {
          ...target,
          entry: {
            sessionId: "deleted-base-retry",
            updatedAt: 1,
            worktree: prepared.value.worktree,
          },
        },
        workspace: other,
        baseRef: "feature",
        runSetupScript: false,
      });
      expect(rejected.ok).toBe(false);
      expect(JSON.stringify(rejected)).toContain("different repository");
      await requireGit(workspace, ["branch", "-D", "feature"]);
      const reused = await prepareSessionWorktree({
        cfg,
        target: {
          ...target,
          entry: {
            sessionId: "deleted-base-retry",
            updatedAt: 1,
            worktree: prepared.value.worktree,
          },
        },
        workspace,
        baseRef: "feature",
        runSetupScript: false,
      });
      assert(reused.ok, JSON.stringify(reused));
      expect(reused.value.worktree?.id).toBe(prepared.value.worktree.id);
      expect(
        await fs.readFile(path.join(reused.value.sessionRoot!, "src/remaining.txt"), "utf8"),
      ).toBe("Complete checkout.\n");
    } finally {
      await prepared.value.rollback?.();
    }
  }));

it("captures a new worktree source while preserving its nested cwd", () =>
  withOpenClawTestState({ label: "worktree-source-discovery" }, async (state) => {
    await initializeWorkspace(state.workspaceDir);
    const relative = "..notes/app";
    const workspace = path.join(state.workspaceDir, relative);
    await fs.mkdir(workspace, { recursive: true });
    const cfg: OpenClawConfig = {
      agents: { defaults: { workspace } },
      worktreeAcceleration: false,
    };
    setRuntimeConfigSnapshot(cfg);
    using gitRequests = vi.spyOn(worktreeGit, "runGit");
    const prepared = await prepareSessionWorktree({
      cfg,
      target: {
        agentId: "main",
        key: "agent:main:nested-worktree",
        storePath: path.join(state.sessionsDir(), "sessions.sqlite"),
      },
      workspace,
      baseRef: "HEAD",
      runSetupScript: false,
    });
    assert(prepared.ok, JSON.stringify(prepared));
    try {
      const { sessionRoot, spawnedCwd, worktree } = prepared.value;
      assert(sessionRoot && spawnedCwd && worktree);
      expect(spawnedCwd).toBe(path.join(sessionRoot, relative));
      expect((await fs.stat(spawnedCwd)).isDirectory()).toBe(true);
      expect(getRegistryWorktree(process.env, worktree.id)).toMatchObject({
        ownerKind: "session",
        ownerId: "agent:main:nested-worktree",
        repoRoot: state.workspaceDir,
      });
      expect(
        gitRequests.mock.calls.filter(([cwd]) => cwd === workspace || cwd === state.workspaceDir),
      ).toHaveLength(0);
    } finally {
      await prepared.value.rollback?.();
    }
  }));

it("preserves a linked parent's nested cwd in a child checkout", () =>
  withOpenClawTestState({ label: "worktree-linked-parent-cwd" }, async (state) => {
    await initializeWorkspace(state.workspaceDir);
    const source = await registerAuthorizedHostWorktreeSource({
      env: state.env,
      repoRoot: state.workspaceDir,
      assertCurrent() {},
    });
    const cfg: OpenClawConfig = {
      agents: { defaults: { workspace: state.workspaceDir } },
      worktreeAcceleration: false,
    };
    setRuntimeConfigSnapshot(cfg);
    const target = {
      agentId: "main",
      key: "agent:main:linked-parent",
      storePath: path.join(state.sessionsDir(), "sessions.sqlite"),
    };
    const parent = await prepareSessionWorktree({
      cfg,
      target,
      workspace: state.workspaceDir,
      preparedSource: source,
      baseRef: "HEAD",
      runSetupScript: false,
    });
    assert(parent.ok && parent.value.sessionRoot);
    let child: Awaited<ReturnType<typeof prepareSessionWorktree>> | undefined;
    try {
      child = await prepareSessionWorktree({
        cfg,
        target: { ...target, key: "agent:main:linked-child" },
        workspace: path.join(parent.value.sessionRoot, "packages/core"),
        preparedSource: source,
        baseRef: "HEAD",
        runSetupScript: false,
      });
      assert(child.ok && child.value.sessionRoot, JSON.stringify(child));
      expect(child.value.spawnedCwd).toBe(path.join(child.value.sessionRoot, "packages/core"));
      expect(await fs.readFile(path.join(child.value.spawnedCwd!, "AGENTS.md"), "utf8")).toBe(
        "Nested project rules.\n",
      );
      const reused = await prepareSessionWorktree({
        cfg,
        target: {
          ...target,
          key: "agent:main:linked-child",
          entry: { sessionId: "linked-child", updatedAt: 1, worktree: child.value.worktree },
        },
        workspace: path.join(parent.value.sessionRoot, "packages/core"),
        baseRef: "HEAD",
        runSetupScript: false,
      });
      assert(reused.ok, JSON.stringify(reused));
      expect(reused.value.spawnedCwd).toBe(child.value.spawnedCwd);
    } finally {
      if (child?.ok) {
        await child.value.rollback?.();
      }
      await parent.value.rollback?.();
    }
  }));

it.each([
  { name: "sandbox", sandboxRequired: true, hookEvent: undefined },
  { name: "configured bootstrap", sandboxRequired: false, hookEvent: "agent:bootstrap" },
  { name: "family bootstrap listener", sandboxRequired: false, hookEvent: "agent" },
])("finishes the $name worktree before exposing its prompt", ({ sandboxRequired, hookEvent }) =>
  withOpenClawTestState({ label: "complete-worktree-prompt" }, async (state) => {
    const workspace = state.workspaceDir;
    await initializeWorkspace(workspace);

    const prompt = createRequestGate();
    const bootstrapFiles = { enabled: true, paths: ["packages/*/AGENTS.md"] };
    const cfg: OpenClawConfig = {
      agents: { defaults: { workspace } },
      worktreeAcceleration: false,
      hooks: { internal: { entries: { "bootstrap-extra-files": bootstrapFiles } } },
    };
    setRuntimeConfigSnapshot(cfg);
    if (hookEvent) {
      registerInternalHook(hookEvent, bootstrapExtraFilesHook);
    }
    const target = {
      agentId: "main",
      key: "agent:main:sandbox-worktree",
      storePath: path.join(state.sessionsDir(), "sessions.sqlite"),
      sandboxRequired,
    };
    const preparing = prepareSessionWorktree({
      cfg,
      target,
      workspace,
      baseRef: "HEAD",
      runSetupScript: false,
      onPromptReady: prompt.pause,
    });
    try {
      const prepared = await Promise.race([
        preparing,
        prompt.entered.then(() => assert.fail("Prompt exposed before checkout completed")),
      ]);
      assert(prepared.ok, JSON.stringify(prepared));
      const { worktree, spawnedCwd } = prepared.value;
      assert(worktree && spawnedCwd, "Expected a published worktree");
      expect(getRegistryWorktree(process.env, worktree.id)).toMatchObject({
        ownerKind: "session",
        ownerId: "agent:main:sandbox-worktree",
      });
      expect(await fs.readFile(path.join(spawnedCwd, "src/remaining.txt"), "utf8")).toBe(
        "Complete checkout.\n",
      );
      if (sandboxRequired) {
        const githubPullRequest = {
          url: "https://github.com/example/project/pull/7",
          host: "github.com",
          number: 7,
          origin: "external-pr" as const,
          base: {
            repository: "example/project",
            repositoryId: 1,
            branch: "main",
            commit: "a".repeat(40),
          },
          head: {
            repository: "contributor/project",
            repositoryId: 2,
            branch: "feature",
            commit: "b".repeat(40),
          },
          preparedHeadCommit: "b".repeat(40),
        };
        const reused = await prepareSessionWorktree({
          cfg,
          target: {
            ...target,
            entry: {
              sessionId: "workspace-reuse",
              updatedAt: 1,
              worktree: { ...worktree, githubPullRequest },
            },
          },
          workspace,
          runSetupScript: false,
        });
        expect(reused.ok && reused.value.worktree?.githubPullRequest).toEqual(githubPullRequest);
      }
      if (hookEvent) {
        const bootstrap = await resolveBootstrapContextForRun({
          workspaceDir: spawnedCwd,
          config: cfg,
          agentId: "main",
          sessionKey: "agent:main:sandbox-worktree",
        });
        expect(bootstrap.contextFiles).toContainEqual({
          path: path.join(spawnedCwd, "packages/core/AGENTS.md"),
          content: "Nested project rules.",
        });
      }
    } finally {
      if (hookEvent) {
        unregisterInternalHook(hookEvent, bootstrapExtraFilesHook);
      }
      prompt.release();
      const prepared = await preparing;
      if (prepared.ok) {
        await prepared.value.rollback?.();
      }
    }
  }),
);

it("shares source waiting through preparation and final binding without charging protected work", async ({
  signal,
}) => {
  await withOpenClawTestState({ label: "worktree-source-wait-budget" }, async (state) => {
    const workspace = state.workspaceDir;
    await requireGit(workspace, ["init", "-b", "main"]);
    await requireGit(workspace, ["config", "user.name", "Workspace Fixture"]);
    await requireGit(workspace, ["config", "user.email", "fixture@example.invalid"]);
    await fs.writeFile(path.join(workspace, "README.md"), "Preserved workspace.\n");
    await requireGit(workspace, ["add", "README.md"]);
    await requireGit(workspace, ["commit", "-qm", "source wait fixture"]);
    const project = await registerProjectRegistry({ path: workspace });
    const cfg: OpenClawConfig = {
      agents: { defaults: { workspace } },
      worktreeAcceleration: false,
    };
    setRuntimeConfigSnapshot(cfg);

    const holders: Array<{ release: () => void; settled: Promise<void> }> = [];
    let waiting: { elapsedMs: number; advanced: boolean; release: () => Promise<void> } | undefined;
    const holdSource = async (elapsedMs: number) => {
      const gate = createRequestGate();
      const settled = withProjectCheckoutLifecycle(
        project.repoRoot,
        { context: captureOpenClawStateWorkerContext() },
        gate.pause,
      );
      holders.push({ release: gate.release, settled });
      await withinTest(
        awaitGateBeforeSettlement(gate.entered, settled, "Source holder did not acquire custody"),
        signal,
      );
      const release = async () => {
        gate.release();
        await settled;
      };
      waiting = { elapsedMs, advanced: false, release };
      return release;
    };
    let clock = 0;
    const clockSpy = vi.spyOn(performance, "now").mockImplementation(() => clock);
    const sleep = backoff.sleepWithAbort;
    const sleepSpy = vi.spyOn(backoff, "sleepWithAbort").mockImplementation(async (...args) => {
      const held = waiting;
      if (!held) {
        return sleep(...args);
      }
      if (!held.advanced) {
        held.advanced = true;
        clock += held.elapsedMs;
        return;
      }
      // The actual acquisition loop must remain pending after observing the elapsed wait.
      waiting = undefined;
      await held.release();
    });
    const waitBudget = { remainingMs: 90_000 };
    let prepared: Awaited<ReturnType<typeof prepareSessionWorktree>> | undefined;
    try {
      await holdSource(31_000);
      prepared = await withinTest(
        prepareSessionWorktree({
          cfg,
          target: {
            agentId: "main",
            key: "agent:main:source-wait-budget",
            storePath: path.join(state.sessionsDir(), "sessions.sqlite"),
            projectId: project.id,
            sandboxRequired: true,
          },
          workspace,
          name: "source-wait-budget",
          baseRef: "HEAD",
          runSetupScript: false,
          signal,
          waitBudget,
        }),
        signal,
      );
      assert(prepared.ok, JSON.stringify(prepared));
      const { worktree, spawnedCwd, withCommit } = prepared.value;
      assert(worktree && spawnedCwd && withCommit, "Expected a source-bound completed checkout");
      expect(waitBudget.remainingMs).toBe(59_000);

      await holdSource(31_000);
      expect(
        await withinTest(
          withCommit(async (assertCurrent) => {
            assertCurrent();
            clock += 120_000;
            return fs.readFile(path.join(spawnedCwd, "README.md"), "utf8");
          }),
          signal,
        ),
      ).toBe("Preserved workspace.\n");
      expect(waitBudget.remainingMs).toBe(28_000);

      const release = await holdSource(28_001);
      const commit = vi.fn(async () => "must not run while source is held");
      await expect(withinTest(withCommit(commit), signal)).rejects.toThrow(
        /timed out waiting for capacity or checkout custody/,
      );
      expect(commit).not.toHaveBeenCalled();
      expect(waitBudget.remainingMs).toBe(0);
      await release();
      waiting = undefined;
      expect(
        await withCommit(async (assertCurrent) => {
          assertCurrent();
          return fs.readFile(path.join(spawnedCwd, "README.md"), "utf8");
        }),
      ).toBe("Preserved workspace.\n");
      expect(getRegistryWorktree(process.env, worktree.id)).toMatchObject({
        id: worktree.id,
        path: spawnedCwd,
        ownerId: "agent:main:source-wait-budget",
      });
      expect(waitBudget.remainingMs).toBe(0);
    } finally {
      waiting = undefined;
      for (const holder of holders) {
        holder.release();
      }
      await Promise.allSettled(holders.map((holder) => holder.settled));
      sleepSpy.mockRestore();
      clockSpy.mockRestore();
      if (prepared?.ok) {
        await prepared.value.rollback?.();
      }
    }
  });
});

async function prepareBinding(state: OpenClawTestState, shared: boolean) {
  await initializeWorkspace(state.workspaceDir);
  const project = await registerProjectRegistry({ path: state.workspaceDir });
  const cfg: OpenClawConfig = {
    agents: { defaults: { workspace: state.workspaceDir } },
    worktreeAcceleration: false,
  };
  setRuntimeConfigSnapshot(cfg);
  const target = {
    agentId: "main",
    sessionKey: "agent:main:final-bind",
    storePath: shared
      ? path.join(state.sessionsDir(), "sessions.sqlite")
      : resolveSessionStorePathCore(undefined, { agentId: "main" }),
  };
  const entry = { sessionId: "final-bind", updatedAt: 1 };
  await replaceSessionEntry(target, entry);
  const caller = new AbortController();
  const source = new AbortController();
  const selection = await selectStoredProjectRegistry(project.id, { signal: source.signal });
  assert(selection);
  const prepared = await prepareSessionWorktree({
    cfg,
    target: {
      ...target,
      key: target.sessionKey,
      entry,
      projectId: project.id,
      sandboxRequired: true,
    },
    workspace: state.workspaceDir,
    baseRef: "HEAD",
    runSetupScript: false,
    signal: caller.signal,
    commitGuard: () => caller.signal.throwIfAborted(),
    withSource: selection.withCurrent,
    withRollback: selection.withRollback,
  });
  assert(prepared.ok && prepared.value.withCommit, "Expected source-owned workspace preparation");
  const bind = () =>
    commitPreparedSessionWorkspace({
      prepared: prepared.value,
      target,
      signal: caller.signal,
      assertCurrent: () => caller.signal.throwIfAborted(),
      assertEntry: (current) => expect(current.sessionId).toBe(entry.sessionId),
      missingSessionMessage: "Session disappeared before binding",
    });
  const databasePath = shared
    ? target.storePath
    : resolveOpenClawAgentSqlitePath({ agentId: target.agentId, env: state.env });
  return { target, databasePath, prepared: prepared.value, caller, source, bind };
}

it.for([
  { cancellation: "caller", shared: false },
  { cancellation: "source", shared: true },
] as const)(
  "cancels final workspace binding on $cancellation loss before its writer releases",
  async ({ cancellation, shared }, { signal }) => {
    await withOpenClawTestState({ label: "worktree-bind-cancellation" }, async (state) => {
      const fixture = await prepareBinding(state, shared);
      const held = createRequestGate();
      const writer = runOpenClawAgentWriteAdmission(
        { agentId: fixture.target.agentId, path: fixture.databasePath },
        held.pause,
      );
      const queued = createDeferred<{ result: Promise<unknown> }>();
      const withCommit = fixture.prepared.withCommit!;
      fixture.prepared.withCommit = (bind) =>
        withCommit((...args) => {
          const result = bind(...args);
          queued.resolve({
            result: result.then(
              () => "unexpectedly bound",
              (error: unknown) => error,
            ),
          });
          return result;
        });
      let binding: Promise<unknown> | undefined;
      try {
        await withinTest(
          awaitGateBeforeSettlement(held.entered, writer, "Writer never entered"),
          signal,
        );
        binding = fixture.bind().catch((error: unknown) => error);
        const admission = await withinTest(
          awaitGateBeforeSettlement(queued.promise, binding, "Bind never reached the writer"),
          signal,
        );
        fixture[cancellation].abort(new Error("Workspace preparation cancelled"));
        // Cancel the queued write first; ownership reconciliation still settles after release.
        const error = await Promise.race([
          admission.result,
          nextEventLoopTurn().then(() => "cancelled write is still queued"),
        ]);
        expect(error).toBeInstanceOf(Error);
        expect(String(error)).toContain("Workspace preparation cancelled");
      } finally {
        held.release();
        await Promise.allSettled([writer, binding]);
        expect(loadSessionEntry(fixture.target)?.worktree).toBeUndefined();
      }
    });
  },
);

it.for([false, true])(
  "settles a started workspace binding before releasing source custody (cancel=%s)",
  async (cancel, { signal }) => {
    await withOpenClawTestState({ label: "worktree-bind-settlement" }, async (state) => {
      const fixture = await prepareBinding(state, false);
      const effect = createRequestGate();
      const enqueue = writerQueue.runQueuedStoreWrite;
      let gated = false;
      const observation = vi
        .spyOn(writerQueue, "runQueuedStoreWrite")
        .mockImplementation(<T>(params: Parameters<typeof enqueue<T>>[0]) => {
          if (
            gated ||
            params.storePath !== fixture.databasePath ||
            params.label !== "agent database write admission"
          ) {
            return enqueue(params);
          }
          gated = true;
          return enqueue({
            ...params,
            fn: async () => {
              const result = await params.fn();
              await effect.pause();
              return result;
            },
          });
        });
      let settled = false;
      const binding = fixture
        .bind()
        .then(
          (entry) => ({ entry }),
          (error: unknown) => ({ error }),
        )
        .finally(() => {
          settled = true;
        });
      try {
        await withinTest(
          awaitGateBeforeSettlement(effect.entered, binding, "Binding never committed"),
          signal,
        );
        expect(loadSessionEntry(fixture.target)?.worktree?.id).toBe(fixture.prepared.worktree?.id);
        if (cancel) {
          fixture.caller.abort(new Error("Cancelled after binding committed"));
        }
        await expect(
          withProjectCheckoutLifecycle(
            state.workspaceDir,
            { context: captureOpenClawStateWorkerContext(), waitMs: 0 },
            async () => {},
          ),
        ).rejects.toBeInstanceOf(ProjectCheckoutBusyError);
        expect(settled).toBe(false);
      } finally {
        effect.release();
        const outcome = await binding;
        observation.mockRestore();
        if (!cancel) {
          expect(outcome).toHaveProperty("entry.worktree.id", fixture.prepared.worktree?.id);
        }
        expect(loadSessionEntry(fixture.target)?.worktree?.id).toBe(fixture.prepared.worktree?.id);
      }
    });
  },
);
