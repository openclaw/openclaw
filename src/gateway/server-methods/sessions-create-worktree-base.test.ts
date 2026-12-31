import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test, vi } from "vitest";
import { captureMethodCall } from "../../../test/helpers/capture-method-call.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as repositorySetup from "../../agents/worktrees/repository-setup.js";
import { ManagedWorktreeService, managedWorktrees } from "../../agents/worktrees/service.js";
import {
  deleteSessionEntryLifecycle,
  loadSessionEntry,
  loadTranscriptEventsSync,
  patchSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { memorySessionActorOwners } from "../../config/sessions/session-actor-memory-owner.js";
import * as processes from "../../process/exec.js";
import * as cloneRuntime from "../../projects/project-clone-runtime.js";
import { refreshProjectClone } from "../../projects/project-clone.js";
import { registerProjectRegistry, removeProjectRegistry } from "../../projects/project-registry.js";
import { registerClonedProjectRegistry } from "../../projects/project-registry.test-support.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import {
  controlUiClient,
  initializeRepository,
  removeOwnedSessionWorktree,
  settleWorkspaceRuns,
  successfulSessionRequest as requestOk,
} from "../server.sessions.create.projects.test-support.js";
import { gatewayConnect } from "../server/client-fixtures.test-support.js";
import { sessionTitleRequests } from "../session-title-state.js";
import * as sessionStore from "../session-utils-store-worker.js";
import { dispatchInboundMessageMock, testState } from "../test-helpers.js";
import {
  directSessionReq,
  seedSessionTranscript,
  setupGatewaySessionsHandlerTestHarness,
} from "../test/server-sessions.test-helpers.js";
import type { GatewayClient } from "./client-types.js";
import * as sessionProject from "./session-create-project.js";

const tempDirs = createTempDirTracker();
const { createSessionStoreDir } = setupGatewaySessionsHandlerTestHarness();
const execFileAsync = promisify(execFile);
const git = (cwd: string, ...args: string[]) => execFileAsync("git", ["-C", cwd, ...args]);
const readSession = (storePath: string, sessionKey: string) =>
  loadSessionEntry({ agentId: "main", sessionKey, storePath });
type CreatedSession = { key: string; runId: string; sessionId: string; warnings?: string[] };
const createRun = (
  params: Record<string, unknown>,
  options: Parameters<typeof directSessionReq<CreatedSession>>[2],
) =>
  requestOk<CreatedSession>(
    "sessions.create",
    { agentId: "main", worktree: true, ...params },
    options,
  );
const sendRun = (
  sessionKey: string,
  message: string,
  idempotencyKey: string,
  options: Parameters<typeof directSessionReq>[2],
) => requestOk("chat.send", { agentId: "main", sessionKey, message, idempotencyKey }, options);
const gitUrl = "https://github.com/openclaw/openclaw.git";
const alternatePort = "https://github.com:8443/openclaw/openclaw.git";
const otherOrigin = "https://github.com/example/other.git";
const skippedWarning =
  "Repository setup was skipped because OpenClaw could not verify the selected repository. Check the repository and its Git origin before requesting a new worktree.";
const pendingWarning =
  "Repository setup is unconfirmed. Check the new worktree for the expected setup results before using it. If you disconnect, you may miss a warning.";
const projectCloneMocks = vi.hoisted(() => ({ materialize: vi.fn() }));

function operatorClient(scopes = ["operator.admin"]): GatewayClient {
  return {
    connId: "worktree-operator",
    connect: gatewayConnect(scopes, { id: "cli", mode: "cli" }),
  };
}

async function observeSetup(workspace: string, succeed = false) {
  const setup = path.join(workspace, ".openclaw", "worktree-setup.sh");
  await fs.mkdir(path.dirname(setup));
  await fs.writeFile(setup, "", { mode: 0o755 });
  const start = vi.fn();
  const run = processes.runCommandWithTimeout;
  const spy = vi
    .spyOn(processes, "runCommandWithTimeout")
    .mockImplementation(async (argv, options) => {
      if (path.basename(argv[0] ?? "") === "worktree-setup.sh") {
        start();
        if (succeed) {
          return {
            stdout: "",
            stderr: "",
            code: 0,
            signal: null,
            killed: false,
            termination: "exit",
          };
        }
        throw new Error("worktree setup interrupted");
      }
      return run(argv, options);
    });
  return { start, [Symbol.dispose]: () => spy.mockRestore() };
}

test.each([true, false])(
  "reports setup only when it starts (permission withdrawn: %s)",
  async (withdrawn) => {
    const { workspace } = await workspaceFixture("withdrawn-setup");
    const client = operatorClient();
    using setup = await observeSetup(workspace, true);
    const complete = repositorySetup.completeRepositoryWorktreeSetup;
    const progress: number[] = [];
    using preparation = vi
      .spyOn(repositorySetup, "completeRepositoryWorktreeSetup")
      .mockImplementationOnce((params, ...args) => {
        if (withdrawn) {
          client.connect.scopes = ["operator.write"];
        }
        return complete(
          {
            ...params,
            onProgress(phase) {
              if (phase === "setup") {
                progress.push(setup.start.mock.calls.length);
              }
              params.onProgress?.(phase);
            },
          },
          ...args,
        );
      });
    const key = "agent:main:dashboard:withdrawn-setup";
    try {
      await createRun({ key, worktreeName: "withdrawn" }, { client });
      expect(preparation.mock.calls[0]?.[3].runRepositorySetup).toBe(true);
      expect(setup.start).toHaveBeenCalledTimes(withdrawn ? 0 : 1);
      expect(progress).toEqual(withdrawn ? [] : [1]);
      expect(await managedWorktrees.findLiveByOwner("session", key)).toBeDefined();
    } finally {
      await removeOwnedSessionWorktree(key);
    }
  },
);

test.each([
  { caller: "direct admin", scopes: ["operator.admin"], setup: true },
  { caller: "synthetic admin", scopes: ["operator.admin"], synthetic: true, setup: false },
  { caller: "writer", scopes: ["operator.write"], setup: false },
  { caller: "sandboxed admin", scopes: ["operator.admin"], sandbox: true, setup: false },
])(
  "sessions.create prepares an explicit worktree for a $caller",
  async ({ scopes, synthetic, sandbox, setup }) => {
    const { workspace } = await workspaceFixture("worktree-setup", sandbox);
    using launch = await observeSetup(workspace, true);
    const key = "agent:main:dashboard:explicit-worktree";
    try {
      await createRun(
        { key, worktreeName: "explicit" },
        {
          client: {
            ...operatorClient(scopes),
            ...(synthetic ? { internal: { syntheticClient: true } } : {}),
          },
        },
      );
      expect(launch.start).toHaveBeenCalledTimes(setup ? 1 : 0);
      expect(await managedWorktrees.findLiveByOwner("session", key)).toBeDefined();
    } finally {
      await removeOwnedSessionWorktree(key);
    }
  },
);

function dashboardClient(scopes = ["operator.admin"]): GatewayClient {
  return { connId: "dashboard", connect: gatewayConnect(scopes) };
}

test.each(["ready", "deleted", "disconnected"] as const)(
  "blank project chat opens before checkout finishes (%s)",
  async (outcome) => {
    const { workspace, storePath } = await workspaceFixture("blank-project");
    const projectRoot = await initializeRepository(workspace, "app");
    const project = await registerProjectRegistry({ path: projectRoot });
    const key = "agent:main:dashboard:blank-project";
    const context = runContext();
    const connection = new AbortController();
    const client = { ...dashboardClient(), connectionSignal: connection.signal };
    const options = { client, context };
    const allocated = createDeferredCore<string>();
    const release = createDeferredCore();
    const create = captureMethodCall("createWithOutcome")(ManagedWorktreeService.prototype);
    using checkout = vi
      .spyOn(ManagedWorktreeService.prototype, "createWithOutcome")
      .mockImplementationOnce(async function (this: ManagedWorktreeService, params) {
        const result = await create(this, params);
        allocated.resolve(result.record.path);
        await release.promise;
        return result;
      });
    using preparation = vi.spyOn(sessionProject, "prepareSessionWorkspaceForRun");
    using reads = vi.spyOn(sessionStore, "loadGatewaySessionEntryReadOnlyInWorker");
    try {
      const created = await createRun(
        { key, projectId: project.id, worktreeBaseRef: "main" },
        options,
      );
      expect(created.key).toBe(key);
      expect(reads.mock.calls.filter(([request]) => request.key === key)).toHaveLength(1);
      expect(readSession(storePath, key)).toMatchObject({
        projectId: project.id,
        pendingWorktree: { baseRef: "main" },
      });
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
      expect(preparation).toHaveBeenCalledOnce();
      const ready: Promise<void> = preparation.mock.results[0]!.value;
      const directory = await Promise.race([allocated.promise, ready]);
      if (!directory) {
        throw new Error("Workspace preparation finished without allocating a checkout");
      }
      if (outcome === "deleted") {
        await deleteSessionEntryLifecycle({
          agentId: "main",
          storePath,
          target: { canonicalKey: key, storeKeys: [key] },
          archiveTranscript: false,
          expectedSessionId: created.sessionId,
        });
        expect(readSession(storePath, key)).toBeUndefined();
      } else if (outcome === "disconnected") {
        connection.abort();
      }
      release.resolve();
      if (outcome !== "ready") {
        await expect(ready).rejects.toThrow();
        expect(await managedWorktrees.findLiveByOwner("session", key)).toBeUndefined();
        await expect(fs.stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
        if (outcome === "deleted") {
          expect(readSession(storePath, key)).toBeUndefined();
        } else {
          expect(readSession(storePath, key)?.pendingWorktree?.baseRef).toBe("main");
        }
        return;
      }
      await ready;
      const saved = readSession(storePath, key);
      expect(saved?.pendingWorktree).toBeUndefined();
      expect(saved?.spawnedCwd).toBe(directory);
      expect(saved?.worktree?.id).toBeTruthy();
      expect(checkout).toHaveBeenCalledWith(
        expect.objectContaining({
          checkoutCommit: (await git(projectRoot, "rev-parse", "main")).stdout.trim(),
          checkoutFromRef: true,
          runSetupScript: false,
        }),
      );
      await sendRun(key, "start", "blank-project-first-send", options);
      await settleWorkspaceRuns(context, storePath, key);
      expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
      expect(checkout).toHaveBeenCalledOnce();
      expect(readSession(storePath, key)?.spawnedCwd).toBe(directory);
    } finally {
      release.resolve();
      await preparation.mock.results[0]?.value?.catch(() => undefined);
      await removeOwnedSessionWorktree(key);
    }
  },
);

test.each([
  { id: "openclaw-control-ui", mode: "webchat" },
  { id: "openclaw-linux", mode: "ui" },
  { id: "openclaw-browser-copilot", mode: "webchat" },
  { id: "test", mode: "test" },
] as const)("keeps $id worktree placement without requesting setup", async (info) => {
  const { workspace, storePath } = await workspaceFixture("placed-worktree");
  const key = "agent:main:dashboard:placed-worktree";
  using checkout = vi.spyOn(ManagedWorktreeService.prototype, "createWithOutcome");
  try {
    await createRun(
      { key, worktreeName: "placed", worktreeBaseRef: "main" },
      { client: { connId: "placed-operator", connect: gatewayConnect(["operator.admin"], info) } },
    );
    const owned = await managedWorktrees.findLiveByOwner("session", key);
    expect(owned?.branch).toContain("placed");
    expect(readSession(storePath, key)?.spawnedCwd).toBe(owned?.path);
    expect(checkout).toHaveBeenCalledWith(
      expect.objectContaining({
        checkoutCommit: (await git(workspace, "rev-parse", "main")).stdout.trim(),
        checkoutFromRef: true,
        runSetupScript: false,
      }),
    );
  } finally {
    await removeOwnedSessionWorktree(key);
  }
});

test.each([
  { selector: "project", worktree: undefined },
  { selector: "project", worktree: false },
  { selector: "folder", worktree: undefined },
  { selector: "folder", worktree: true },
] as const)(
  "sessions.create isolates a cloned project selected by $selector with worktree=$worktree",
  async ({ selector, worktree }) => {
    const { workspace, storePath } = await workspaceFixture("shared-clone");
    const projectRoot = await initializeRepository(workspace, "project");
    const project = await registerClonedProjectRegistry({
      path: projectRoot,
      name: "Shared clone",
      originUrl: gitUrl,
    });
    const key = "agent:main:dashboard:shared-clone";
    using preparation = vi.spyOn(sessionProject, "prepareSessionWorkspaceForRun");
    using checkout = vi.spyOn(ManagedWorktreeService.prototype, "createWithOutcome");
    try {
      const created = await requestOk(
        "sessions.create",
        {
          agentId: "main",
          key,
          ...(selector === "folder" ? { cwd: projectRoot } : { projectId: project.id }),
          worktree,
        },
        {
          client: worktree
            ? { connId: "restored-clone", connect: gatewayConnect(["operator.admin"]) }
            : operatorClient(),
        },
      );
      await preparation.mock.results[0]?.value;
      expect(created).not.toHaveProperty("warnings");
      expect(checkout).toHaveBeenCalledWith(expect.objectContaining({ runSetupScript: false }));
      const entry = readSession(storePath, key);
      expect(entry?.worktree?.id).toBeDefined();
      expect(entry?.projectId).toBe(project.id);
      const owned = await managedWorktrees.findLiveByOwner("session", key);
      expect(owned).toBeDefined();
      expect(entry?.spawnedCwd).toBe(owned?.path);
      expect(entry?.sessionRoot).toBe(owned?.path);
      expect(entry?.spawnedCwd).not.toBe(projectRoot);
      await fs.mkdir(path.join(entry!.spawnedCwd!, ".openclaw/tmp/build"), { recursive: true });
      await fs.writeFile(path.join(entry!.spawnedCwd!, ".openclaw/tmp/build/output"), "scratch");
      await expect(fs.stat(path.join(projectRoot, ".openclaw/tmp"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await removeOwnedSessionWorktree(key);
    }
  },
);

async function workspaceFixture(name: string, sandbox = false) {
  const root = tempDirs.make(`openclaw-session-${name}-`);
  const workspace = await initializeRepository(root, "workspace");
  testState.agentConfig = { workspace, ...(sandbox ? { sandbox: { mode: "all" as const } } : {}) };
  return { root, workspace, ...(await createSessionStoreDir()) };
}

async function cloneFixture(root: string) {
  const publisher = await initializeRepository(root, "publisher");
  const upstream = path.join(root, "upstream.git");
  const projectRoot = path.join(root, "project");
  await execFileAsync("git", ["clone", "--bare", publisher, upstream]);
  await execFileAsync("git", ["clone", "--no-local", upstream, projectRoot]);
  return { publisher, upstream, projectRoot };
}

function runContext() {
  dispatchInboundMessageMock.mockResolvedValue({
    queuedFinal: false,
    counts: { block: 0, final: 0, tool: 0 },
  });
  return { broadcast: vi.fn() };
}

function setupNoticeContext(client: GatewayClient) {
  const other = { ...operatorClient(), connId: "other-viewer" };
  const broadcastToConnIds = vi.fn();
  const context = {
    ...runContext(),
    broadcastToConnIds,
    getClientConnIds: (filter: (candidate: GatewayClient) => boolean) =>
      new Set([client, other].filter(filter).map((candidate) => candidate.connId)),
  };
  return {
    context,
    expectNotice: (created: CreatedSession, expected: boolean) => {
      const isNotice = ([event, payload]: unknown[]) =>
        event === "agent" &&
        typeof payload === "object" &&
        payload &&
        "stream" in payload &&
        payload.stream === "notice";
      expect(context.broadcast.mock.calls.filter(isNotice)).toHaveLength(0);
      const notices = broadcastToConnIds.mock.calls.filter(isNotice);
      expect(notices).toHaveLength(expected ? 1 : 0);
      if (expected) {
        expect(notices[0]).toEqual([
          "agent",
          expect.objectContaining({
            agentId: "main",
            sessionKey: created.key,
            sessionId: created.sessionId,
            runId: created.runId,
            data: { phase: "warning", message: skippedWarning },
          }),
          new Set(["worktree-operator"]),
          { sessionKeys: [created.key], agentId: "main" },
        ]);
      }
    },
  };
}

async function cleanupRun(
  context: ReturnType<typeof runContext>,
  storePath: string,
  sessionKey: string,
) {
  await settleWorkspaceRuns(context, storePath, sessionKey, true);
  await removeOwnedSessionWorktree(sessionKey);
}

vi.mock("../../projects/project-clone.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../projects/project-clone.js")>();
  return { ...actual, materializeProjectClone: projectCloneMocks.materialize };
});

afterEach(async () => {
  projectCloneMocks.materialize.mockReset();
  dispatchInboundMessageMock.mockReset();
  await closeStateDatabaseForTest();
  testState.agentConfig = undefined;
  tempDirs.cleanup();
});

test.each(["fresh", "retry"] as const)(
  "sessions.create validates a %s remote base",
  async (mode) => {
    const { root, storePath } = await workspaceFixture("remote-base");
    const { publisher, upstream, projectRoot } = await cloneFixture(root);
    const baseRef = mode === "retry" ? "origin/missing" : "origin/topic";
    if (mode === "retry") {
      const commit = (await git(projectRoot, "rev-parse", "HEAD")).stdout.trim();
      const branches = [
        "main",
        ...Array.from({ length: 7_850 }, (_, index) => String(index).padStart(65, "0")),
      ];
      for (const [directory, prefix] of [
        [upstream, "refs/heads"],
        [path.join(projectRoot, ".git"), "refs/remotes/origin"],
      ] as const) {
        await fs.writeFile(
          path.join(directory, "packed-refs"),
          branches
            .map((branch) => `${commit} ${prefix}/${branch}\n`)
            .toSorted()
            .join(""),
        );
      }
      const unrelated = await initializeRepository(root, "unrelated");
      await git(unrelated, "branch", "missing");
      await git(projectRoot, "remote", "set-url", "origin", unrelated);
    } else {
      await git(projectRoot, "update-ref", "refs/remotes/origin/topic", "HEAD");
      await git(projectRoot, "remote", "set-url", "origin", path.join(root, "unavailable.git"));
    }
    projectCloneMocks.materialize.mockResolvedValue(
      await registerClonedProjectRegistry({
        path: projectRoot,
        name: "Project",
        originUrl: mode === "retry" ? upstream : gitUrl,
      }),
    );
    const context = runContext();
    const options = { ...controlUiClient, context };
    const created = await createRun(
      { message: "start", projectGitUrl: gitUrl, worktreeBaseRef: baseRef },
      options,
    );
    const sessionKey = created.key;
    try {
      await settleWorkspaceRuns(context, storePath, sessionKey);
      if (mode === "retry") {
        expect(context.broadcast).toHaveBeenCalledWith(
          "chat",
          expect.objectContaining({
            runId: created.runId,
            sessionKey,
            state: "error",
            errorMessage: expect.stringContaining("does not resolve to a commit"),
          }),
          expect.anything(),
        );
        expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
        expect(readSession(storePath, sessionKey)?.pendingWorktree).toMatchObject({ baseRef });
        await fs.writeFile(path.join(publisher, "requested.txt"), "requested branch\n");
        await git(publisher, "add", "requested.txt");
        await git(publisher, "commit", "-m", "requested branch");
        const expectedCommit = (await git(publisher, "rev-parse", "HEAD")).stdout.trim();
        await git(publisher, "branch", "missing");
        await git(publisher, "push", upstream, "refs/heads/missing:refs/heads/missing");
        await sendRun(sessionKey, "retry", "retry-invalid-remote-base", options);
        await settleWorkspaceRuns(context, storePath, sessionKey);
        expect(readSession(storePath, sessionKey)).not.toHaveProperty("pendingWorktree");
        const owned = await managedWorktrees.findLiveByOwner("session", sessionKey);
        expect(owned).toBeDefined();
        expect((await git(owned!.path, "rev-parse", "HEAD")).stdout.trim()).toBe(expectedCommit);
        expect(await fs.readFile(path.join(owned!.path, "requested.txt"), "utf8")).toBe(
          "requested branch\n",
        );
      }
      expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
      expect((await managedWorktrees.findLiveByOwner("session", sessionKey))?.baseRef).toBe(
        baseRef,
      );
    } finally {
      await cleanupRun(context, storePath, sessionKey);
    }
  },
);
test("remote retry refresh does not mutate a registered project checkout", async () => {
  const root = tempDirs.make("openclaw-session-registered-project-refresh-");
  const { publisher, upstream, projectRoot } = await cloneFixture(root);
  const project = await registerProjectRegistry({ path: projectRoot, name: "Registered" });

  await git(publisher, "branch", "operator");
  await git(publisher, "push", upstream, "refs/heads/operator:refs/heads/operator");
  await refreshProjectClone(project);

  await expect(
    git(projectRoot, "rev-parse", "--verify", "refs/remotes/origin/operator"),
  ).rejects.toBeDefined();
});

test("blank project chat rejects unavailable projects and invalid selections before commit", async () => {
  const { workspace, storePath } = await workspaceFixture("blank-invalid");
  const projectRoot = await initializeRepository(workspace, "app");
  const project = await registerProjectRegistry({ path: projectRoot });
  const key = "agent:main:dashboard:blank-invalid";
  using checkout = vi.spyOn(ManagedWorktreeService.prototype, "createWithOutcome");
  for (const [client, selection, code, error] of [
    [dashboardClient(), { projectId: "missing" }, "INVALID_REQUEST", "unknown project id"],
    [dashboardClient(["operator.read"]), {}, "INVALID_REQUEST", "unknown project id"],
    [dashboardClient(), { worktreeBaseRef: "126887" }, "INVALID_REQUEST", "does not resolve"],
    [
      dashboardClient(["operator.write"]),
      { permissionMode: "full" },
      "FORBIDDEN",
      "operator.admin",
    ],
  ] as const) {
    const result = await directSessionReq(
      "sessions.create",
      { agentId: "main", key, projectId: project.id, worktree: true, ...selection },
      { client },
    );
    expect(result).toMatchObject({
      ok: false,
      error: { code, message: expect.stringContaining(error) },
    });
    expect(readSession(storePath, key)).toBeUndefined();
  }
  expect(checkout).not.toHaveBeenCalled();
});

test("sessions.create rejects an invalid worktree base before persisting the session", async () => {
  const { storePath } = await workspaceFixture("invalid-worktree-base");
  const sessionKey = "agent:main:dashboard:invalid-worktree-base";

  const created = await directSessionReq(
    "sessions.create",
    {
      agentId: "main",
      key: sessionKey,
      message: "start",
      worktree: true,
      worktreeBaseRef: "126887",
    },
    controlUiClient,
  );

  expect(created).toMatchObject({
    ok: false,
    error: {
      code: "INVALID_REQUEST",
      message: expect.stringContaining("does not resolve to a commit"),
    },
  });
  expect(readSession(storePath, sessionKey)).toBeUndefined();
  expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
});

test.each([
  { project: "registered replacement", deferred: false, allowed: false },
  { project: "registered missing", deferred: true, allowed: false },
  { project: "registered multiple", deferred: false, allowed: false },
  { project: "registered rewrite", deferred: true, allowed: false },
  { project: "registered launch", deferred: true, allowed: false },
  { project: "registered matching", deferred: false, allowed: true },
  { project: "registered file", deferred: true, allowed: true },
  { project: "other origin", deferred: false, allowed: false },
  { project: "other origin", deferred: true, allowed: false },
  { project: "missing origin", deferred: true, allowed: false },
  { project: "matching", deferred: true, allowed: true },
  { project: "local", deferred: true, allowed: true },
  { project: "local replacement", deferred: false, allowed: false },
  { project: "local multiple", deferred: true, allowed: false },
  { project: "local launch", deferred: true, allowed: false },
  { project: "removed", deferred: false, allowed: false },
  { project: "nondefault port", deferred: false, allowed: false },
  { project: "recorded port", deferred: true, allowed: false },
  { project: "multiple origins", deferred: false, allowed: false },
  { project: "rewrite at launch", deferred: true, allowed: false },
  { project: "rewrite and disconnect", deferred: true, allowed: false },
  { project: "rewrite and revoke", deferred: true, allowed: false },
  { project: "no script", deferred: true, allowed: false },
  { project: "no script", deferred: false, allowed: false },
] as const)(
  "project ID setup checks the selected checkout ($project, deferred: $deferred)",
  async ({ project, deferred, allowed }) => {
    const { root, storePath } = await workspaceFixture("project-identity");
    const repo = await initializeRepository(root, "selected");
    await git(repo, "branch", "base");
    const local = project.startsWith("local");
    if (local || project === "missing origin") {
      await git(repo, "config", "protocol.https.allow", "never");
      await git(repo, "remote", "remove", "origin");
      expect((await git(repo, "remote")).stdout.trim()).toBe("");
    } else if (project !== "registered file") {
      await git(repo, "config", "protocol.https.allow", "never");
      const origin = project === "nondefault port" ? alternatePort : gitUrl;
      const other = project === "other origin" || project === "no script";
      await git(repo, "remote", "set-url", "origin", other ? otherOrigin : origin);
    }
    const selected =
      local || project.startsWith("registered ")
        ? await registerProjectRegistry({ path: repo })
        : await registerClonedProjectRegistry({
            path: repo,
            name: "Selected",
            originUrl: project === "recorded port" ? alternatePort : gitUrl,
          });
    if (local) {
      expect(selected.originUrl).toBeUndefined();
    }
    if (project === "registered replacement" || project === "local replacement") {
      const replacement = await initializeRepository(root, "replacement");
      await git(replacement, "config", "protocol.https.allow", "never");
      await git(replacement, "remote", "set-url", "origin", otherOrigin);
      await git(replacement, "branch", "base");
      await fs.rename(repo, path.join(root, "original"));
      await fs.rename(replacement, repo);
    } else if (project === "local multiple") {
      await git(repo, "config", "--add", "remote.origin.url", otherOrigin);
      await git(repo, "config", "--add", "remote.origin.url", "");
      expect((await git(repo, "config", "--get", "remote.origin.url")).stdout.trim()).toBe("");
    } else if (project === "registered missing") {
      await git(repo, "remote", "remove", "origin");
    } else if (project === "registered multiple" || project === "multiple origins") {
      await git(repo, "remote", "set-url", "origin", otherOrigin);
      await git(repo, "remote", "set-url", "--add", "origin", gitUrl);
      expect((await git(repo, "remote", "get-url", "origin")).stdout.trim()).toBe(otherOrigin);
      expect((await git(repo, "config", "--get", "remote.origin.url")).stdout.trim()).toBe(gitUrl);
    } else if (project === "registered rewrite") {
      await git(repo, "config", `url.${otherOrigin}.insteadOf`, gitUrl);
    }
    const key = "agent:main:dashboard:project-identity";
    const client = operatorClient();
    const connection = new AbortController();
    client.connectionSignal = connection.signal;
    const { context, expectNotice } = setupNoticeContext(client);
    const onResponse = vi.fn();
    using setup = await observeSetup(repo, true);
    if (project === "no script") {
      await fs.unlink(path.join(repo, ".openclaw", "worktree-setup.sh"));
    }
    const complete = repositorySetup.completeRepositoryWorktreeSetup;
    using preparation = vi.spyOn(repositorySetup, "completeRepositoryWorktreeSetup");
    const lateChange = project.startsWith("rewrite") || project.endsWith(" launch");
    if (project === "removed" || lateChange) {
      preparation.mockImplementationOnce(async (...args) => {
        if (project === "removed") {
          expect(await removeProjectRegistry(selected)).toBe(true);
        } else if (project === "local launch") {
          const included = path.join(root, "destination.config");
          await git(repo, "config", "--file", included, "remote.origin.url", otherOrigin);
          await git(repo, "config", "includeIf.onbranch:openclaw/**.path", included);
          expect((await git(repo, "remote")).stdout.trim()).toBe("");
          expect(
            (await git(args[3].worktreePath, "remote", "get-url", "origin")).stdout.trim(),
          ).toBe(otherOrigin);
        } else {
          await git(repo, "config", `url.${otherOrigin}.insteadOf`, gitUrl);
        }
        const result = await complete(...args);
        if (project === "rewrite and disconnect") {
          connection.abort();
        } else if (project === "rewrite and revoke") {
          client.connect.scopes = ["operator.write"];
        }
        return result;
      });
    }
    try {
      const created = await createRun(
        {
          key,
          projectId: selected.id,
          worktreeName: "selected",
          worktreeBaseRef: "base",
          ...(deferred ? { message: "start" } : {}),
        },
        { client, context, onResponse },
      );
      if (deferred) {
        await settleWorkspaceRuns(context, storePath, key);
      }
      expect(readSession(storePath, key)).toMatchObject({
        projectId: selected.id,
        worktree: { repoRoot: repo },
      });
      if (project === "removed" || lateChange) {
        expect(preparation.mock.calls[0]?.[3].runRepositorySetup).toBe(true);
      }
      expect(setup.start).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(onResponse).toHaveBeenCalledTimes(1);
      if (deferred) {
        expect(onResponse).toHaveBeenCalledBefore(preparation);
      }
      if (project === "no script" || (allowed && !deferred)) {
        expect(created.warnings).toBeUndefined();
      } else {
        expect(created.warnings).toEqual([allowed || lateChange ? pendingWarning : skippedWarning]);
      }
      expectNotice(created, project.endsWith(" launch"));
    } finally {
      await cleanupRun(context, storePath, key);
    }
  },
);

test.each([
  { origin: "https:github.com/openclaw/openclaw.git", transport: "ssh", allowed: false },
  { origin: "https:/github.com/openclaw/openclaw.git", transport: "ssh", allowed: false },
  { origin: "https://github.com:443/OpenClaw/OpenClaw", transport: "https", allowed: true },
  { origin: "git@github.com:OpenClaw/OpenClaw.git", transport: "ssh", allowed: true },
  { origin: "ssh://git@github.com:22/openclaw/openclaw.git", transport: "ssh", allowed: true },
  { origin: gitUrl, transport: "https", allowed: false },
] as const)(
  "managed setup checks the Git transport and branch configuration for $origin",
  async ({ origin, transport, allowed }) => {
    const { root, storePath } = await workspaceFixture("setup-transport");
    const repo = await initializeRepository(root, "selected");
    await git(repo, "branch", "base");
    await git(repo, "config", "protocol.ssh.allow", "never");
    await git(repo, "config", "protocol.https.allow", "never");
    await git(repo, "remote", "set-url", "origin", origin);
    await expect(
      execFileAsync("git", ["-C", repo, "ls-remote", "origin"], {
        env: { ...process.env, GIT_ALLOW_PROTOCOL: "", LC_ALL: "C" },
      }),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining(`transport '${transport}' not allowed`),
    });
    const branchRewrite = origin === gitUrl;
    if (branchRewrite) {
      const included = path.join(root, "branch.config");
      await git(repo, "config", "--file", included, `url.${otherOrigin}.insteadOf`, gitUrl);
      await git(repo, "config", "includeIf.onbranch:openclaw/**.path", included);
    }
    const selected = await registerClonedProjectRegistry({
      path: repo,
      name: "Selected",
      originUrl: gitUrl,
    });
    const client = operatorClient();
    const { context, expectNotice } = setupNoticeContext(client);
    const key = "agent:main:dashboard:setup-transport";
    using launch = await observeSetup(repo, true);
    try {
      const created = await createRun(
        {
          key,
          projectId: selected.id,
          worktreeName: "transport",
          worktreeBaseRef: "base",
          ...(branchRewrite ? { message: "start" } : {}),
        },
        { client, context },
      );
      if (branchRewrite) {
        await settleWorkspaceRuns(context, storePath, key);
      }
      const owned = await managedWorktrees.findLiveByOwner("session", key);
      expect(owned).toBeDefined();
      expect((await git(repo, "remote", "get-url", "origin")).stdout.trim()).toBe(origin);
      expect((await git(owned!.path, "remote", "get-url", "origin")).stdout.trim()).toBe(
        branchRewrite ? otherOrigin : origin,
      );
      expect(launch.start).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(created.warnings).toEqual(
        allowed ? undefined : [branchRewrite ? pendingWarning : skippedWarning],
      );
      expectNotice(created, branchRewrite);
    } finally {
      await cleanupRun(context, storePath, key);
    }
  },
);

test.each([
  { origin: "missing", deferred: false, allowed: false },
  { origin: "other", deferred: true, allowed: false },
  { origin: "matching", deferred: true, allowed: true },
  { origin: "local", deferred: false, allowed: true },
] as const)(
  "nested cwd preserves the selected folder and verifies the source ($origin)",
  async ({ origin, deferred, allowed }) => {
    const { workspace, storePath } = await workspaceFixture("nested-clone");
    const repo = await initializeRepository(workspace, "selected");
    const cwd = path.join(repo, "packages", "app");
    await fs.mkdir(cwd, { recursive: true });
    await git(repo, "branch", "base");
    await git(repo, "config", "protocol.https.allow", "never");
    if (origin === "missing" || origin === "local") {
      await git(repo, "remote", "remove", "origin");
    } else {
      await git(repo, "remote", "set-url", "origin", origin === "matching" ? gitUrl : otherOrigin);
    }
    if (origin !== "local") {
      await registerClonedProjectRegistry({ path: repo, name: "Selected", originUrl: gitUrl });
    }
    const key = "agent:main:dashboard:nested-clone";
    const context = runContext();
    using setup = await observeSetup(repo, true);
    try {
      await createRun(
        {
          key,
          cwd,
          worktreeName: "nested",
          worktreeBaseRef: "base",
          ...(deferred ? { message: "start" } : {}),
        },
        { client: operatorClient(), context },
      );
      if (deferred) {
        await settleWorkspaceRuns(context, storePath, key);
      }
      const owned = await managedWorktrees.findLiveByOwner("session", key);
      expect(owned).toBeDefined();
      expect(readSession(storePath, key)).toMatchObject({
        spawnedCwd: path.join(owned!.path, "packages", "app"),
        worktree: { repoRoot: repo, canonicalWorkspaceDir: cwd },
      });
      expect(setup.start).toHaveBeenCalledTimes(allowed ? 1 : 0);
    } finally {
      await cleanupRun(context, storePath, key);
    }
  },
);

test.each([
  { origin: "wrong", nested: false, allowed: false },
  { origin: "review", nested: true, allowed: false },
  { origin: "main", nested: false, allowed: false },
  { origin: "openclaw/**", nested: true, allowed: false },
  { origin: "conflicting registrations", nested: false, allowed: false },
  { origin: "matching", nested: true, allowed: true },
  { origin: "linked only", nested: false, allowed: true },
  { origin: "registered local", nested: false, allowed: true },
  { origin: "registered new origin", nested: false, allowed: false },
  { origin: "registered over clone", nested: false, allowed: false },
  { origin: "local", nested: true, allowed: true },
] as const)(
  "linked checkout preserves cwd and checks managed origins ($origin)",
  async ({ origin, nested, allowed }) => {
    const { workspace, storePath } = await workspaceFixture("linked");
    const repo = await initializeRepository(workspace, "canonical");
    const linked = path.join(workspace, "linked");
    await git(repo, "branch", "base");
    await git(repo, "config", "protocol.https.allow", "never");
    await git(repo, "config", "core.hooksPath", path.join(workspace, "no-hooks"));
    await git(repo, "worktree", "add", "-b", "review", linked);
    if (origin === "local" || origin === "registered local" || origin === "registered new origin") {
      await git(repo, "remote", "remove", "origin");
    } else {
      const wrong = origin === "wrong" || origin === "registered over clone";
      await git(repo, "remote", "set-url", "origin", wrong ? otherOrigin : gitUrl);
      if (origin !== "linked only") {
        await registerClonedProjectRegistry({
          path: repo,
          name: "Canonical",
          originUrl: origin === "conflicting registrations" ? otherOrigin : gitUrl,
        });
      }
    }
    if (origin === "review" || origin === "main" || origin === "openclaw/**") {
      const include = path.join(workspace, "rewrite.config");
      await git(repo, "config", "--file", include, `url.${otherOrigin}.insteadOf`, gitUrl);
      await git(repo, "config", `includeIf.onbranch:${origin}.path`, include);
    }
    const project =
      origin === "conflicting registrations" || origin === "linked only"
        ? await registerClonedProjectRegistry({ path: linked, name: "Linked", originUrl: gitUrl })
        : origin.startsWith("registered ")
          ? await registerProjectRegistry({ path: linked })
          : undefined;
    if (origin === "registered new origin") {
      expect(project?.originUrl).toBeUndefined();
      const include = path.join(workspace, "linked.config");
      await git(repo, "config", "--file", include, "remote.origin.url", otherOrigin);
      await git(repo, "config", "includeIf.onbranch:review.path", include);
      expect((await git(repo, "remote")).stdout.trim()).toBe("");
      expect((await git(linked, "remote", "get-url", "origin")).stdout.trim()).toBe(otherOrigin);
    }
    const cwd = nested ? path.join(linked, "app") : linked;
    await fs.mkdir(cwd, { recursive: true });
    const key = "agent:main:dashboard:linked";
    const context = runContext();
    using setup = await observeSetup(linked, true);
    try {
      await createRun(
        {
          key,
          ...(project ? { projectId: project.id } : { cwd }),
          worktreeName: "linked",
          worktreeBaseRef: "base",
          ...(nested ? { message: "start" } : {}),
        },
        { client: operatorClient(), context },
      );
      if (nested) {
        await settleWorkspaceRuns(context, storePath, key);
      }
      const owned = await managedWorktrees.findLiveByOwner("session", key);
      expect(owned).toBeDefined();
      expect(readSession(storePath, key)).toMatchObject({
        spawnedCwd: nested ? path.join(owned!.path, "app") : owned!.path,
        worktree: { repoRoot: repo, canonicalWorkspaceDir: cwd },
      });
      if (origin === "review" || origin === "main" || origin === "openclaw/**") {
        for (const [directory, branch] of [
          [repo, "main"],
          [linked, "review"],
          [owned!.path, "openclaw/**"],
        ] as const) {
          expect((await git(directory, "remote", "get-url", "origin")).stdout.trim()).toBe(
            origin === branch ? otherOrigin : gitUrl,
          );
        }
      }
      expect(setup.start).toHaveBeenCalledTimes(allowed ? 1 : 0);
    } finally {
      await cleanupRun(context, storePath, key);
    }
  },
);

test.each(["direct", "deferred", "before launch"])(
  "a redirected local registration keeps the checkout and warns the requester (%s)",
  async (phase) => {
    const { root, storePath } = await workspaceFixture("redirected-registration");
    const selected = await initializeRepository(root, "selected");
    await git(selected, "remote", "remove", "origin");
    await git(selected, "branch", "base");
    const project = await registerProjectRegistry({ path: selected });
    expect(project.repoRoot).toBe(selected);
    using setup = await observeSetup(selected, true);
    const replacement = path.join(path.dirname(selected), "replacement");
    await fs.cp(selected, replacement, { recursive: true });
    const redirect = async () => {
      await fs.rename(selected, path.join(root, "original"));
      await fs.symlink(replacement, selected, process.platform === "win32" ? "junction" : "dir");
    };
    const key = "agent:main:dashboard:redirected-registration";
    const client = operatorClient();
    const { context, expectNotice } = setupNoticeContext(client);
    using checkout = vi.spyOn(ManagedWorktreeService.prototype, "createWithOutcome");
    if (phase === "before launch") {
      checkout.mockImplementationOnce(async function (this: ManagedWorktreeService, params) {
        expect(params.runSetupScript).toBe(true);
        await redirect();
        checkout.mockRestore();
        return this.createWithOutcome(params);
      });
    } else {
      await redirect();
    }
    try {
      const created = await createRun(
        {
          key,
          projectId: project.id,
          worktreeBaseRef: "base",
          worktreeName: "redirected",
          ...(phase === "direct" ? {} : { message: "start" }),
        },
        { client, context },
      );
      if (phase !== "direct") {
        await settleWorkspaceRuns(context, storePath, key);
      }
      expect(readSession(storePath, key)).toMatchObject({
        projectId: project.id,
        worktree: { repoRoot: replacement },
      });
      expect(setup.start).not.toHaveBeenCalled();
      expect(created.warnings).toEqual([
        phase === "before launch" ? pendingWarning : skippedWarning,
      ]);
      expectNotice(created, phase === "before launch");
    } finally {
      await cleanupRun(context, storePath, key);
    }
  },
);

test("a redirected workspace preserves checkout without starting the replacement setup", async () => {
  const { root, workspace, storePath } = await workspaceFixture("redirected");
  const replacement = await initializeRepository(root, "replacement");
  const link = path.join(root, "selected");
  const kind = process.platform === "win32" ? "junction" : "dir";
  await fs.symlink(workspace, link, kind);
  const key = "agent:main:dashboard:redirected";
  const context = runContext();
  using setup = await observeSetup(replacement, true);
  using checkout = vi.spyOn(ManagedWorktreeService.prototype, "createWithOutcome");
  checkout.mockImplementationOnce(async function (this: ManagedWorktreeService, params) {
    await fs.unlink(link);
    await fs.symlink(replacement, link, kind);
    checkout.mockRestore();
    return this.createWithOutcome(params);
  });
  try {
    await createRun(
      { key, cwd: link, worktreeName: "redirected", message: "start" },
      { client: operatorClient(), context },
    );
    await settleWorkspaceRuns(context, storePath, key);
    expect(readSession(storePath, key)?.worktree?.repoRoot).toBe(replacement);
    expect(setup.start).not.toHaveBeenCalled();
  } finally {
    await cleanupRun(context, storePath, key);
  }
});

test("a changed repository identity vetoes setup at the process boundary", async () => {
  const { root, workspace, storePath } = await workspaceFixture("changed-origin");
  const key = "agent:main:dashboard:changed-origin";
  const context = runContext();
  using setup = await observeSetup(workspace, true);
  const complete = repositorySetup.completeRepositoryWorktreeSetup;
  using preparation = vi
    .spyOn(repositorySetup, "completeRepositoryWorktreeSetup")
    .mockImplementationOnce(async (...args) => {
      await git(workspace, "remote", "set-url", "origin", path.join(root, "another.git"));
      return complete(...args);
    });
  try {
    await createRun(
      { key, worktreeName: "changed-origin", message: "start" },
      { client: operatorClient(), context },
    );
    await settleWorkspaceRuns(context, storePath, key);
    expect(preparation.mock.calls[0]?.[3].runRepositorySetup).toBe(true);
    expect(readSession(storePath, key)?.worktree).toBeDefined();
    expect(setup.start).not.toHaveBeenCalled();
  } finally {
    await cleanupRun(context, storePath, key);
  }
});

test("an explicit fork starts setup for the new child incarnation", async () => {
  const { workspace, storePath } = await workspaceFixture("fork-setup");
  const parentSessionKey = "agent:main:dashboard:fork-source";
  const key = "agent:main:dashboard:fork-child";
  const context = runContext();
  const client = operatorClient();
  const parent = await requestOk<{ sessionId: string }>(
    "sessions.create",
    { agentId: "main", key: parentSessionKey },
    { client },
  );
  await seedSessionTranscript({
    agentId: "main",
    sessionId: parent.sessionId,
    sessionKey: parentSessionKey,
    storePath,
    messages: [{ role: "user", content: "parent" }],
  });
  using setup = await observeSetup(workspace, true);
  try {
    await createRun(
      { key, parentSessionKey, fork: true, worktreeName: "fork-child", message: "start" },
      { client, context },
    );
    await settleWorkspaceRuns(context, storePath, key);
    const child = readSession(storePath, key);
    expect(child?.sessionId).not.toBe(parent.sessionId);
    expect(child?.worktree).toBeDefined();
    expect(setup.start).toHaveBeenCalledOnce();
  } finally {
    await cleanupRun(context, storePath, key);
  }
});

test("a changed pending checkout vetoes deferred setup at the process boundary", async () => {
  const { workspace, storePath } = await workspaceFixture("changed-pending");
  const sessionKey = "agent:main:dashboard:changed-pending";
  const context = runContext();
  using setup = await observeSetup(workspace, true);
  const complete = repositorySetup.completeRepositoryWorktreeSetup;
  using preparation = vi
    .spyOn(repositorySetup, "completeRepositoryWorktreeSetup")
    .mockImplementationOnce(async (...args) => {
      await patchSessionEntryCore({ agentId: "main", storePath, sessionKey }, (current) => {
        if (!current?.pendingWorktree?.setupConsent) {
          throw new Error("Expected the original pending checkout");
        }
        return { pendingWorktree: { ...current.pendingWorktree, name: "replacement" } };
      });
      return complete(...args);
    });
  try {
    await createRun(
      { key: sessionKey, worktreeName: "original", message: "start" },
      { client: operatorClient(), context },
    );
    await settleWorkspaceRuns(context, storePath, sessionKey);
    expect(preparation.mock.calls[0]?.[3].runRepositorySetup).toBe(true);
    expect(readSession(storePath, sessionKey)).toMatchObject({
      pendingWorktree: { name: "replacement" },
      status: "failed",
      lastRunError: expect.stringContaining("Session changed while preparing its project"),
    });
    expect(setup.start).not.toHaveBeenCalled();
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
  } finally {
    await cleanupRun(context, storePath, sessionKey);
  }
});

test.each(["fresh", "late reuse", "wrong origin", "requested port"] as const)(
  "deferred clone setup verifies the original project (%s)",
  async (kind) => {
    const { workspace, storePath } = await workspaceFixture("deferred-clone");
    const key = "agent:main:dashboard:deferred-clone";
    const client = operatorClient();
    const { context, expectNotice } = setupNoticeContext(client);
    const options = { client, context };
    await git(workspace, "branch", "base");
    await git(workspace, "config", "protocol.https.allow", "never");
    if (kind !== "wrong origin") {
      await git(workspace, "remote", "set-url", "origin", gitUrl);
    }
    const register = () =>
      registerClonedProjectRegistry({
        path: workspace,
        name: "Project",
        originUrl: gitUrl,
      });
    if (kind === "wrong origin" || kind === "requested port") {
      await register();
    }
    using setup = await observeSetup(workspace, kind !== "fresh");
    using clone = vi
      .spyOn(cloneRuntime, "cloneProjectCheckout")
      .mockImplementation(async ({ target }) => {
        await fs.cp(workspace, target, { recursive: true });
      });
    const { materializeProjectClone } = await vi.importActual<
      typeof import("../../projects/project-clone.js")
    >("../../projects/project-clone.js");
    projectCloneMocks.materialize.mockImplementation(
      async (...args: Parameters<typeof materializeProjectClone>) => {
        if (kind === "late reuse") {
          await register();
        }
        return materializeProjectClone(...args);
      },
    );
    try {
      const created = await createRun(
        {
          key,
          projectGitUrl: kind === "requested port" ? alternatePort : gitUrl,
          worktreeBaseRef: "base",
          worktreeName: "deferred",
          message: "start",
        },
        options,
      );
      await settleWorkspaceRuns(context, storePath, key);
      expect(clone).toHaveBeenCalledTimes(kind === "fresh" ? 1 : 0);
      if (kind === "fresh") {
        expect(readSession(storePath, key)).toMatchObject({
          lastRunError: expect.stringContaining("worktree setup interrupted"),
          pendingWorktree: { setupConsent: expect.any(String), baseCommit: expect.any(String) },
        });
        await sendRun(key, "retry", "retry-deferred-clone", options);
        await settleWorkspaceRuns(context, storePath, key);
      }
      expect(readSession(storePath, key)?.worktree).toBeDefined();
      expect(setup.start).toHaveBeenCalledTimes(kind === "fresh" ? 1 : 0);
      expect(created.warnings).toEqual([
        kind === "wrong origin" || kind === "requested port" ? skippedWarning : pendingWarning,
      ]);
      expectNotice(created, kind === "late reuse");
    } finally {
      await cleanupRun(context, storePath, key);
    }
  },
);

test.each([
  ["chat.send", "local"],
  ["chat.send", "remote"],
  ["chat.send", "incognito"],
  ["sessions.create", "local"],
] as const)(
  "%s keeps an accepted %s base pinned after setup fails and its branch moves",
  async (method, source) => {
    const { workspace, storePath: durablePath } = await workspaceFixture("pinned-worktree-base");
    const incognito = source === "incognito";
    const storePath = incognito
      ? resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main" })
      : durablePath;
    await git(workspace, "branch", "base");
    const acceptedCommit = (await git(workspace, "rev-parse", "base")).stdout.trim();
    using checkout = vi.spyOn(ManagedWorktreeService.prototype, "createWithOutcome");
    using setup = await observeSetup(workspace);
    if (source === "remote") {
      await git(workspace, "config", "protocol.https.allow", "never");
      await git(workspace, "remote", "set-url", "origin", gitUrl);
      projectCloneMocks.materialize.mockResolvedValue(
        await registerClonedProjectRegistry({
          path: workspace,
          name: "Pinned",
          originUrl: gitUrl,
        }),
      );
    }
    const context = runContext();
    const options = { client: operatorClient(), context };
    const created = await createRun(
      {
        message: "start",
        worktreeName: "pinned-base",
        incognito,
        worktreeBaseRef: "base",
        ...(source === "remote" ? { projectGitUrl: gitUrl } : {}),
      },
      options,
    );
    const sessionKey = created.key;
    try {
      await settleWorkspaceRuns(context, storePath, sessionKey);
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
      expect(readSession(storePath, sessionKey)).toMatchObject({
        status: "failed",
        lastRunError: expect.stringContaining("worktree setup interrupted"),
        pendingWorktree: {
          baseRef: "base",
          baseCommit: acceptedCommit,
          setupConsent: expect.any(String),
        },
      });
      expect(await managedWorktrees.findLiveByOwner("session", sessionKey)).toBeUndefined();
      expect(checkout).toHaveBeenCalledWith(
        expect.objectContaining({
          baseRef: "base",
          checkoutCommit: acceptedCommit,
          checkoutFromRef: true,
        }),
      );
      await git(workspace, "commit", "--allow-empty", "-m", "move base");
      await git(workspace, "branch", "-f", "base", "HEAD");
      if (method === "sessions.create") {
        await requestOk(method, { agentId: "main", key: sessionKey, message: "retry" }, options);
      } else {
        await sendRun(sessionKey, "retry", "retry-pinned-base", options);
      }
      await settleWorkspaceRuns(context, storePath, sessionKey);
      expect(checkout).toHaveBeenLastCalledWith(
        expect.objectContaining({
          baseRef: "base",
          checkoutCommit: acceptedCommit,
          checkoutFromRef: false,
        }),
      );
      expect(setup.start).toHaveBeenCalledOnce();
      expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
      const worktree = await managedWorktrees.findLiveByOwner("session", sessionKey);
      if (!worktree) {
        throw new Error("expected a managed worktree");
      }
      expect(worktree.baseRef).toBe("base");
      expect((await git(worktree.path, "rev-parse", "HEAD")).stdout.trim()).toBe(acceptedCommit);
      const saved = readSession(storePath, sessionKey);
      expect(saved?.worktree?.id).toBe(worktree.id);
      if (incognito) {
        expect(saved?.pendingWorktree).toBeUndefined();
      } else {
        expect(saved).not.toHaveProperty("pendingWorktree");
      }
    } finally {
      await cleanupRun(context, storePath, sessionKey);
      if (incognito) {
        memorySessionActorOwners.closeDatabase({ agentId: "main", path: storePath });
      }
    }
  },
);

test("sessions.create recovers a failed worktree in the same session with an explicit project", async () => {
  const root = tempDirs.make("openclaw-session-worktree-source-recovery-");
  const workspace = path.join(root, "workspace");
  await fs.mkdir(workspace);
  await execFileAsync("git", ["init", "-b", "main", workspace]);
  const repository = await initializeRepository(root, "project");
  const project = await registerProjectRegistry({ path: repository, name: "Recovery" });
  testState.agentConfig = { workspace };
  const { storePath } = await createSessionStoreDir();
  const context = runContext();
  const options = { ...controlUiClient, context };
  const created = await createRun({ message: "start" }, options);
  const sessionKey = created.key;
  const target = { agentId: "main", sessionKey, storePath };
  try {
    await settleWorkspaceRuns(context, storePath, sessionKey);
    const beforeTitle = loadSessionEntry(target)!;
    await sessionTitleRequests.get({ ...target, sessionId: beforeTitle.sessionId });
    const failed = loadSessionEntry(target)!;
    expect(failed).not.toHaveProperty("displayName");
    expect(failed.updatedAt).toBeGreaterThanOrEqual(beforeTitle.updatedAt);
    expect(failed).toMatchObject({
      status: "failed",
      lastRunError: expect.stringContaining("has no commits"),
      pendingWorktree: { workspace },
      titleFallbackReady: true,
    });
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    const transcriptScope = { ...target, sessionId: failed.sessionId };
    const history = loadTranscriptEventsSync(transcriptScope);
    const selection = { agentId: "main", key: sessionKey, projectId: project.id, worktree: true };
    const rejected = await directSessionReq(
      "sessions.create",
      { ...selection, worktreeBaseRef: "missing-base" },
      options,
    );
    expect(rejected.ok).toBe(false);
    expect(loadSessionEntry(target)).toEqual(failed);
    expect(loadTranscriptEventsSync(transcriptScope)).toEqual(history);
    const recovered = await directSessionReq("sessions.create", selection, options);
    expect(recovered.ok, JSON.stringify(recovered.error)).toBe(true);
    const bound = loadSessionEntry(target)!;
    expect(bound).not.toHaveProperty("displayName");
    expect(bound).toMatchObject({
      sessionId: failed.sessionId,
      titleFallbackReady: true,
      projectId: project.id,
      lastRunError: failed.lastRunError,
      worktree: { repoRoot: repository },
    });
    expect(bound.updatedAt).toBeGreaterThanOrEqual(failed.updatedAt);
    expect(bound).not.toHaveProperty("pendingWorktree");
    expect(bound).not.toHaveProperty("pendingProjectGitUrl");
    expect(loadTranscriptEventsSync(transcriptScope)).toEqual(history);
    await sendRun(sessionKey, "retry", "recovered-worktree-turn", options);
    await settleWorkspaceRuns(context, storePath, sessionKey);
    expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
    expect(loadSessionEntry(target)?.sessionId).toBe(failed.sessionId);
  } finally {
    await cleanupRun(context, storePath, sessionKey);
  }
});
