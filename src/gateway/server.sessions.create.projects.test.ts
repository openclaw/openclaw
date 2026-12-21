import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, test, vi } from "vitest";
import { captureMethodCall } from "../../test/helpers/capture-method-call.js";
import { awaitGateBeforeSettlement, withinTest } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import { createGitHubReadIdentity } from "../agents/github-read-identity.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { requireGit } from "../agents/worktrees/git.js";
import { createManagedWorktreeOwnerPolicy } from "../agents/worktrees/owner-protection.js";
import { getRegistryWorktree } from "../agents/worktrees/registry.test-support.js";
import { ManagedWorktreeService, managedWorktrees } from "../agents/worktrees/service.js";
import { materializeManagedWorktreeFixtures } from "../agents/worktrees/service.test-support.js";
import type { dispatchInboundMessage } from "../auto-reply/dispatch.js";
import { getRuntimeConfig } from "../config/io.js";
import {
  listSessionPendingInputs,
  loadTranscriptEventsSync,
  loadSessionEntry,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { onAgentEvent, type AgentEventPayload } from "../infra/agent-events.js";
import { readPersistedMediaFacts } from "../media/media-facts.js";
import { resolveMediaReferenceLocalPath } from "../media/media-reference.js";
import * as processes from "../process/exec.js";
import { ProjectCloneError } from "../projects/project-clone-runtime.js";
import * as cloneRuntime from "../projects/project-clone-runtime.js";
import { registerProjectRegistry } from "../projects/project-registry.js";
import { captureSessionControllerSettlement } from "../sessions/session-controller.lifecycle.js";
import { rpcSourceTesting } from "../sessions/session-lifecycle-admission.test-support.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import { getSessionRepositoryWorkspaceStore } from "../state/session-repository-workspaces.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { resolveLeastPrivilegeOperatorScopesForMethod } from "./method-scopes.js";
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import {
  pairedOperator,
  recoveryFixture,
  restoreFixture,
} from "./operator-run-recovery.test-support.js";
import { createRemoteControlUiIngressTestContext } from "./remote-control-ui.test-support.js";
import { createChatRunState } from "./server-chat-state.js";
import type { GatewayClient } from "./server-methods/client-types.js";
import { resolveInProcessGatewayDispatch } from "./server-plugin-in-process-authority.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import {
  controlUiClient,
  expectChatEvent,
  expectPreparedProject,
  initializeRepository,
  publishRepositoryFixtureCheckpoint,
  removeOwnedSessionWorktree,
  retryRemoteProjectSession,
  settleWorkspaceRuns,
  successfulSessionRequest as request,
} from "./server.sessions.create.projects.test-support.js";
import { gatewayConnect } from "./server/client-fixtures.test-support.js";
import { createRepositoryGatewayMovePreparation } from "./session-repository-materialization.js";
import {
  canInitializeSessionRepository,
  sessionWorktreeSetupRequest,
} from "./session-worktree-preparation.js";
import { dispatchInboundMessageMock, testState } from "./test-helpers.js";
import {
  directSessionReq,
  setupGatewaySessionsHandlerTestHarness,
} from "./test/server-sessions.test-helpers.js";
import { createWorkerSessionPlacementStore } from "./worker-environments/placement-store.js";
import * as repositoryIdentity from "./worker-environments/repository-github-identity.js";
import { syncSessionRepositoryWorkspace } from "./worker-environments/repository-workspace-startup.js";
import * as repositoryCheckpoints from "./worker-environments/session-repository-checkpoints.js";
import type { WorkerTunnelHandle } from "./worker-environments/tunnel-contract.js";
import { workerWorkspaceResultStaging } from "./worker-environments/workspace-result-staging.js";

const projectCloneMocks = vi.hoisted(() => ({
  assertSelected: vi.fn(),
  materialize: vi.fn(),
  prepareIdentity: vi.fn(),
}));
const titleMocks = vi.hoisted(() => ({ generate: vi.fn() }));

vi.mock("../auto-reply/reply/conversation-label-generator.js", () => ({
  generateConversationLabelWithFallback: titleMocks.generate,
}));

vi.mock("../projects/project-clone.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../projects/project-clone.js")>();
  return { ...actual, materializeProjectClone: projectCloneMocks.materialize };
});
vi.mock("./project-github-identity.js", () => ({
  prepareGatewayProjectGitHubIdentity: projectCloneMocks.prepareIdentity,
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const directoryLinkType = process.platform === "win32" ? "junction" : "dir";
afterEach(async () => {
  for (const mock of [
    titleMocks.generate,
    ...Object.values(projectCloneMocks),
    dispatchInboundMessageMock,
  ]) {
    mock.mockReset();
  }
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  testState.agentConfig = undefined;
});

const { createSessionStoreDir, withSessionTestState } = setupGatewaySessionsHandlerTestHarness();

const readReadme = (dir: string) => fs.readFile(path.join(dir, "README.md"), "utf8");
const readEntry = (storePath: string, sessionKey: string) =>
  loadSessionEntry({ agentId: "main", sessionKey, storePath });
const removeWorktree = (id: string) =>
  managedWorktrees.remove({ id, reason: "test-cleanup", allowSnapshotLoss: true });
function mockDispatch() {
  dispatchInboundMessageMock.mockResolvedValue({
    queuedFinal: false,
    counts: { block: 0, final: 0, tool: 0 },
  });
}
async function remoteProjectFixture<T = Awaited<ReturnType<typeof registerProjectRegistry>>>(
  prefix: string,
  options: { sandboxed?: boolean; alias?: boolean; recordInput?: boolean },
) {
  const root = tempDirs.make(prefix);
  const workspace = await initializeRepository(root, "workspace");
  const projectRoot = await initializeRepository(options.sandboxed ? workspace : root, "project");
  const selectedWorkspace = options.alias ? path.join(root, "workspace-alias") : workspace;
  if (options.alias) {
    await fs.symlink(workspace, selectedWorkspace, directoryLinkType);
  }
  testState.agentConfig = {
    workspace: selectedWorkspace,
    ...(options.sandboxed === undefined
      ? {}
      : { sandbox: { mode: options.sandboxed ? "all" : "off" } }),
  };
  const { storePath } = await createSessionStoreDir();
  const project = await registerProjectRegistry({ path: projectRoot, name: "Project" });
  const materialization = createDeferredCore<T>();
  const materializationStarted = createDeferredCore();
  projectCloneMocks.materialize.mockImplementationOnce(() => {
    materializationStarted.resolve();
    return materialization.promise;
  });
  if (options.recordInput) {
    projectCloneMocks.prepareIdentity.mockResolvedValue({
      token: "protected-native-token",
      assertSelected: projectCloneMocks.assertSelected,
    });
    dispatchInboundMessageMock.mockImplementation(async (params: unknown) => {
      const { replyOptions } = params as Parameters<typeof dispatchInboundMessage>[0];
      await replyOptions?.userTurnTranscriptRecorder?.persistApproved();
      return { queuedFinal: false, counts: { block: 0, final: 0, tool: 0 } };
    });
  } else {
    mockDispatch();
  }
  return { storePath, projectRoot, project, materialization, materializationStarted };
}

type CreatedSession = {
  entry: SessionEntry;
  key: string;
  runId: string;
  runStarted: boolean;
  sessionId: string;
};
function createSession(
  params: Record<string, unknown>,
  options: Parameters<typeof directSessionReq<CreatedSession>>[2] = controlUiClient,
) {
  return request<CreatedSession>("sessions.create", { agentId: "main", ...params }, options);
}
function createRemoteSession(context: Record<string, unknown>, params: Record<string, unknown>) {
  return createSession(
    {
      message: "Inspect the remote project",
      projectGitUrl: "https://github.com/openclaw/openclaw.git",
      ...params,
    },
    { ...controlUiClient, context },
  );
}

test.for([
  { mode: "ready", worktree: true, sandboxed: false, image: true, baseRef: "main" },
  { mode: "ready", worktree: false, sandboxed: true },
  { mode: "abort", worktree: true },
  { mode: "retry", worktree: false },
  { mode: "retry", worktree: true },
])(
  "remote project $mode (worktree=$worktree, sandboxed=$sandboxed)",
  async ({ mode, worktree, sandboxed, image, baseRef }, { signal: testSignal }) => {
    const ready = mode === "ready";
    if (ready) {
      vi.stubEnv("GH_TOKEN", "");
      vi.stubEnv("GITHUB_TOKEN", "");
    }
    const { storePath, projectRoot, project, materialization, materializationStarted } =
      await remoteProjectFixture(`openclaw-remote-${mode}-`, {
        sandboxed,
        alias: ready,
        recordInput: ready,
      });
    const attachments = image
      ? [
          {
            type: "image",
            mimeType: "image/png",
            fileName: "synthetic.png",
            content:
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/woAAn8B9FD5fHAAAAAASUVORK5CYII=",
          },
        ]
      : undefined;
    const broadcast = vi.fn();
    if (mode === "abort") {
      rpcSourceTesting.clear();
    }
    const chatRunState = mode === "abort" ? createChatRunState() : undefined;
    const dedupe = new Map();
    const context = {
      broadcast,
      ...(ready ? {} : { dedupe }),
      ...(chatRunState ? { chatRunState } : {}),
    };
    const events: AgentEventPayload[] = [];
    const unsubscribe = ready ? onAgentEvent((event) => events.push(event)) : () => {};
    let key: string | undefined;
    try {
      const created = await createRemoteSession(
        context,
        ready
          ? {
              ...(attachments ? { attachments } : {}),
              projectGitUrl: "git@github.com:OpenClaw/OpenClaw.git",
              ...(worktree
                ? { worktree: true, worktreeName: "remote-startup", worktreeBaseRef: baseRef }
                : {}),
            }
          : worktree
            ? { worktree: true, worktreeName: "retry-worktree" }
            : {},
      );
      key = created.key;
      const { runId, sessionId } = created;
      if (ready) {
        expect(created).toMatchObject({
          key: expect.any(String),
          runId: expect.any(String),
          runStarted: true,
          sessionId: expect.any(String),
        });
        expect(created?.entry).not.toHaveProperty("pendingProjectGitUrl");
        expect(created?.entry).not.toHaveProperty("pendingWorktree");
        expect(readEntry(storePath, key)).toMatchObject({
          sessionId,
          pendingProjectGitUrl: "https://github.com/openclaw/openclaw.git",
          ...(worktree ? { pendingWorktree: { baseRef } } : {}),
        });
        await withinTest(materializationStarted.promise, testSignal);
        expect(projectCloneMocks.materialize).toHaveBeenCalledOnce();
        expect(events).toContainEqual(
          expect.objectContaining({
            runId,
            stream: "run_status",
            data: expect.objectContaining({ phase: "preparing_workspace" }),
          }),
        );
        expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
        const transcriptScope = { agentId: "main", sessionKey: key, sessionId, storePath };
        const pending = await listSessionPendingInputs(transcriptScope);
        const committed = loadTranscriptEventsSync(transcriptScope)
          .map(asNullableRecord)
          .filter((event) => event?.type === "message");
        if (image) {
          expect(committed).toMatchObject([
            { message: { role: "user", idempotencyKey: `${runId}:user` } },
          ]);
          expect(pending).toEqual({ items: [], total: 0 });
          const startup = await request(
            "chat.startup",
            { sessionKey: key },
            { ...controlUiClient, context },
          );
          expect(startup).toMatchObject({
            messages: [{ role: "user" }],
            pendingInputs: { total: 0, items: [] },
          });
          expect(created).toMatchObject({ messageSeq: 1 });
          const media = readPersistedMediaFacts(
            expectDefined(asNullableRecord(committed[0]?.message), "committed initial input"),
          );
          expect(media).toMatchObject([{ contentType: "image/png" }]);
          expect(await fs.readFile(await resolveMediaReferenceLocalPath(media![0]!.url!))).toEqual(
            Buffer.from(attachments![0]!.content, "base64"),
          );
        }

        materialization.resolve(project);
        await settleWorkspaceRuns(context, storePath, key);
        const error = broadcast.mock.calls.find(
          ([event, payload]) => event === "chat" && payload.state === "error",
        );
        expect(error?.[1]).toBeUndefined();
        expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
        const transcript = loadTranscriptEventsSync(transcriptScope).map(asNullableRecord);
        expect(
          transcript.filter((event) => asNullableRecord(event?.message)?.role === "user"),
        ).toHaveLength(1);
        expect(transcript.at(-1)).toMatchObject({ message: { idempotencyKey: `${runId}:user` } });
        expect(await listSessionPendingInputs(transcriptScope)).toEqual({ items: [], total: 0 });
        if (image) {
          expect(transcript.at(-1)?.id).toBe(committed[0]?.id);
          const persistedMessage = expectDefined(
            asNullableRecord(transcript.at(-1)?.message),
            "persisted initial input",
          );
          expect(readPersistedMediaFacts(persistedMessage)).toEqual(
            readPersistedMediaFacts(
              expectDefined(asNullableRecord(committed[0]?.message), "committed initial input"),
            ),
          );
        }
        const prepared = readEntry(storePath, key);
        expectPreparedProject(prepared, sessionId, project, projectRoot);
        expect((await managedWorktrees.findLiveByOwner("session", key))?.baseRef).toBe(
          baseRef ?? "origin/main",
        );
        expect(await readReadme(prepared!.spawnedCwd!)).toBe("project\n");
        await removeWorktree(prepared!.worktree!.id);
      } else if (mode === "abort") {
        expect(created?.runStarted).toBe(true);
        await withinTest(materializationStarted.promise, testSignal);
        expect(projectCloneMocks.materialize).toHaveBeenCalledOnce();
        const signal = rpcSourceTesting.get(runId)?.input.abortSignal;
        expect(signal).toBeInstanceOf(AbortSignal);
        expect(projectCloneMocks.materialize).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ signal }),
        );
        expect(signal?.aborted).toBe(false);
        expect(dispatchInboundMessageMock).not.toHaveBeenCalled();

        const aborted = await request<{ aborted: boolean; runIds: string[] }>(
          "chat.abort",
          { agentId: "main", sessionKey: key, runId },
          { ...controlUiClient, context },
        );
        expect(aborted).toMatchObject({ aborted: true, runIds: [runId] });
        expect(signal?.aborted).toBe(true);
        expectChatEvent(broadcast, { runId, sessionKey: key, state: "aborted" });

        materialization.resolve(project);
        await settleWorkspaceRuns(context, storePath, key);
        expect(dedupe.get(`chat:${runId}`)).toMatchObject({
          payload: { runId, summary: "aborted" },
        });
        expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
        expect(readEntry(storePath, key)).toMatchObject({
          sessionId,
          pendingProjectGitUrl: "https://github.com/openclaw/openclaw.git",
        });
        expect(readEntry(storePath, key)?.projectId).toBe(undefined);
        expect(chatRunState!.runs.get(runId)?.abortMarker).toBeDefined();
      } else {
        expect(created).toMatchObject({ runStarted: true, runId: expect.any(String) });
        const entryAfterCreation = readEntry(storePath, key);
        const failureMessage =
          "Git clone could not reach GitHub. Check the Gateway network connection and retry.";
        const retainedCause = expect.stringContaining(failureMessage);
        const desktopNotice = "Git clone could not reach GitHub.";
        await withinTest(materializationStarted.promise, testSignal);
        materialization.reject(new ProjectCloneError("network", failureMessage));
        await settleWorkspaceRuns(context, storePath, key);
        expectChatEvent(broadcast, {
          runId,
          sessionKey: key,
          state: "error",
          errorMessage: expect.stringContaining(failureMessage),
        });
        expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
        expect(readEntry(storePath, key)).toMatchObject({ sessionId });
        expect(readEntry(storePath, key)?.status).not.toBe("running");
        const entryAfterFailure = readEntry(storePath, key);
        for (const method of ["chat.startup", "chat.history"] as const) {
          const history = await request(method, { sessionKey: key }, controlUiClient);
          expect(history).toMatchObject({
            sessionInfo: {
              sessionId,
              status: "failed",
              hasActiveRun: false,
              lastRunId: runId,
              lastRunError: retainedCause,
            },
            messages: [
              expect.objectContaining({ role: "user" }),
              expect.objectContaining({
                role: "custom",
                customType: "run-failed-before-reply",
                display: true,
                content: failureMessage,
              }),
            ],
          });
        }

        expect(
          loadTranscriptEventsSync({ agentId: "main", sessionKey: key, sessionId, storePath }),
        ).toContainEqual(
          expect.objectContaining({
            type: "custom_message",
            customType: "run-failed-before-reply",
            details: { runId, error: retainedCause, desktopNotice },
          }),
        );

        if (!worktree) {
          await replaceSessionEntry(
            { agentId: "main", sessionKey: key, storePath },
            { ...entryAfterFailure!, pendingWorktree: undefined },
          );
        }
        if (worktree) {
          const retryFailure =
            "GitHub denied access to this repository. Ask the Gateway operator to check the configured GitHub credential and repository access before retrying.";
          projectCloneMocks.materialize.mockRejectedValueOnce(
            new ProjectCloneError("auth_required", retryFailure),
          );
          await retryRemoteProjectSession(key, "remote-project-failed-retry", context);
          await settleWorkspaceRuns(context, storePath, key);
          const history = await request("chat.history", { sessionKey: key }, controlUiClient);
          expect(history).toMatchObject({
            sessionInfo: {
              sessionId,
              status: "failed",
              hasActiveRun: false,
              lastRunId: "remote-project-failed-retry",
              lastRunError: expect.stringContaining("GitHub denied access"),
            },
          });
          expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
        }
        const retriedMaterialization = createDeferredCore<typeof project>();
        projectCloneMocks.materialize.mockReturnValueOnce(retriedMaterialization.promise);
        const restartedContext = { broadcast, dedupe: new Map() };

        try {
          const retried = await retryRemoteProjectSession(
            key,
            "remote-project-retry",
            restartedContext,
          );
          expect(retried).toMatchObject({
            runId: "remote-project-retry",
            status: "started",
          });
          await vi.waitFor(() =>
            expect(projectCloneMocks.materialize).toHaveBeenCalledTimes(worktree ? 3 : 2),
          );
          expect(readEntry(storePath, key)?.lastRunError).toBe(undefined);
          expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
          for (const entry of [entryAfterCreation, entryAfterFailure, readEntry(storePath, key)]) {
            expect(entry).toMatchObject({
              sessionId,
              pendingProjectGitUrl: "https://github.com/openclaw/openclaw.git",
            });
          }

          retriedMaterialization.resolve(project);
          await settleWorkspaceRuns(restartedContext, storePath, key);
          const error = broadcast.mock.calls.find(
            ([event, payload]) =>
              event === "chat" &&
              payload.runId === "remote-project-retry" &&
              payload.state === "error",
          );
          expect(error?.[1]).toBeUndefined();
          expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
          const preparedEntry = readEntry(storePath, key);
          expectPreparedProject(preparedEntry, sessionId, project, projectRoot);
          expect(preparedEntry).not.toHaveProperty("pendingProjectGitUrl");
          expect(preparedEntry).not.toHaveProperty("pendingWorktree");
          if (preparedEntry?.worktree) {
            await removeWorktree(preparedEntry.worktree.id);
          }
        } finally {
          retriedMaterialization.resolve(project);
          await settleWorkspaceRuns(restartedContext, storePath, key, true);
        }
      }
    } finally {
      materialization.resolve(project);
      await settleWorkspaceRuns(context, storePath, key, true);
      unsubscribe();
    }
  },
);

test.for([false, true])(
  "concurrent sends retain one bound worktree after deferred setup (abort first=%s)",
  async (abortFirst, { signal }) => {
    const root = tempDirs.make("openclaw-session-worktree-concurrent-");
    const workspace = await initializeRepository(root, "workspace");
    testState.agentConfig = { workspace };
    const { storePath } = await createSessionStoreDir();
    const marker = path.join(workspace, ".openclaw", "worktree-setup.sh");
    await fs.mkdir(path.dirname(marker));
    await fs.writeFile(marker, "", { mode: 0o755 });
    const setup = createEnteredGate();
    const isSetup = (argv: readonly string[]) =>
      path.basename(argv[0] ?? "") === "worktree-setup.sh";
    let setupSignal: AbortSignal | undefined;
    const run = processes.runCommandWithTimeout;
    using command = vi
      .spyOn(processes, "runCommandWithTimeout")
      .mockImplementation(async (argv, options) => {
        if (!isSetup(argv)) {
          return run(argv, options);
        }
        if (typeof options === "number" || !options.signal) {
          throw new Error("Setup did not receive the run's cancellation signal");
        }
        setupSignal = options.signal;
        await withinTest(setup.wait(), setupSignal);
        return {
          code: 0,
          stdout: "",
          stderr: "",
          signal: null,
          killed: false,
          termination: "exit",
        };
      });
    const context = {
      broadcast: vi.fn(),
      chatRunState: createChatRunState(),
      dedupe: new Map(),
    };
    const options = {
      client: {
        connId: "concurrent-operator",
        connect: gatewayConnect(["operator.admin"], { id: "cli", mode: "cli" }),
      },
      context,
    };
    mockDispatch();
    let key: string | undefined;
    try {
      const created = await createSession(
        {
          message: "Start during setup",
          worktree: true,
          worktreeBaseRef: "main",
          label: "Concurrent setup",
        },
        options,
      );
      expect(created?.runStarted).toBe(true);
      key = created.key;
      await withinTest(
        awaitGateBeforeSettlement(
          setup.entered,
          Promise.resolve(
            captureSessionControllerSettlement({ scope: storePath, identities: [key] }),
          ),
          "setup did not start",
        ),
        signal,
      );
      expect(setupSignal?.aborted).toBe(false);
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
      expect(readEntry(storePath, key)?.pendingWorktree).toMatchObject({
        baseRef: "main",
        baseCommit: expect.any(String),
      });
      await request(
        "chat.send",
        {
          agentId: "main",
          sessionKey: key,
          message: "Continue after setup",
          idempotencyKey: "second-worktree-send",
        },
        options,
      );
      if (abortFirst) {
        await request("chat.abort", { sessionKey: key, runId: created.runId }, options);
        expect(setupSignal?.aborted).toBe(true);
      }
      setup.release();
      await settleWorkspaceRuns(context, storePath, key);
      expect(command.mock.calls.filter(([argv]) => isSetup(argv))).toHaveLength(1);
      expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(abortFirst ? 1 : 2);
      const entry = readEntry(storePath, key);
      expect(entry).not.toHaveProperty("pendingWorktree");
      expect(entry?.worktree?.canonicalWorkspaceDir).toBe(workspace);
      const owned = await managedWorktrees.findLiveByOwner("session", key!);
      expect(owned?.id).toBe(entry?.worktree?.id);
      await expect(readReadme(entry!.spawnedCwd!)).resolves.toBe("workspace\n");
      expect(
        context.broadcast.mock.calls.filter(
          ([event, payload]) => event === "chat" && payload.state === "error",
        ),
      ).toEqual([]);
    } finally {
      setup.release();
      await settleWorkspaceRuns(context, storePath, key, true);
      await removeOwnedSessionWorktree(key);
    }
  },
);

test("sessions.create rejects conflicting, unsupported, and invalid remote project preparation before admission", async () => {
  const root = tempDirs.make("openclaw-session-remote-project-invalid-");
  const workspace = await initializeRepository(root, "workspace");
  testState.agentConfig = { workspace };
  await createSessionStoreDir();
  const validRemote = "https://github.com/openclaw/openclaw.git";
  const existing = await createSession({ key: "agent:main:existing-project-session" });

  for (const params of [
    { message: "Start", projectGitUrl: validRemote, projectId: "workspace:main" },
    { message: "Start", projectGitUrl: validRemote, cwd: workspace },
    { message: "Start", projectGitUrl: "file:///tmp/untrusted-project" },
    { message: "Start", projectGitUrl: "https://token@github.com/openclaw/openclaw.git" },
    { key: existing?.key, message: "Start", projectGitUrl: validRemote },
  ]) {
    const created = await directSessionReq(
      "sessions.create",
      { agentId: "main", ...params },
      controlUiClient,
    );
    expect(created, JSON.stringify(params)).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
  }

  expect(projectCloneMocks.materialize).not.toHaveBeenCalled();
  expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
});

test("chat.send visibly rejects corrupt persisted project intent without default-workspace dispatch", async () => {
  const root = tempDirs.make("openclaw-session-remote-project-corrupt-");
  testState.agentConfig = { workspace: await initializeRepository(root, "workspace") };
  const { storePath } = await createSessionStoreDir();
  const created = await createSession({ key: "agent:main:corrupt-project-session" });
  const sessionKey = created.key;
  const entry = readEntry(storePath, sessionKey);
  expect(entry).toBeDefined();
  await replaceSessionEntry(
    { agentId: "main", sessionKey, storePath },
    { ...entry!, pendingProjectGitUrl: "https://token@github.com/openclaw/openclaw.git" },
  );
  const broadcast = vi.fn();
  const context = { broadcast };

  await request(
    "chat.send",
    {
      agentId: "main",
      sessionKey,
      message: "Do not use the default workspace",
      idempotencyKey: "corrupt-project-intent",
    },
    { ...controlUiClient, context },
  );
  await settleWorkspaceRuns(context, storePath, sessionKey);
  expectChatEvent(broadcast, {
    runId: "corrupt-project-intent",
    sessionKey,
    state: "error",
    errorMessage: expect.stringContaining("Saved project repository is invalid"),
  });
  expect(projectCloneMocks.materialize).not.toHaveBeenCalled();
  expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
});

test("sessions.create isolates a remote project outside a sandboxed agent workspace", async () => {
  const root = tempDirs.make("openclaw-session-remote-project-sandbox-");
  const workspace = await initializeRepository(root, "workspace");
  const outside = await initializeRepository(root, "outside");
  testState.agentConfig = { workspace, sandbox: { mode: "all" } };
  const { storePath } = await createSessionStoreDir();
  const project = await registerProjectRegistry({ path: outside, name: "Outside" });
  const materialization = createDeferredCore<typeof project>();
  projectCloneMocks.materialize.mockReturnValueOnce(materialization.promise);
  const broadcast = vi.fn();
  const context = { broadcast };
  mockDispatch();

  let key: string | undefined;
  try {
    const created = await createRemoteSession(context, {
      message: "Inspect the sandboxed project",
    });
    expect(created.runStarted).toBe(true);
    const { runId } = created;
    key = created.key;
    await vi.waitFor(() => expect(projectCloneMocks.materialize).toHaveBeenCalledOnce());
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();

    materialization.resolve(project);
    await settleWorkspaceRuns(context, storePath, key);
    expectChatEvent(broadcast, { runId, sessionKey: key, state: "final" });
    expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
    const prepared = readEntry(storePath, key);
    expect(prepared?.projectId).toBe(project.id);
    expect(prepared?.worktree?.id).toBeDefined();
    expect(prepared?.spawnedCwd).not.toBe(outside);
    expect(readEntry(storePath, key)?.status).not.toBe("running");
  } finally {
    materialization.resolve(project);
    await settleWorkspaceRuns(context, storePath, key, true);
    await removeOwnedSessionWorktree(key);
  }
});

test.each(["workspace", "registered"])(
  "sessions.create starts in a sandboxed %s project through a workspace alias",
  async (kind) => {
    const root = tempDirs.make("openclaw-session-workspace-project-");
    const workspace = path.join(root, "workspace");
    const alias = path.join(root, "workspace-alias");
    await fs.mkdir(workspace);
    await fs.symlink(workspace, alias, directoryLinkType);
    testState.agentConfig = { workspace: alias, sandbox: { mode: "all" } };
    const { storePath } = await createSessionStoreDir();
    const projectRoot =
      kind === "workspace" ? workspace : await initializeRepository(workspace, "project");
    const projectId =
      kind === "workspace"
        ? "workspace:main"
        : (await registerProjectRegistry({ path: projectRoot })).id;

    const created = await createSession(
      { projectId },
      { client: { connect: { scopes: ["operator.write"] } } as never },
    );
    expect(created?.entry).toMatchObject({
      sessionRoot: projectRoot,
      spawnedCwd: projectRoot,
    });
    expect(loadSessionEntry({ sessionKey: created.key, storePath })).toMatchObject({
      sessionRoot: projectRoot,
      spawnedCwd: projectRoot,
    });
  },
);

test("sessions.create with an empty message preserves its owned checkout above the 100 cleanup target", async () => {
  await withSessionTestState(
    { layout: "state-only", prefix: "openclaw-session-worktree-target-" },
    async (state) => {
      const workspace = await initializeRepository(state.root, "workspace");
      const projectRoot = await initializeRepository(state.root, "project");
      await requireGit(projectRoot, ["tag", "selected-base"]);
      const baseCommit = await requireGit(projectRoot, ["rev-parse", "selected-base"]);
      await fs.writeFile(path.join(projectRoot, "README.md"), "newer project head\n");
      await requireGit(projectRoot, ["commit", "-am", "advance main beyond selected base"]);
      testState.agentConfig = { workspace };
      const { storePath } = await createSessionStoreDir();
      const project = await registerProjectRegistry({ path: projectRoot, name: "Project" });
      const kept = await materializeManagedWorktreeFixtures({
        env: state.env,
        stateDir: state.stateDir,
        repoRoot: workspace,
        names: Array.from({ length: 100 }, (_, index) => `kept-${index}`),
        now: Date.now(),
      });
      const key = "agent:main:worktree-above-cleanup-target";
      const scope = { agentId: "main", sessionKey: key, storePath };
      const originalCreate = captureMethodCall("createWithOutcome")(
        ManagedWorktreeService.prototype,
      );
      using _ = vi
        .spyOn(ManagedWorktreeService.prototype, "createWithOutcome")
        .mockImplementationOnce(async function (this: ManagedWorktreeService, params) {
          const outcome = await originalCreate(this, params);
          const record = outcome.record;
          expect(loadSessionEntry(scope)).toBeUndefined();
          expect(
            await managedWorktrees.gc(createManagedWorktreeOwnerPolicy(getRuntimeConfig())),
          ).toMatchObject({ removed: [] });
          expect(await managedWorktrees.findLiveByOwner("session", key)).toEqual(record);
          expect(await readReadme(record.path)).toBe("project\n");
          return outcome;
        });
      const created = await request<{
        key: string;
        runStarted: boolean;
        worktree: { id: string; path: string; branch: string };
      }>(
        "sessions.create",
        {
          key,
          agentId: "main",
          message: "",
          projectId: project.id,
          worktree: true,
          worktreeBaseRef: "selected-base",
        },
        controlUiClient,
      );
      expect(created).toMatchObject({ key, runStarted: false });
      const worktree = created.worktree;
      const original = expectDefined(loadSessionEntry(scope), "created project session");
      expect(original).toMatchObject({
        projectId: project.id,
        sessionRoot: worktree.path,
        spawnedCwd: worktree.path,
        worktree: { id: worktree.id, repoRoot: projectRoot, canonicalWorkspaceDir: projectRoot },
      });
      expect(await managedWorktrees.findLiveByOwner("session", key)).toMatchObject({
        id: worktree.id,
        repoRoot: projectRoot,
        baseRef: "selected-base",
      });
      expect(
        await managedWorktrees.gc(createManagedWorktreeOwnerPolicy(getRuntimeConfig())),
      ).toMatchObject({ removed: [] });
      expect(getRegistryWorktree(process.env, worktree.id)).toBeDefined();
      expect(await requireGit(worktree.path, ["rev-parse", "HEAD"])).toBe(baseCommit);
      expect(await requireGit(worktree.path, ["branch", "--show-current"])).toBe(worktree.branch);
      expect(await readReadme(worktree.path)).toBe("project\n");
      expect(await managedWorktrees.listRegistryRecords()).toHaveLength(101);
      for (const record of kept) {
        expect(getRegistryWorktree(process.env, record.id)).toEqual(record);
        expect(await readReadme(record.path)).toBe("workspace\n");
      }
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    },
  );
});

test.each([
  {
    name: "projectId with raw placement",
    params: [
      { projectId: "workspace:main", cwd: "/tmp/repo" },
      { projectId: "workspace:main", execNode: "macbook" },
    ],
    message: "sessions.create projectId cannot be combined with cwd or execNode",
  },
  {
    name: "unknown project",
    params: [{ projectId: "missing" }],
    message: "unknown project id: missing",
  },
])("sessions.create rejects $name", async ({ params, message }) => {
  for (const value of params) {
    expect(await directSessionReq("sessions.create", value)).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST", message },
    });
  }
});

test("sessions.create reports an unavailable registered project with truthful recovery guidance", async () => {
  const root = tempDirs.make("openclaw-session-stale-project-");
  const repo = await initializeRepository(root, "project");
  const project = await registerProjectRegistry({ path: repo });
  await fs.rm(repo, { recursive: true, force: true });

  const created = await directSessionReq("sessions.create", { projectId: project.id });
  expect(created.ok).toBe(false);
  expect(created.error?.code).toBe("UNAVAILABLE");
  expect(created.error?.message).toMatch(
    /; update the agent workspace path or re-register the project$/u,
  );
});

async function expectRepositoryDispatch(
  session: CreatedSession,
  repository: Parameters<typeof syncSessionRepositoryWorkspace>[0]["repository"],
  allowed: boolean,
) {
  using identity = vi.spyOn(repositoryIdentity, "prepareRepositoryGitHubIdentity");
  identity.mockResolvedValue(
    createGitHubReadIdentity({
      token: undefined,
      selection: { source: "anonymous" },
      assertSelected() {},
      readToken: async () => undefined,
    }),
  );
  const syncWorkspace = vi
    .fn<WorkerTunnelHandle["syncWorkspace"]>()
    .mockRejectedValue(new Error("inert worker"));
  const start = (runSetupScript: boolean, setupDisabled = false) =>
    syncSessionRepositoryWorkspace({
      repository,
      sessionKey: session.key,
      sessionId: session.sessionId,
      agentId: "main",
      generation: 1,
      runSetupScript,
      setupDisabled,
      assertCurrent() {},
      tunnel: {
        environmentId: "repository-environment",
        ownerEpoch: 1,
        runWorkspaceCommand: vi.fn(),
        stop: vi.fn(),
        syncWorkspace,
        quiesceWorkspace: vi.fn(),
        reconcileWorkspace: vi.fn(),
      },
    });
  if (allowed) {
    await expect(start(false)).rejects.toThrow("requires administrator authorization");
    expect(syncWorkspace).not.toHaveBeenCalled();
  }
  for (const disabled of [false, true]) {
    await expect(start(true, disabled)).rejects.toThrow("inert worker");
    expect(syncWorkspace.mock.lastCall?.[0].source).toMatchObject({
      kind: "repository",
      runSetupScript: allowed && !disabled,
    });
  }
}

test.each([
  { sourceIngress: "control-ui", scope: "operator.admin", sandboxed: false, remote: false },
  { sourceIngress: "control-ui", scope: "operator.write", sandboxed: false, remote: false },
  { sourceIngress: "internal", scope: "operator.admin", sandboxed: true, remote: false },
  { sourceIngress: "control-ui", scope: "operator.admin", sandboxed: false, remote: true },
  { sourceIngress: "control-ui", scope: "operator.write", sandboxed: false, remote: true },
] as const)(
  "repository setup requires creation and worker dispatch authority ($sourceIngress, $scope, sandboxed: $sandboxed, remote: $remote)",
  async ({ sourceIngress, scope, sandboxed, remote }) => {
    await withSessionTestState(
      { layout: "state-only", prefix: "openclaw-repository-setup-" },
      async ({ stateDir, workspaceDir }) => {
        testState.agentConfig = {
          workspace: workspaceDir,
          sandbox: { mode: sandboxed ? "all" : "off" },
        };
        await createSessionStoreDir();
        const profileId = ensureProfileForEmail("worker@example.test").id;
        const operator = await recoveryFixture(stateDir, profileId, {
          config: getRuntimeConfig(),
          device: pairedOperator(),
          sourceIngress,
          scopes: [scope],
        });
        expect(operator.snapshot.sourceIngress).toBe(sourceIngress);
        operator.client.internal = {
          ...operator.client.internal,
          operatorAccessAuthority: null,
          remoteIngressPrincipal: remote
            ? createRemoteControlUiIngressTestContext({
                principal: { kind: "person", profileId },
                operatorScopeCeiling: [scope],
              }).resolvePrincipal()
            : undefined,
        };
        using checkout = vi.spyOn(ManagedWorktreeService.prototype, "createWithOutcome");
        const session = await createSession(
          { repository: { url: "https://github.com/example/worker-fixture.git", ref: "main" } },
          { client: operator.client, hasCurrentClientAuthority: () => true },
        );
        const repository = expectDefined(
          await getSessionRepositoryWorkspaceStore().get(session.entry.repositoryWorkspaceId!),
          "repository",
        );
        const allowed = scope === "operator.admin";
        expect(repository.runSetupScript).toBe(allowed);
        await expectRepositoryDispatch(session, repository, allowed);
        expect(checkout).not.toHaveBeenCalled();
      },
    );
  },
);

test("principal-bound requests keep worker setup separate from direct and fallback host checkout", async () => {
  await withSessionTestState(
    { layout: "state-only", prefix: "remote-repository-" },
    async ({ workspaceDir }) => {
      const workspace = await initializeRepository(workspaceDir, "remote");
      testState.agentConfig = { workspace };
      await createSessionStoreDir();
      const profileId = ensureProfileForEmail("remote@example.test").id;
      const controller = new AbortController();
      const ingress = createRemoteControlUiIngressTestContext({
        principal: { kind: "person", profileId },
        operatorScopeCeiling: ["operator.admin"],
        signal: controller.signal,
      });
      const principal = ingress.resolvePrincipal();
      const client: GatewayClient = {
        connectionSignal: principal.signal,
        connect: gatewayConnect([...principal.scopes], { id: "gateway-client", mode: "backend" }),
        authenticatedUserProfile: principal.authenticatedUserProfile,
        preparedSessionProfile: principal.preparedSessionProfile,
        internal: {
          authenticatedOperator: true,
          remoteIngressPrincipal: principal,
          operatorDeviceTokenIdentity: null,
          operatorRoleActor: principal.operatorRoleActor,
          operatorAccessAuthority: null,
          pluginRuntimeOwnerId: principal.pluginId,
        },
      };
      const hasCurrentClientAuthority = () => !principal.signal.aborted;
      const captured = expectDefined(
        await prepareGatewayOperatorRunAuthority({
          client,
          context: createContext([], getRuntimeConfig),
          hasCurrentClientAuthority,
          invocationAuthority: { assertCurrent: principal.assertCurrent, signal: principal.signal },
        }),
        "remote operator",
      );
      try {
        const { authority } = captured;
        client.internal = { ...client.internal, operatorRunAuthority: authority };
        const caller = { runId: "worker", authority, client, getCurrentConfig: getRuntimeConfig };
        expect(canInitializeSessionRepository(caller)).toBe(true);
        expect(sessionWorktreeSetupRequest(caller)).toBe(false);
        expect(canInitializeSessionRepository({ ...caller, authority: undefined })).toBe(false);
        expect(
          canInitializeSessionRepository({
            ...caller,
            client: {
              ...client,
              connect: gatewayConnect(["operator.write"], {
                id: "gateway-client",
                mode: "backend",
              }),
            },
          }),
        ).toBe(false);
        for (const internal of [
          { syntheticClient: true as const },
          { remoteIngressPrincipal: { ...principal, bindingId: "replaced" } },
          { remoteIngressPrincipal: { ...principal, scopes: ["operator.write"] } },
          {
            remoteIngressPrincipal: {
              ...principal,
              assertCurrent: () => {
                throw new Error("revoked");
              },
            },
          },
        ]) {
          expect(
            canInitializeSessionRepository({
              ...caller,
              client: { ...client, internal: { ...client.internal, ...internal } },
            }),
          ).toBe(false);
        }
        const options = { client, hasCurrentClientAuthority };
        using checkout = vi.spyOn(ManagedWorktreeService.prototype, "createWithOutcome");
        const direct = await createSession({ worktree: true, worktreeName: "remote" }, options);
        try {
          expect(checkout).toHaveBeenCalledWith(expect.objectContaining({ runSetupScript: false }));
        } finally {
          await removeOwnedSessionWorktree(direct.key);
        }
        const session = await createSession(
          { repository: { url: "https://github.com/example/remote.git" } },
          options,
        );
        const store = getSessionRepositoryWorkspaceStore();
        const repository = expectDefined(
          await store.get(session.entry.repositoryWorkspaceId!),
          "remote workspace",
        );
        expect(repository.runSetupScript).toBe(true);
        const baseCommit = await requireGit(workspace, ["rev-parse", "HEAD"]);
        const baseManifestHash = `sha256:${"a".repeat(64)}`;
        const bound = await store.bindBase({
          workspaceId: repository.workspaceId,
          expectedRevision: repository.revision,
          baseCommit,
          baseManifestHash,
          assertCurrent() {},
        });
        expect(bound).toMatchObject({ baseCommit, baseManifestHash, runSetupScript: true });
        using identity = vi.spyOn(repositoryIdentity, "prepareRepositoryGitHubIdentity");
        identity.mockResolvedValue(
          createGitHubReadIdentity({
            token: undefined,
            selection: { source: "anonymous" },
            assertSelected() {},
            readToken: async () => undefined,
          }),
        );
        using head = vi.spyOn(cloneRuntime, "readProjectCheckoutRemoteHead");
        head.mockResolvedValue(undefined);
        projectCloneMocks.materialize.mockResolvedValue(
          await registerProjectRegistry({ path: workspace }),
        );
        const fallback = createRepositoryGatewayMovePreparation({
          placements: createWorkerSessionPlacementStore(),
          getConfig: getRuntimeConfig,
          environments: {
            get: () => undefined,
            ensureRetainedRunning: async () => {
              throw new Error("unexpected wake");
            },
            startTunnel: async () => {
              throw new Error("unexpected tunnel");
            },
          },
        });
        checkout.mockClear().mockRejectedValueOnce(new Error("intercepted fallback checkout"));
        await expect(
          fallback({
            sessionId: session.sessionId,
            sessionKey: session.key,
            agentId: "main",
            assertCurrent() {},
          }),
        ).rejects.toThrow("intercepted fallback checkout");
        expect(checkout).toHaveBeenCalledWith(
          expect.objectContaining({ checkoutCommit: baseCommit, runSetupScript: false }),
        );
        controller.abort();
        expect(canInitializeSessionRepository(caller)).toBe(false);
      } finally {
        captured.release();
      }
    },
  );
});

test.each(
  [
    { source: "fresh", scope: "operator.admin", allowed: true },
    { source: "checkpoint", scope: "operator.admin", allowed: true },
    { source: "checkpoint", scope: "operator.write", allowed: false },
    { source: "fresh", scope: "operator.write", allowed: false },
    { source: "parent denied", scope: "operator.admin", allowed: false },
    { source: "unadmitted", scope: "operator.admin", allowed: false },
    { source: "restricted", scope: "operator.admin", allowed: false },
    { source: "other caller", scope: "operator.admin", allowed: false },
    { source: "required profile", scope: "operator.admin", allowed: false },
  ].flatMap((row) => {
    const inherited = { ...row, explicit: false };
    return row.source === "checkpoint"
      ? [inherited]
      : [
          inherited,
          { ...row, explicit: true, allowed: row.allowed || row.source === "parent denied" },
        ];
  }),
)(
  "worker repository children ($source, $scope, explicit URL: $explicit)",
  async ({ source, scope, allowed, explicit }) => {
    const initialized = source === "checkpoint";
    await withSessionTestState(
      { layout: "state-only", prefix: "openclaw-repository-child-" },
      async (state) => {
        const workspace = path.join(state.root, "non-git");
        await fs.mkdir(workspace);
        testState.agentConfig = { workspace };
        const { storePath } = await createSessionStoreDir();
        using checkout = vi
          .spyOn(ManagedWorktreeService.prototype, "createWithOutcome")
          .mockRejectedValue(new Error("Unexpected host checkout"));
        const parentAllowed = source !== "parent denied";
        const connect = gatewayConnect([parentAllowed ? "operator.admin" : "operator.write"], {
          id: "cli",
          mode: "cli",
        });
        const parentKey = "agent:main:dashboard:repository-parent";
        const parent = await createSession(
          {
            key: parentKey,
            repository: { url: "https://github.com/example/spawn-fixture.git", ref: "main" },
          },
          { client: { connId: "repository-operator", connect } },
        );
        const store = getSessionRepositoryWorkspaceStore();
        let original = (await store.get(parent.entry.repositoryWorkspaceId!))!;
        expect(original.runSetupScript).toBe(parentAllowed);
        if (initialized) {
          original = await publishRepositoryFixtureCheckpoint(store, original, workspace);
        }
        const operator = await recoveryFixture(
          state.stateDir,
          ensureProfileForEmail("spawner@example.test").id,
          {
            config: getRuntimeConfig(),
            device: pairedOperator(),
            scopes: [scope],
          },
        );
        using admitted = await restoreFixture(operator);
        const caller = {
          agentId: "main",
          sessionKey: source === "other caller" ? "agent:main:dashboard:other" : parentKey,
          assertCurrent: vi.fn(),
        };
        const repository = explicit
          ? { url: "https://github.com/example/selected.git", ref: "feature" }
          : undefined;
        const selection = {
          parentSessionKey: parentKey,
          spawnDepth: 1,
          label: "Repository child",
          ...(repository
            ? { repository, titleSource: "Inspect selected repository" }
            : { worktree: true }),
        };
        const { client } = await withGatewayToolCallerIdentity(
          { ...caller, operatorAuthority: admitted.authority },
          () =>
            resolveInProcessGatewayDispatch("sessions.create", selection, {
              resolveGatewayContext: () => operator.context,
              forceSyntheticClient: true,
              syntheticScopeMode: source === "restricted" ? "exact" : "minimum",
              syntheticScopes: resolveLeastPrivilegeOperatorScopesForMethod(
                "sessions.create",
                selection,
              ),
              operatorRoleActor: { kind: "system" },
              agentToolCaller: caller,
              sessionCreation: {
                via: "spawn",
                actor: { type: "agent", id: "main" },
                requesterSessionKey: parentKey,
                inheritedToolPolicy: { version: 1, allow: ["read"], deny: [] },
              },
            }),
        );
        expect(client.connect.scopes?.includes("operator.admin")).toBe(
          scope === "operator.admin" && source !== "restricted",
        );
        if (source === "unadmitted") {
          client.internal = {
            ...client.internal,
            operatorRunAuthority: undefined,
            operatorRoleActor: { kind: "system" },
          };
        }
        const context =
          source === "required profile"
            ? {
                getRuntimeConfig: () => ({
                  ...getRuntimeConfig(),
                  cloudWorkers: { requiredProfile: "development" },
                }),
                workerPlacementDispatchService: { withRequiredSession: vi.fn() },
              }
            : undefined;
        const child = await createSession(selection, { client, context });
        expect(caller.assertCurrent).toHaveBeenCalled();
        expect(child.entry.repositoryWorkspaceId).not.toBe(original.workspaceId);
        expect(child.entry.worktree).toBeUndefined();
        expect(readEntry(storePath, child.key)?.pendingWorktree).toBeUndefined();
        const childWorkspace = expectDefined(
          await store.get(child.entry.repositoryWorkspaceId!),
          "child repository",
        );
        expect(childWorkspace).toMatchObject({
          agentId: "main",
          sessionKey: child.key,
          url: repository?.url ?? original.url,
          requestedRef: repository?.ref ?? original.requestedRef,
          baseCommit: original.baseCommit,
          checkpointRef: initialized ? expect.any(String) : null,
          runSetupScript: allowed,
        });
        expect(childWorkspace.diskAuthority).toBeUndefined();
        await expectRepositoryDispatch(child, childWorkspace, allowed && !initialized);
        expect(checkout).not.toHaveBeenCalled();
        expect(await store.get(original.workspaceId)).toEqual(original);
        expect(projectCloneMocks.materialize).not.toHaveBeenCalled();
        if (repository) {
          if (source === "fresh" && allowed) {
            const direct = await createSession(
              { repository },
              {
                client: {
                  ...client,
                  internal: {
                    ...client.internal,
                    sessionCreation: undefined,
                    agentToolCaller: undefined,
                  },
                },
              },
            );
            expect((await store.get(direct.entry.repositoryWorkspaceId!))?.runSetupScript).toBe(
              false,
            );
            const key = "agent:main:dashboard:revoked-repository";
            caller.assertCurrent.mockImplementation(() => {
              throw new Error("Spawn requester revoked");
            });
            const denied = await directSessionReq(
              "sessions.create",
              { ...selection, key },
              { client },
            ).catch((error: unknown) => ({ ok: false, error }));
            expect(denied).toMatchObject({
              ok: false,
              error: { message: "Spawn requester revoked" },
            });
            expect(readEntry(storePath, key)).toBeUndefined();
            expect(await store.find({ agentId: "main", sessionKey: key })).toBeUndefined();
            expect(checkout).not.toHaveBeenCalled();
          }
          return;
        }
        for (const options of [
          { worktreeName: "override" },
          { worktreeBaseRef: "main" },
          { message: "Run locally" },
        ]) {
          const result = await directSessionReq(
            "sessions.create",
            { ...selection, ...options },
            { client },
          );
          expect(result).toMatchObject({
            ok: false,
            error: {
              code: "INVALID_REQUEST",
              message:
                "message" in options
                  ? "Create the repository helper without an initial turn, dispatch it with sessions.dispatch, then send the message with sessions.send."
                  : "Inherited repository helpers use the accepted base; omit worktreeName and worktreeBaseRef.",
            },
          });
        }
        if (initialized) {
          const copied = await repositoryCheckpoints.readSessionRepositoryArtifacts({
            store,
            workspaceId: child.entry.repositoryWorkspaceId!,
            previewPath: "parent.txt",
            assertCurrent() {},
          });
          expect(copied.preview).toEqual(new Uint8Array(Buffer.from("accepted parent bytes\n")));
          const key = "agent:main:subagent:repository-source";
          let completedCopies = 0;
          const stage = workerWorkspaceResultStaging.stageWorkerWorkspaceResult;
          const copy = vi
            .spyOn(workerWorkspaceResultStaging, "stageWorkerWorkspaceResult")
            .mockImplementation(async (params) => {
              await replaceSessionEntry(
                { agentId: "main", sessionKey: parentKey, storePath },
                { ...parent.entry, sessionId: "reassigned-parent" },
              );
              const result = await stage(params);
              completedCopies++;
              return result;
            });
          try {
            const denied = await directSessionReq(
              "sessions.create",
              { ...selection, key },
              { client },
            ).catch((error: unknown) => ({ ok: false, error }));
            expect(denied).toMatchObject({
              ok: false,
              error: { message: "Spawn parent repository changed; retry from its current session" },
            });
            expect(readEntry(storePath, key)).toBeUndefined();
            expect(await store.find({ agentId: "main", sessionKey: key })).toBeUndefined();
            expect(await store.get(original.workspaceId)).toEqual(original);
            expect(copy).toHaveBeenCalledTimes(1);
            expect(completedCopies).toBe(0);
          } finally {
            copy.mockRestore();
          }
        }
      },
    );
  },
);
