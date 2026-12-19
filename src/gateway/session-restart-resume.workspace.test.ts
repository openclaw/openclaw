import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import * as baseFetch from "../agents/worktrees/base-fetch.js";
import { requireGit } from "../agents/worktrees/git.js";
import { resolveRepository } from "../agents/worktrees/repository-paths.js";
import { ManagedWorktreeService } from "../agents/worktrees/service.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import * as sessionAccessor from "../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry-replace.js";
import {
  readSessionEntryReadOnlyInWorker,
  withSessionEntryReadOnlyInWorker,
} from "../config/sessions/session-entry-read-runtime.js";
import * as storeCandidates from "../config/sessions/session-store-read-candidates.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as cloneRuntime from "../projects/project-clone-runtime.js";
import * as projectClone from "../projects/project-clone.js";
import {
  findProjectsByCanonicalGitUrl,
  registerProjectRegistry,
} from "../projects/project-registry.js";
import { registerClonedProjectRegistry } from "../projects/project-registry.test-support.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { closeProvider, listenProvider } from "./gateway-provider-fixture.test-support.js";
import { decideChannelOwnerPrincipal } from "./operator-admission.js";
import { captureChannelOperatorRunAuthority } from "./operator-run-authority.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import {
  createOperatorRecoveryFixture,
  pairedOperator,
} from "./operator-run-recovery.test-support.js";
import { projectRequesterForClient } from "./project-access.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import {
  createProductState,
  productModelConfig,
  productProvider,
} from "./server.chat-product.test-support.js";
import { projectPreparedSessionWorkspace } from "./session-lifecycle-preparation.js";
import * as restartResume from "./session-restart-resume.js";
import {
  captureSessionSetupRepository,
  prepareSessionWorktreeCreation,
  requestedSetupRepository,
  sessionWorktreeSetupRequest,
} from "./session-worktree-preparation.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

it(
  "isolates a cloned project over the Gateway and enables setup only on explicit creation",
  { timeout: 90_000 },
  async () => {
    const state = await createProductState("gateway-project-checkout");
    let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
    try {
      const root = path.join(state.workspaceDir, "clone");
      await fs.mkdir(root);
      await requireGit(root, ["init", "-b", "main"]);
      await requireGit(root, [
        "-c",
        "user.name=OpenClaw Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "Initial",
      ]);
      const originUrl = "https://github.com/example/project.git";
      const upstream = path.join(state.workspaceDir, "upstream.git");
      await requireGit(root, ["clone", "--bare", root, upstream]);
      await requireGit(root, ["config", "protocol.https.allow", "never"]);
      await requireGit(root, ["remote", "add", "origin", originUrl]);
      const fetch = baseFetch.fetchRemoteDefault;
      using remote = vi
        .spyOn(baseFetch, "fetchRemoteDefault")
        .mockImplementation((repo, options) =>
          fetch(repo, options, { cwd: repo, remote: upstream }),
        );
      const project = await registerClonedProjectRegistry({
        path: root,
        name: "Project",
        originUrl,
      });
      const token = "gateway-checkout-test";
      gateway = await startGatewayWithClient({
        cfg: {
          agents: { defaults: { workspace: state.workspaceDir, utilityModel: "" } },
          gateway: { auth: { mode: "token", token } },
          worktreeAcceleration: false,
        },
        configPath: state.configPath,
        clientName: "gateway-client",
        mode: "backend",
        scopes: ["operator.admin"],
        token,
      });
      using checkout = vi.spyOn(ManagedWorktreeService.prototype, "createWithOutcome");
      for (const explicit of [false, true]) {
        const session = await gateway.client.request<{ key: string }>("sessions.create", {
          agentId: "main",
          label: explicit ? "Explicit" : "Automatic",
          projectId: project.id,
          ...(explicit ? { worktree: true } : {}),
        });
        expect(session).not.toHaveProperty("warnings");
        expect(checkout).toHaveBeenCalledWith(
          expect.objectContaining({
            ownerId: session.key,
            runSetupScript: explicit,
          }),
        );
      }
      expect(remote).toHaveBeenCalledWith(await fs.realpath(root), expect.anything());
    } finally {
      if (gateway) {
        await disconnectGatewayClient(gateway.client);
        await gateway.server.close({ reason: "project checkout proof complete" });
      }
      await state.cleanup();
    }
  },
);

async function prepareRestartSetup(store: string, stateDir: string, workspaceDir: string) {
  const shared = store === "shared" ? path.join(stateDir, "shared.json") : undefined;
  const cfg = {
    agents: { entries: { main: { workspace: workspaceDir } } },
    ...(shared ? { session: { store: shared } } : {}),
  };
  setRuntimeConfigSnapshot(cfg);
  const requester = await createOperatorRecoveryFixture({
    stateDir,
    profileId: ensureProfileForEmail("checkout@example.test").id,
    context: createContext([], () => cfg),
    config: cfg,
    sourceIngress: "internal",
    device: pairedOperator(),
    parentSessionKey: null,
    sessionKey: "agent:main:dashboard:restart-setup",
  });
  const { client, sourceAuthority, entry } = requester;
  const target = { ...requester.target, storePath: shared ?? requester.target.storePath };
  if (shared) {
    replaceSessionEntrySync(
      { ...target, storePath: path.join(stateDir, "shared.main.sqlite") },
      entry,
    );
  }
  const operatorSource = captureQueuedOperatorRecoverySource(sourceAuthority);
  const setup = sessionWorktreeSetupRequest({
    client,
    authority: sourceAuthority,
    runId: "opening",
    getCurrentConfig: () => cfg,
  });
  if (!setup || operatorSource?.kind !== "gateway") {
    throw new Error("Expected an admitted Gateway administrator");
  }
  const selected = path.join(workspaceDir, "selected");
  await fs.mkdir(selected, { recursive: true });
  await requireGit(selected, ["init", "-b", "main"]);
  await requireGit(selected, [
    "-c",
    "user.name=OpenClaw Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "Initial",
  ]);
  const setupDatabaseIdentity = await withSessionEntryReadOnlyInWorker(
    target,
    () => {},
    async (read, owner) => {
      if (!read.ok) {
        throw read.error;
      }
      return owner.source?.databaseIdentity;
    },
  );
  return { client, setup, cfg, target, entry, operatorSource, selected, setupDatabaseIdentity };
}

it.for(
  ["default", "shared"].flatMap((store) =>
    [
      "fresh",
      "before base",
      "later registration",
      "different turn",
      "missing consent",
      "cancelled",
      "replaced",
      "identity write failed",
      "checkout lease lost",
    ].map((source) => ({
      store,
      source,
    })),
  ),
)(
  "resumes only the original fresh clone ($store store, $source)",
  ({ store, source }, { signal }) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir, workspaceDir }) => {
      const { client, setup, cfg, target, entry, operatorSource, selected, setupDatabaseIdentity } =
        await prepareRestartSetup(store, stateDir, workspaceDir);
      const gitUrl = "https://github.com/example/restart.git";
      const failedObservation =
        source === "identity write failed" || source === "checkout lease lost";
      await requireGit(selected, ["config", "protocol.https.allow", "never"]);
      await requireGit(selected, ["remote", "add", "origin", gitUrl]);
      await requireGit(selected, ["branch", "chosen"]);
      const prepared = await prepareSessionWorktreeCreation({
        cfg,
        target: { key: target.sessionKey, agentId: target.agentId, storePath: target.storePath },
        projectRequester: projectRequesterForClient(client, cfg),
        projectGitUrl: gitUrl,
        name: "restart-clone",
        baseRef: source === "before base" || failedObservation ? undefined : "chosen",
        deferWorktree: true,
        hasInitialTurn: true,
        titleSource: "",
        useRequestedTitleSelection: false,
        runSetupScript: setup,
        commitGuard() {},
        onTitleError() {},
        onTitleStateChanged() {},
      });
      if (!prepared.ok || !prepared.value.pendingWorktree) {
        throw new Error("Expected a pending clone request");
      }
      const workspace = projectPreparedSessionWorkspace(undefined, {
        entry,
        pendingWorktree: prepared.value.pendingWorktree,
        pendingProjectGitUrl: gitUrl,
        setupDatabaseIdentity,
        preparedLifecycle: prepared.value,
      });
      expect(workspace.pendingWorktree?.setupConsent).toEqual(expect.any(String));
      if (source === "later registration") {
        await registerClonedProjectRegistry({ path: selected, name: "Later", originUrl: gitUrl });
      }
      const cancellation = new AbortController();
      const materialize = projectClone.materializeProjectClone;
      using clone = vi.spyOn(projectClone, "materializeProjectClone");
      if (source === "cancelled" || source === "replaced" || failedObservation) {
        clone.mockImplementationOnce((input, options) =>
          materialize(input, {
            ...options,
            observeFreshClone: async (project, assertOwned) => {
              const observe = options?.observeFreshClone;
              if (!observe) {
                throw new Error("Expected a fresh clone observer");
              }
              if (source === "identity write failed") {
                using write = vi.spyOn(sessionAccessor, "patchSessionEntryCore");
                write.mockRejectedValueOnce(new Error(source));
                return await observe(project, assertOwned);
              }
              if (source === "checkout lease lost") {
                return await observe(project, async () => {
                  await assertOwned();
                  throw new Error(source);
                });
              }
              if (source === "cancelled") {
                cancellation.abort();
              } else {
                replaceSessionEntrySync(target, {
                  ...entry,
                  ...workspace,
                  sessionId: "replacement",
                  updatedAt: Date.now(),
                });
              }
              await observe(project, assertOwned);
            },
          }),
        );
      }
      using base = vi.spyOn(projectClone, "prepareProjectCloneDefaultBase").mockResolvedValue({
        baseRef: "origin/main",
        baseCommit: await requireGit(selected, ["rev-parse", "HEAD"]),
      });
      if (source === "before base") {
        base.mockImplementationOnce(async () => {
          cancellation.abort();
          throw cancellation.signal.reason;
        });
      }
      using transport = vi
        .spyOn(cloneRuntime, "cloneProjectCheckout")
        .mockImplementation(async ({ target: destination }) => {
          await fs.cp(selected, destination, { recursive: true });
        });
      let currentConfig: OpenClawConfig = cfg;
      const starts: boolean[] = [];
      let pinned: typeof workspace.pendingWorktree;
      using checkout = vi
        .spyOn(ManagedWorktreeService.prototype, "createWithOutcome")
        .mockImplementation(async (params) => {
          pinned = (await readSessionEntryReadOnlyInWorker(target))?.pendingWorktree;
          const check = params.canStartSetup;
          starts.push(
            Boolean(
              params.runSetupScript &&
              check &&
              (await check.matchesRepository(
                await resolveRepository(params.repoRoot),
                params.repoRoot,
              )) &&
              check.allows(),
            ),
          );
          if (check) {
            currentConfig = { ...cfg, cloudWorkers: { requiredProfile: "cloud" } };
            starts.push(check.allows());
            currentConfig = cfg;
          }
          throw new Error("checkout interrupted");
        });
      replaceSessionEntrySync(target, {
        ...entry,
        ...workspace,
        ...(source === "missing consent"
          ? { pendingWorktree: prepared.value.pendingWorktree }
          : {}),
        updatedAt: Date.now(),
        resumeAfterRestart: {
          sourceRunId: source === "different turn" ? "another" : "opening",
          operatorSource,
        },
      });
      const warn = vi.fn();
      const resume = (runSignal: AbortSignal) => {
        const context = createContext([], () => currentConfig);
        context.resolveGatewayContext = () => context;
        return restartResume.resumeMarkedSessions({
          context,
          signal: runSignal,
          log: { warn },
        });
      };
      const first = resume(AbortSignal.any([signal, cancellation.signal]));
      if (source === "cancelled" || source === "before base") {
        await expect(first).rejects.toMatchObject({ name: "AbortError" });
      } else {
        await first;
      }
      if (failedObservation) {
        const projects = await findProjectsByCanonicalGitUrl(cfg, gitUrl);
        if (projects.length !== 1 || !projects[0]) {
          throw new Error("Expected the registered checkout to survive failed observation");
        }
        expect(await requireGit(projects[0].repoRoot, ["rev-parse", "HEAD"])).toBe(
          await requireGit(selected, ["rev-parse", "HEAD"]),
        );
        expect(base).not.toHaveBeenCalled();
        expect(checkout).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(source));
        const stopped = await readSessionEntryReadOnlyInWorker(target);
        expect(stopped?.pendingWorktree).toEqual(workspace.pendingWorktree);
        expect(stopped?.resumeAfterRestart).toBeUndefined();
        await resume(signal);
        expect(clone).toHaveBeenCalledOnce();
        expect(transport).toHaveBeenCalledOnce();
        expect(starts).toEqual([]);
        return;
      }
      if (source === "cancelled" || source === "replaced") {
        const stopped = await readSessionEntryReadOnlyInWorker(target);
        expect(stopped?.sessionId).toBe(source === "cancelled" ? entry.sessionId : "replacement");
        expect(stopped?.pendingWorktree).toEqual(workspace.pendingWorktree);
        expect(transport).toHaveBeenCalledOnce();
        expect(checkout).not.toHaveBeenCalled();
        expect(base).not.toHaveBeenCalled();
        return;
      }
      let interruptedConsent: string | undefined;
      if (source === "before base") {
        expect(base).toHaveBeenCalledOnce();
        expect(checkout).not.toHaveBeenCalled();
        const stopped = await readSessionEntryReadOnlyInWorker(target);
        if (!stopped?.pendingWorktree?.setupConsent) {
          throw new Error("Expected the pending checkout to survive base interruption");
        }
        expect(stopped.pendingWorktree.baseCommit).toBeUndefined();
        interruptedConsent = stopped.pendingWorktree.setupConsent;
        expect(stopped.resumeAfterRestart?.sourceRunId).toBe("opening");
        await resume(signal);
        expect(clone).toHaveBeenCalledTimes(2);
        expect(base).toHaveBeenCalledTimes(2);
      }
      expect(transport).toHaveBeenCalledTimes(source === "later registration" ? 0 : 1);
      expect(checkout).toHaveBeenCalledOnce();
      const saved = await readSessionEntryReadOnlyInWorker(target);
      expect(saved?.pendingWorktree?.baseCommit).toBe(
        await requireGit(selected, ["rev-parse", "HEAD"]),
      );
      expect(pinned).toEqual(saved?.pendingWorktree);
      const allowed = source === "fresh" || source === "before base";
      expect(starts).toEqual(allowed ? [true, false] : [false]);
      if (source === "before base") {
        expect(interruptedConsent).not.toBe(workspace.pendingWorktree?.setupConsent);
        expect(interruptedConsent).not.toBe(saved?.pendingWorktree?.setupConsent);
      }
      if (allowed) {
        expect(saved?.pendingWorktree?.setupConsent).toEqual(expect.any(String));
        expect(saved?.pendingWorktree?.setupConsent).not.toBe(
          workspace.pendingWorktree?.setupConsent,
        );
      } else {
        expect(saved?.pendingWorktree?.setupConsent).toBeUndefined();
      }
    }),
);

it.for(["default", "shared"])(
  "restart rejects setup saved for a redirected local registration (%s store)",
  (store, { signal }) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir, workspaceDir }) => {
      const { setup, cfg, target, entry, operatorSource, selected, setupDatabaseIdentity } =
        await prepareRestartSetup(store, stateDir, workspaceDir);
      const project = await registerProjectRegistry({ path: selected });
      const moved = path.join(workspaceDir, "moved");
      await fs.rename(selected, moved);
      await fs.symlink(moved, selected, process.platform === "win32" ? "junction" : "dir");
      const workspace = await fs.realpath(selected);
      const saved = projectPreparedSessionWorkspace(undefined, {
        entry,
        projectId: project.id,
        pendingWorktree: { workspace, name: "original", titleSource: "" },
        setupDatabaseIdentity,
        preparedLifecycle: {
          worktreeSetupSource: setup.sourceFor(
            target,
            await captureSessionSetupRepository(workspace),
          ),
        },
      });
      expect(saved.pendingWorktree?.setupConsent).toEqual(expect.any(String));
      replaceSessionEntrySync(target, {
        ...entry,
        ...saved,
        resumeAfterRestart: { sourceRunId: "opening", operatorSource },
      });
      using checkout = vi
        .spyOn(ManagedWorktreeService.prototype, "createWithOutcome")
        .mockRejectedValue(new Error("checkout interrupted"));
      const context = createContext([], () => cfg);
      context.resolveGatewayContext = () => context;
      await restartResume.resumeMarkedSessions({ context, signal, log: { warn: vi.fn() } });
      expect(checkout.mock.calls.map(([call]) => call.runSetupScript)).toEqual([false]);
    }),
);

it.for(
  ["default", "shared"].flatMap((store) =>
    ["local", "linked", "registered", "originless"].map((source) => ({ store, source })),
  ),
)(
  "resumes setup only for the admitted opening request after restart ($store store, $source)",
  ({ store, source }, { signal }) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir, workspaceDir }) => {
      const {
        setup,
        cfg,
        target,
        entry,
        operatorSource,
        selected: repo,
        setupDatabaseIdentity,
      } = await prepareRestartSetup(store, stateDir, workspaceDir);
      const selected = source === "linked" ? path.join(workspaceDir, "linked") : repo;
      const originUrl = "https://github.com/example/restart.git";
      if (source === "linked" || source === "registered") {
        await requireGit(repo, ["config", "protocol.https.allow", "never"]);
        await requireGit(repo, ["remote", "add", "origin", originUrl]);
      }
      if (source === "linked") {
        await requireGit(repo, ["config", "core.hooksPath", path.join(workspaceDir, "no-hooks")]);
        await requireGit(repo, ["worktree", "add", "-b", "review", selected]);
        await registerClonedProjectRegistry({ path: repo, name: "Canonical", originUrl });
      }
      const projectId =
        source === "registered" || source === "originless"
          ? (await registerProjectRegistry({ path: selected })).id
          : undefined;
      const legacyIntent = { workspace: selected, name: "original", titleSource: "" };
      const workspace = projectPreparedSessionWorkspace(undefined, {
        entry,
        projectId,
        pendingWorktree: legacyIntent,
        setupDatabaseIdentity,
        preparedLifecycle: {
          worktreeSetupSource: setup.sourceFor(
            target,
            await requestedSetupRepository(cfg, selected, { projectId }),
          ),
        },
      });
      using checkout = vi
        .spyOn(ManagedWorktreeService.prototype, "createWithOutcome")
        .mockRejectedValue(new Error("checkout interrupted"));
      replaceSessionEntrySync(target, { ...entry, ...workspace });
      using discovery = vi.spyOn(storeCandidates, "captureSessionStoreCandidateIdentities");
      const resume = async (sourceRunId: string, legacy = false) => {
        const pending = await readSessionEntryReadOnlyInWorker(target);
        if (!pending?.pendingWorktree?.setupConsent) {
          throw new Error("The interrupted workspace lost its setup request");
        }
        replaceSessionEntrySync(target, {
          ...pending,
          ...(legacy ? { pendingWorktree: legacyIntent } : {}),
          updatedAt: Date.now(),
          resumeAfterRestart: { sourceRunId, operatorSource },
        });
        const context = createContext([], () => cfg);
        context.resolveGatewayContext = () => context;
        context.broadcastToConnIds = vi.fn();
        context.getClientConnIds = vi.fn(() => new Set(["reconnected-viewer"]));
        discovery.mockClear();
        await restartResume.resumeMarkedSessions({ context, signal, log: { warn: vi.fn() } });
        expect(context.getClientConnIds).not.toHaveBeenCalled();
        expect(context.broadcastToConnIds).not.toHaveBeenCalled();
        return discovery.mock.calls.length;
      };
      await resume("opening");
      const withoutSetup = await resume("another-turn");
      if (source !== "local") {
        const [key, value] =
          source === "originless"
            ? ["remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]
            : ["url.https://github.com/example/other.git.insteadOf", originUrl];
        await requireGit(repo, ["config", key, value]);
        await resume("opening");
        await requireGit(repo, ["config", "--unset", key]);
      }
      const withSetup = await resume("opening");
      const original = path.join(workspaceDir, "original");
      await fs.rename(selected, original);
      await fs.cp(original, selected, { recursive: true });
      await resume("opening");
      await fs.rm(selected, { recursive: true });
      await fs.rename(original, selected);
      await resume("opening", true);
      expect(checkout.mock.calls.map(([call]) => call.runSetupScript)).toEqual([
        true,
        false,
        ...(source !== "local" ? [false] : []),
        true,
        false,
        false,
      ]);
      expect(withSetup).toBe(withoutSetup);
      expect((await readSessionEntryReadOnlyInWorker(target))?.pendingWorktree).toEqual(
        legacyIntent,
      );
    }),
);

it(
  "finishes a marked restart exactly once after its pending workspace is prepared",
  { timeout: 90_000 },
  async ({ signal }) => {
    const state = await createProductState("restart-workspace");
    const sessionKey = "agent:main:dashboard:restart-workspace";
    const target = { agentId: "main", sessionKey };
    const checkoutEntered = createDeferred();
    const releaseCheckout = createDeferred();
    const recoveryEntered = createDeferred<{
      params: Parameters<typeof restartResume.resumeMarkedSessions>[0];
      work: Promise<void>;
    }>();
    const receipts: ReturnType<typeof sessionEvents.enqueueSessionEventForHost>[] = [];
    const providerInputs: string[] = [];
    const providerErrors: unknown[] = [];
    const provider = productProvider(providerErrors, (body, response) => {
      providerInputs.push(body);
      writeOpenAiResponsesText(response, {
        text: "RESUMED_AFTER_WORKSPACE_READY",
        messageId: "msg_workspace_resume",
        responseId: "resp_workspace_resume",
      });
    });
    const resume = restartResume.resumeMarkedSessions;
    const recoveryObserver = vi
      .spyOn(restartResume, "resumeMarkedSessions")
      .mockImplementation((params) => {
        const work = resume(params);
        recoveryEntered.resolve({ params, work });
        return work;
      });
    const enqueue = sessionEvents.enqueueSessionEventForHost;
    const eventObserver = vi
      .spyOn(sessionEvents, "enqueueSessionEventForHost")
      .mockImplementation((...args) => {
        const receipt = enqueue(...args);
        receipts.push(receipt);
        return receipt;
      });
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const create = ManagedWorktreeService.prototype.createWithOutcome;
    const checkoutObserver = vi
      .spyOn(ManagedWorktreeService.prototype, "createWithOutcome")
      .mockImplementation(async function (this: ManagedWorktreeService, params) {
        if (params.ownerId === sessionKey) {
          checkoutEntered.resolve();
          await releaseCheckout.promise;
        }
        return create.call(this, params);
      });
    let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
    try {
      await requireGit(state.workspaceDir, ["init", "-b", "main"]);
      await requireGit(state.workspaceDir, ["config", "user.name", "OpenClaw Test"]);
      await requireGit(state.workspaceDir, ["config", "user.email", "test@example.invalid"]);
      await fs.writeFile(path.join(state.workspaceDir, "marker.txt"), "prepared workspace\n");
      await requireGit(state.workspaceDir, ["add", "."]);
      await requireGit(state.workspaceDir, ["commit", "-qm", "synthetic workspace"]);
      const model = productModelConfig(
        state.workspaceDir,
        buildMockOpenAiResponsesProvider(await listenProvider(provider), "restart-workspace"),
      );
      const cfg: OpenClawConfig = {
        agents: {
          ownership: "explicit",
          entries: { main: {} },
          defaults: { ...model.defaults, utilityModel: "" },
        },
        models: model.models,
        commands: { ownerAllowFrom: ["discord:111"] },
        plugins: { slots: { memory: "none" } },
        tools: { profile: "minimal", codeMode: false, toolSearch: false },
        worktreeAcceleration: false,
        gateway: { auth: { mode: "token", token: "restart-workspace-proof" } },
      };
      await state.writeConfig(cfg);
      const principal = decideChannelOwnerPrincipal(cfg, {
        channelId: "discord",
        accountId: "default",
        senderId: "111",
      });
      if (!principal) {
        throw new Error("Configured restart requester was not admitted");
      }
      const operatorSource = captureQueuedOperatorRecoverySource(
        captureChannelOperatorRunAuthority({ ...principal, getRuntimeConfig: () => cfg }),
      );
      expect(operatorSource?.kind).toBe("channel-owner");
      const entry = { sessionId: "restart-workspace", updatedAt: Date.now() };
      replaceSessionEntrySync(target, entry);
      replaceSessionEntrySync(target, {
        ...entry,
        resumeAfterRestart: { operatorSource },
        pendingWorktree: {
          workspace: state.workspaceDir,
          name: "restart-workspace",
          titleSource: "",
        },
      });
      expect((await readSessionEntryReadOnlyInWorker(target))?.resumeAfterRestart).toBeDefined();
      gateway = await startGatewayWithClient({
        cfg,
        configPath: state.configPath,
        token: "restart-workspace-proof",
      });
      const recovery = await withinTest(recoveryEntered.promise, signal);
      const admitted = recovery.work.then(async () => {
        expect(await Promise.all(receipts.map((receipt) => receipt.accepted))).toEqual([
          { ok: true },
        ]);
      });
      await withinTest(
        awaitGateBeforeSettlement(
          checkoutEntered.promise,
          admitted,
          "Restart recovery terminated before preparing its pending workspace",
        ),
        signal,
      );
      expect(providerInputs).toEqual([]);
      expect(checkoutObserver.mock.calls[0]?.[0].runSetupScript).toBe(false);
      const preparing = await readSessionEntryReadOnlyInWorker(target);
      expect(preparing?.pendingWorktree).toBeDefined();
      expect(preparing?.resumeAfterRestart).toBeDefined();
      releaseCheckout.resolve();
      await withinTest(admitted, signal);
      await expect(withinTest(receipts[0]!.settled, signal)).resolves.toMatchObject({
        status: "completed",
        executionStarted: true,
      });
      await resume(recovery.params);
      expect(receipts).toHaveLength(1);
      expect(providerInputs).toHaveLength(1);
      expect(providerInputs[0]).toContain("The Gateway restarted while you were working.");
      const saved = await readSessionEntryReadOnlyInWorker(target);
      expect(saved?.pendingWorktree).toBeUndefined();
      expect(saved?.resumeAfterRestart).toBeUndefined();
      expect(await fs.readFile(path.join(saved!.spawnedCwd!, "marker.txt"), "utf8")).toBe(
        "prepared workspace\n",
      );
      const history = await gateway.client.request<{ messages: unknown[] }>("chat.history", {
        sessionKey,
      });
      expect(JSON.stringify(history.messages)).toContain("RESUMED_AFTER_WORKSPACE_READY");
      expect(providerErrors).toEqual([]);
    } finally {
      releaseCheckout.resolve();
      await closeProvider(provider);
      if (gateway) {
        await disconnectGatewayClient(gateway.client);
        await gateway.server.close({ reason: "restart workspace proof complete" });
      }
      checkoutObserver.mockRestore();
      eventObserver.mockRestore();
      recoveryObserver.mockRestore();
      await state.cleanup();
    }
  },
);
