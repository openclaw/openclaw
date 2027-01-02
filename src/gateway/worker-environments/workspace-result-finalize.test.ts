import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { makeAgentUserMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { requireGit } from "../../agents/worktrees/git.js";
import {
  patchSessionEntryCore,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { runNodeWorkerWorkspaceTransfer } from "../../node-host/node-worker-transfer-client.js";
import { NodeWorkerWorkspaceRuntime } from "../../node-host/node-worker-workspace.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import { loadWorkspaceSkills } from "../../skills/loading/workspace-skill-loader.js";
import { buildSkillSnapshot } from "../../skills/loading/workspace-skill-prompt.js";
import { createCommandResult } from "../../test-utils/npm-spec-install-test-helpers.js";
import type { NodeWorkerWorkspaceRetainEntry } from "../../worker/node-workspace-retain-protocol.js";
import { coordinate } from "./placement-dispatch-coordinator.test-support.js";
import { advancePlacementFixtureToActive } from "./placement-test-fixtures.js";
import type { WorkerWorkspaceTunnelHandle } from "./tunnel-contract.js";
import {
  ENVIRONMENT_ID,
  MANIFEST_REF,
  OWNER_EPOCH,
  SESSION_ID,
  attachedEnvironment,
  cleanupWorkerTurnLauncherTest,
  database,
  pairedDeviceEnvironment,
  placements,
  readWorkerTurnTranscriptStorageRows,
  reconcileUnchangedLocalWorkspace,
  root,
  seedActivePlacement,
  sessionTarget,
  setupWorkerTurnLauncherTest,
  turn,
} from "./worker-turn-launcher.test-support.js";
import { withWorkerTurnTranscriptDatabase } from "./worker-turn-transcript-target.js";
import { WorkerWorkspaceRemoteChangedError } from "./workspace-finalize.js";
import { captureWorkspaceManifest } from "./workspace-manifest-worker.js";
import { serializeWorkerWorkspaceManifest } from "./workspace-manifest.js";
import { createWorkerWorkspaceOperationCoordinator } from "./workspace-operation-coordinator.js";
import {
  executeRemoteExecTurn as executeRemoteExecTurnCore,
  reconcileWorkspaceAfterTurn as reconcileWorkspaceAfterTurnCore,
} from "./workspace-result-finalize.js";
import { workerWorkspaceResultStaging } from "./workspace-result-staging.js";
import { REMOTE_WORKSPACE_MANIFEST_JS } from "./workspace-sync-scripts.js";

function workspaceTunnel(
  overrides: Partial<WorkerWorkspaceTunnelHandle>,
): WorkerWorkspaceTunnelHandle {
  return {
    environmentId: ENVIRONMENT_ID,
    ownerEpoch: OWNER_EPOCH,
    runWorkspaceCommand: vi.fn(),
    quiesceWorkspace: async () => ({ assertActive: async () => {}, resume: async () => {} }),
    reconcileWorkspace: reconcileUnchangedLocalWorkspace,
    syncWorkspace: vi.fn(),
    stop: async () => {},
    ...overrides,
  };
}

function claimLocalTurn(runId: string) {
  return placements.claimTurn({
    ...sessionTarget,
    owner: { kind: "local", environmentId: ENVIRONMENT_ID, ownerEpoch: OWNER_EPOCH },
    claimId: runId,
    runId,
  });
}

function reconcileWorkspaceAfterTurn(
  params: Omit<Parameters<typeof reconcileWorkspaceAfterTurnCore>[0], "environments">,
) {
  return withWorkerTurnTranscriptDatabase(
    { ...params.transcriptTarget, sessionTarget: params.transcriptTarget },
    {
      assertCurrent() {},
      prepareAuthority: () => params.placements.prepareTurnClaimAuthority(params.turnClaim),
    },
    (transcriptTarget) =>
      reconcileWorkspaceAfterTurnCore({
        ...params,
        environments: { get: pairedDeviceEnvironment },
        transcriptTarget,
      }),
  );
}

async function activePlacement(remote?: string) {
  await seedActivePlacement("remote-exec", remote);
  const placement = placements.get(SESSION_ID);
  if (placement?.state !== "active") {
    throw new Error("expected active placement");
  }
  return placement;
}

vi.mock("../../node-host/node-worker-transfer-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../node-host/node-worker-transfer-client.js")>()),
  runNodeWorkerWorkspaceTransfer: vi.fn(),
}));

beforeEach(setupWorkerTurnLauncherTest);
afterEach(cleanupWorkerTurnLauncherTest);

it.each(["reconcile", "cancel", "resume"] as const)(
  "preserves the first %s failure when resuming a workspace fails",
  async (stage) => {
    const placement = await activePlacement();
    const claim = await claimLocalTurn("failed-result");
    await placements.markWorkspaceResultPending(claim);
    const controller = new AbortController();
    const primary = new TypeError("workspace reconciliation interrupted");
    const releaseError = new Error("workspace resume failed");
    const resume = vi.fn(async () => {
      throw releaseError;
    });
    const operation = reconcileWorkspaceAfterTurn({
      placement,
      placements,
      workspaceOperations: createWorkerWorkspaceOperationCoordinator(),
      turnClaim: claim,
      workspace: { kind: "local", path: root },
      transcriptTarget: sessionTarget,
      ...(stage === "cancel" ? { beforeTurn: true, beforeTurnSignal: controller.signal } : {}),
      tunnel: workspaceTunnel({
        quiesceWorkspace: async () => ({ assertActive: async () => {}, resume }),
        reconcileWorkspace: async (request) => {
          if (stage === "resume") {
            return reconcileUnchangedLocalWorkspace(request);
          }
          if (stage === "cancel") {
            controller.abort(primary);
          }
          throw primary;
        },
      }),
    });
    const expected = stage === "resume" ? releaseError : primary;
    if (stage === "cancel") {
      await expect(operation).rejects.toBe(primary);
    } else {
      await expect(operation).rejects.toMatchObject({ cause: expected });
    }
    expect(resume).toHaveBeenCalledOnce();
    expect(await placements.listPendingWorkspaceResultsAsync(SESSION_ID)).toMatchObject([
      { claimId: claim.claimId },
    ]);
    const notices = SessionManager.open(sessionTarget)
      .getEntries()
      .filter(
        (entry) =>
          entry.type === "custom_message" && entry.customType === "cloud-workspace-recovery-failed",
      );
    expect(notices).toMatchObject(
      stage === "cancel"
        ? []
        : [
            {
              display: true,
              content: expect.stringContaining(
                stage === "resume"
                  ? expected.message
                  : "Fix the cause, then send a message to save them.",
              ),
              details: { error: expect.stringContaining(expected.message) },
            },
          ],
    );
  },
);

it.each([false, true])(
  "recaptures a cloud workspace changed before local apply (before turn: %s)",
  async (beforeTurn) => {
    const placement = await activePlacement();
    const claim = await claimLocalTurn(`remote-churn-${beforeTurn}`);
    await placements.markWorkspaceResultPending(claim);
    const quiesce = vi.fn(async () => ({ assertActive: async () => {}, resume: async () => {} }));
    const reconcileWorkspace = vi.fn<WorkerWorkspaceTunnelHandle["reconcileWorkspace"]>(
      async (request) => {
        const reconciliation = await reconcileUnchangedLocalWorkspace(request);
        if (reconcileWorkspace.mock.calls.length > 1) {
          return reconciliation;
        }
        return {
          ...reconciliation,
          verifyStable: async () => {
            throw new WorkerWorkspaceRemoteChangedError(
              "Cloud workspace changed during final reconciliation",
            );
          },
        };
      },
    );
    await expect(
      reconcileWorkspaceAfterTurn({
        placement,
        placements,
        workspaceOperations: createWorkerWorkspaceOperationCoordinator(),
        turnClaim: claim,
        workspace: { kind: "local", path: root },
        transcriptTarget: sessionTarget,
        ...(beforeTurn ? { beforeTurn: true } : {}),
        tunnel: workspaceTunnel({ quiesceWorkspace: quiesce, reconcileWorkspace }),
      }),
    ).resolves.toBeUndefined();
    expect(reconcileWorkspace).toHaveBeenCalledTimes(2);
    expect(quiesce).toHaveBeenCalledOnce();
    expect(await placements.listPendingWorkspaceResultsAsync(SESSION_ID)).toEqual([]);
  },
);

const hydrationChanges = ["current", "draining", "claim", "session"] as const;
it.each(hydrationChanges)("revalidates %s settlement after hydration", async (change) => {
  const placement = await activePlacement();
  const source = SessionManager.open(sessionTarget);
  source.appendMessage(
    makeAgentUserMessage({ content: "Durable input 🦞\nunchanged", timestamp: 1 }),
  );
  const before = source.getPersistedEntries();
  const beforeRows = readWorkerTurnTranscriptStorageRows();
  const claim = await claimLocalTurn(`hydrate-${change}`);
  await placements.markWorkspaceResultPending(claim);
  const entered = createDeferred();
  const release = createDeferred();
  const open = SessionManager.openAsync.bind(SessionManager);
  const hydration = vi.spyOn(SessionManager, "openAsync").mockImplementation(async (...args) => {
    const manager = await open(...args);
    entered.resolve();
    await release.promise;
    return manager;
  });
  const publish = vi.fn();
  const quiesce = vi.fn(async () => ({ assertActive: async () => {}, resume: async () => {} }));
  const tunnel = workspaceTunnel({
    quiesceWorkspace: quiesce,
    reconcileWorkspace: async (request) => {
      if (request.source.kind !== "local" || !request.source.stagedResult) {
        throw new Error("expected local staged result");
      }
      await request.source.stagedResult.record(request.source.stagedResult.ref);
      return {
        ...(await reconcileUnchangedLocalWorkspace(request)),
        getAppliedWorkspaceResult: () => ({
          manifestRef: MANIFEST_REF,
          manifest: { version: 1, baseCommit: null, entries: [] },
          conflictPaths: ["src/retained.ts"],
          verifyLocalStable: async () => {},
        }),
      };
    },
  });
  const operation = reconcileWorkspaceAfterTurn({
    placement,
    placements,
    workspaceOperations: createWorkerWorkspaceOperationCoordinator(),
    turnClaim: claim,
    workspace: { kind: "local", path: root },
    transcriptTarget: { ...sessionTarget },
    tunnel,
    publishAcceptedWorkspace: publish,
  }).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  try {
    await awaitGateBeforeSettlement(entered.promise, operation, "settled before hydration");
    if (change === "draining") {
      await placements.startWorkspaceResultDrain(claim);
    } else if (change === "claim") {
      const pending = (await placements.listPendingWorkspaceResultsAsync(SESSION_ID))[0];
      if (!pending) {
        throw new Error("expected retained result");
      }
      await placements.failWorkspaceResultAndReleaseTurn(
        pending,
        new Error("fixture replaced result"),
      );
    } else if (change === "session") {
      await patchSessionEntryCore(sessionTarget, () => ({ sessionId: "replacement-session" }));
    }
    release.resolve();
    const outcome = await operation;
    if (change === "current" || change === "draining") {
      expect(outcome).toMatchObject({ value: { paths: ["src/retained.ts"] } });
      expect(publish).toHaveBeenCalledOnce();
      expect(await placements.listPendingWorkspaceResultsAsync()).toEqual([]);
      const after = SessionManager.open(sessionTarget).getPersistedEntries();
      expect(after.slice(0, before.length)).toEqual(before);
      expect(readWorkerTurnTranscriptStorageRows().slice(0, beforeRows.length)).toEqual(beforeRows);
      expect(after.at(-1)).toMatchObject({
        type: "custom_message",
        customType: "cloud-workspace-conflict",
      });
    } else {
      expect(outcome).toMatchObject({ error: expect.any(Error) });
      expect(publish).not.toHaveBeenCalled();
      expect(quiesce).not.toHaveBeenCalled();
      if (change !== "session") {
        expect(SessionManager.open(sessionTarget).getPersistedEntries()).toEqual(before);
        expect(readWorkerTurnTranscriptStorageRows()).toEqual(beforeRows);
      }
    }
  } finally {
    release.resolve();
    await operation;
    hydration.mockRestore();
  }
});

it("reports cleanup failure and reclaims the inputs before the next turn without skills", async () => {
  const remote = path.join(await fs.realpath(root), "remote");
  const source = path.join(root, "source");
  await fs.mkdir(remote);
  await fs.mkdir(path.join(source, "skills", "synthetic"), { recursive: true });
  await fs.writeFile(
    path.join(source, "skills", "synthetic", "SKILL.md"),
    "---\ndescription: Synthetic resource\n---\n# Resource\n",
  );
  const placement = await activePlacement(remote);
  const inputTurn = {
    ...turn("cleanup-failure"),
    skillsSnapshot: await buildSkillSnapshot(source, {
      entries: loadWorkspaceSkills(source, { workspaceOnly: true }),
    }),
  };
  let failCleanup = true;
  const tunnel = workspaceTunnel({
    runWorkspaceCommand: async (command) => {
      if (JSON.parse(command.input!).op === "cleanup" && failCleanup) {
        failCleanup = false;
        return createCommandResult({ code: 1, stderr: "cleanup denied" });
      }
      return await runCommandWithTimeout([...command.argv], {
        cwd: remote,
        input: command.input,
        timeoutMs: 5_000,
      });
    },
  });
  const execute = async (
    input: Parameters<typeof executeRemoteExecTurnCore>[0]["turn"],
    runLocal: Parameters<typeof executeRemoteExecTurnCore>[0]["runLocal"],
  ) => {
    const turnClaim = await claimLocalTurn(input.runId);
    return withWorkerTurnTranscriptDatabase(
      input,
      {
        assertCurrent() {},
        prepareAuthority: () => placements.prepareTurnClaimAuthority(turnClaim),
      },
      () =>
        executeRemoteExecTurnCore({
          environments: { get: attachedEnvironment, startTunnel: async () => tunnel },
          onHandoff: () => {},
          placement,
          placements,
          workspaceOperations: createWorkerWorkspaceOperationCoordinator(),
          turn: input,
          turnClaim,
          workspace: { kind: "local", path: root },
          runLocal,
        }),
    );
  };
  await expect(execute(inputTurn, async () => ({ meta: { durationMs: 1 } }))).rejects.toThrow(
    "Skill resource cleanup failed",
  );
  expect(await placements.listPendingWorkspaceResultsAsync()).toEqual([]);
  expect(placements.get(SESSION_ID)?.turnClaim).toBeNull();

  expect(await fs.readdir(remote)).toHaveLength(1);
  const runLocal = vi.fn(async () => {
    expect(await fs.readdir(remote)).toEqual([]);
    return { meta: { durationMs: 1 } };
  });
  await execute(turn("cleanup-recovery"), runLocal);
  expect(runLocal).toHaveBeenCalled();
  expect(placements.get(SESSION_ID)?.turnClaim).toBeNull();
});

it("dispatches a sessions_spawn child onto the parent's exact profile during a remote-exec turn", async () => {
  const remote = path.join(await fs.realpath(root), "remote");
  await fs.mkdir(remote);
  const placement = await activePlacement(remote);
  const tunnel = workspaceTunnel({
    runWorkspaceCommand: async (command) =>
      await runCommandWithTimeout([...command.argv], {
        cwd: remote,
        input: command.input,
        timeoutMs: 5_000,
      }),
  });
  const controller = new AbortController();
  const entered = createDeferred<AbortSignal | undefined>();
  const release = createDeferred();
  const dispatch = vi.fn(
    async (_request: unknown, _report: unknown, _authorize: unknown, signal?: AbortSignal) => {
      entered.resolve(signal);
      await release.promise;
      signal?.throwIfAborted();
      throw new Error("dispatch was not cancelled");
    },
  );
  const coordinator = coordinate({ dispatch }, (_request, run, _authorize, signal) => run(signal));
  const waitForInitialPlacement = vi.fn(coordinator.waitForInitialPlacement);
  const input = turn("child-spawn");
  const turnClaim = await claimLocalTurn(input.runId);
  const child = {
    sessionId: "child-session",
    sessionKey: "agent:main:dashboard:cloud-child",
    agentId: "main",
  };
  let placed: Promise<unknown> | undefined;
  await withWorkerTurnTranscriptDatabase(
    input,
    {
      assertCurrent() {},
      prepareAuthority: () => placements.prepareTurnClaimAuthority(turnClaim),
    },
    () =>
      executeRemoteExecTurnCore({
        environments: { get: attachedEnvironment, startTunnel: async () => tunnel },
        onHandoff: () => {},
        placement,
        placements,
        workspaceOperations: createWorkerWorkspaceOperationCoordinator(),
        turn: input,
        turnClaim,
        workspace: { kind: "local", path: root },
        childPlacement: { dispatchChild: coordinator.dispatch, waitForInitialPlacement },
        runLocal: async () => {
          const inherited = getPluginRuntimeGatewayRequestScope()?.inheritedChildPlacement;
          expect(inherited?.parentSessionKey).toBe(placement.sessionKey);
          placed = inherited!
            .place(child, () => {}, controller.signal)
            .catch((error: unknown) => error);
          try {
            const signal = await awaitGateBeforeSettlement(
              entered.promise,
              placed,
              "dispatch did not start",
            );
            controller.abort();
            expect(signal?.aborted).toBe(true);
            expect(coordinator.isPlacementOperationInFlight(child.sessionId)).toBe(true);
          } finally {
            release.resolve();
            await placed;
          }
          expect(coordinator.isPlacementOperationInFlight(child.sessionId)).toBe(false);
          return { meta: { durationMs: 1 } };
        },
      }),
  );

  const parent = attachedEnvironment();
  expect(dispatch).toHaveBeenCalledOnce();
  expect(dispatch.mock.calls[0]?.[0]).toEqual({
    ...child,
    profileId: parent.profileId,
    executionMode: "remote-exec",
    inheritedProfile: { providerId: parent.providerId, profileSnapshot: parent.profileSnapshot },
  });
  expect(waitForInitialPlacement).not.toHaveBeenCalled();
  expect(await placed).toBeInstanceOf(Error);
});

it.each([1, 2])(
  "reconciles %i completed turns when an older retention snapshot arrives after upload",
  async (count) => {
    const repository = path.join(root, "repository");
    const payload = path.join(root, "payload");
    await fs.mkdir(repository);
    await fs.mkdir(payload);
    const git = (cwd: string, ...args: string[]) => requireGit(cwd, args, { timeoutMs: 10_000 });
    await git(repository, "init", "--quiet");
    await git(
      repository,
      "-c",
      "user.name=Workspace Test",
      "-c",
      "user.email=workspace@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "base",
    );
    const baseCommit = await git(repository, "rev-parse", "HEAD");
    const base = await captureWorkspaceManifest({ root: repository, baseCommit });
    const bytes = Buffer.from("worker result\n\0binary\xff", "latin1");
    await fs.writeFile(path.join(payload, "result.bin"), bytes);
    const current = await captureWorkspaceManifest({ root: payload, baseCommit });
    const node = new NodeWorkerWorkspaceRuntime({ root: path.join(root, "node") });
    vi.mocked(runNodeWorkerWorkspaceTransfer).mockImplementation(async (input) => {
      await fs.mkdir(input.workspaceDir, { recursive: true });
      await git(input.workspaceDir, "init", "--quiet");
      await fs.copyFile(
        path.join(payload, "result.bin"),
        path.join(input.workspaceDir, "result.bin"),
      );
      const manifests = path.join(input.manifestHome, ".openclaw-worker", "manifests");
      await fs.mkdir(manifests, { recursive: true });
      for (const snapshot of [base, current]) {
        await fs.writeFile(
          path.join(manifests, `${snapshot.manifestRef.slice(7)}.json`),
          serializeWorkerWorkspaceManifest(snapshot.manifest),
        );
      }
      return current.manifestRef;
    });
    const retain: NodeWorkerWorkspaceRetainEntry[] = [];
    const retained = createDeferred();
    let uploadsRemaining = count;
    const workspaceOperations = createWorkerWorkspaceOperationCoordinator();
    const jobs = [];
    for (let index = 0; index < count; index++) {
      const sessionId = `session-${index}`;
      const environmentId = `environment-${index}`;
      const localWorkspaceDir = path.join(root, `worktree-${index}`);
      await git(repository, "worktree", "add", "--quiet", "--detach", localWorkspaceDir);
      const identity = { sessionId, sessionKey: `agent:main:${sessionId}`, agentId: "main" };
      const transcriptTarget = { ...sessionTarget, ...identity };
      await upsertSessionEntryCore(transcriptTarget, { sessionId, updatedAt: Date.now() });
      const placement = await advancePlacementFixtureToActive(
        placements,
        database,
        { ...identity, executionMode: "worker-turn" },
        {
          environmentId,
          ownerEpoch: 1,
          remoteWorkspaceDir: `/worker/${sessionId}`,
          workspaceBaseManifestRef: base.manifestRef,
          seedEnvironment: "before-dispatch",
        },
      );
      const turnClaim = await placements.claimTurn({
        ...identity,
        owner: { kind: "worker", environmentId, ownerEpoch: 1 },
        claimId: `claim-${index}`,
        runId: `run-${index}`,
      });
      await placements.markWorkspaceResultPending(turnClaim);
      const nodeIdentity = {
        gatewayNamespace: "gateway-test",
        environmentId,
        sessionId,
        generation: 1,
      };
      retain.push({ environmentId, sessionId, generation: 1, manifestRefs: [base.manifestRef] });
      const tunnel = workspaceTunnel({
        environmentId,
        ownerEpoch: 1,
        runWorkspaceCommand: async () => {
          throw new Error("unexpected workspace command");
        },
        syncWorkspace: async () => {
          throw new Error("workspace already synced");
        },
        reconcileWorkspace: async (request) => {
          if (request.source.kind !== "local") {
            throw new Error("expected a local workspace source");
          }
          const uploaded = await node.exec(
            {
              ...nodeIdentity,
              argv: ["openclaw-internal-workspace-transfer"],
              transfer: {
                direction: "upload",
                token: "fixture-upload",
                baseManifestRef: base.manifestRef,
                referenceManifestRef: base.manifestRef,
              },
            },
            undefined,
            { url: "ws://gateway.invalid" },
          );
          if (--uploadsRemaining === 0) {
            try {
              await node.applyRetainSnapshot(
                {
                  version: 1,
                  gatewayNamespace: "gateway-test",
                  controllerId: "controller",
                  sequence: 1,
                  retain,
                },
                async () => [],
              );
              retained.resolve();
            } catch (error) {
              retained.reject(error);
            }
          }
          await retained.promise;
          const verifyStable = async () => {
            const captured = await node.exec({
              ...nodeIdentity,
              argv: [
                "node",
                "-e",
                REMOTE_WORKSPACE_MANIFEST_JS,
                uploaded.workspaceDir,
                baseCommit,
                "eligible",
                current.manifestRef.slice(7),
              ],
            });
            if (captured.code !== 0) {
              throw new Error(captured.stderr);
            }
            expect(captured.stdout.trim()).toBe(current.manifestRef);
          };
          await verifyStable();
          return {
            ...(await workerWorkspaceResultStaging.prepareRequestedWorkerWorkspaceResult({
              request: {
                ...request.source,
                localPath: request.source.path,
                remoteWorkspaceDir: request.remoteWorkspaceDir,
                baseManifestRef: request.baseManifestRef,
              },
              stagingRoot: payload,
              currentManifestRef: current.manifestRef,
              baseManifestRaw: serializeWorkerWorkspaceManifest(base.manifest),
              currentManifestRaw: serializeWorkerWorkspaceManifest(current.manifest),
            })),
            manifestRef: current.manifestRef,
            changed: true,
            verifyStable,
          };
        },
      });
      jobs.push({
        placement,
        turnClaim,
        tunnel,
        workspace: { kind: "local" as const, path: localWorkspaceDir },
        transcriptTarget,
      });
    }
    const outcomes = await Promise.allSettled(
      jobs.map((job) =>
        reconcileWorkspaceAfterTurn({
          ...job,
          placements,
          workspaceOperations,
        }),
      ),
    );
    expect(outcomes.find((outcome) => outcome.status === "rejected")).toBeUndefined();
    expect(await placements.listPendingWorkspaceResultsAsync()).toEqual([]);
    for (const job of jobs) {
      expect(await fs.readFile(path.join(job.workspace.path, "result.bin"))).toEqual(bytes);
      expect(placements.get(job.placement.sessionId)?.turnClaim).toBeNull();
    }
  },
);
