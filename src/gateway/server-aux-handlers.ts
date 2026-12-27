import { randomUUID } from "node:crypto";
import { resolveProjectedMcpCodexToolApprovalMode } from "../agents/mcp-codex-tool-approval.js";
import { readAdmittedLinkedDiscordProfileId } from "../auto-reply/requester-profile.js";
import { getRuntimeConfig } from "../config/io.js";
import type { AgentRunApprovalClosureReason } from "../infra/agent-run-approval-leases.js";
import {
  type AgentRunDelegatedAuthority,
  getActiveAgentRunDelegatedAuthority,
  registerAgentRunDelegatedAuthorityClosedHandler,
} from "../infra/agent-run-registry.js";
import type { ApprovalNativeRouteCoordinator } from "../infra/approval-native-route-coordinator.js";
import type { ChannelApprovalKind } from "../infra/approval-types.js";
import { createExecApprovalForwarder } from "../infra/exec-approval-forwarder.js";
import {
  type ExecApprovalDecision,
  resolveExecApprovalRequestAllowedDecisions,
  type ExecApprovalRequestPayload,
} from "../infra/exec-approvals.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { resolveCanonicalPluginApprovalRequestAllowedDecisions } from "../infra/plugin-approval-canonical-decisions.js";
import type { PluginApprovalRequestPayload } from "../infra/plugin-approvals.js";
import { bindProtectedExecRuntime } from "../infra/protected-exec-runtime.js";
import {
  SYSTEM_AGENT_APPROVAL_DECISIONS,
  type SystemAgentApprovalRequestPayload,
} from "../infra/system-agent-approvals.js";
import { runWithRetainedGatewayRootWork } from "../process/gateway-work-admission.js";
import { resolveCommandSecretsFromActiveRuntimeSnapshot } from "../secrets/runtime-command-secrets.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createLazyPromise } from "../shared/lazy-runtime.js";
import type { AgentRuntimeDelegatedAuthority } from "./agent-runtime-identity-token.js";
import { resolveApprovalSessionAudienceWithFallback } from "./approval-session-audience.js";
import { createApprovalWebPushDelivery } from "./approval-web-push.js";
import { createChannelNotificationDestination } from "./channel-notification-destination.js";
import {
  createExecApprovalIosPushDelivery,
  createPluginApprovalIosPushDelivery,
} from "./exec-approval-ios-push.js";
import {
  ExecApprovalManager,
  type OperatorApprovalLifecycleEvent,
  type OperatorStandingGrantMintSpec,
} from "./exec-approval-manager.js";
import {
  createPlacementStandingGrantRuntime,
  type PlacementStandingGrantRuntime,
} from "./operator-approval-placement-grants.js";
import { recoverOperatorApprovalsOnStartup } from "./operator-approval-store.js";
import { offerProtectedCommandInput } from "./protected-command-offer.js";
import { createProtectedCommandSubmissions } from "./protected-command-submission.js";
import { QuestionManager } from "./question-manager.js";
import { publishAppliedApprovalResolution } from "./server-methods/approval-publication.js";
import {
  cancelAgentRuntimeBoundApprovals,
  cancelUnboundRunApprovals,
  cancelWorkerTurnClaimBoundApprovals,
} from "./server-methods/approval-run-cancellation.js";
import { createProtectedCommandInputHandler } from "./server-methods/protected-command-input.js";
import type {
  GatewayRequestContext,
  GatewayRequestHandler,
  GatewayRequestHandlers,
} from "./server-methods/types.js";
import {
  createGatewaySecretsReloader,
  type GatewaySecretsReloaderParams,
} from "./server-secrets-reload.js";
import type { WorkerSessionTurnClaim } from "./worker-environments/placement-record.js";

type ApprovalPayload =
  | ExecApprovalRequestPayload
  | PluginApprovalRequestPayload
  | SystemAgentApprovalRequestPayload;

export function createGatewayAuxHandlers(
  params: GatewaySecretsReloaderParams & {
    scheduler: GatewayScheduler;
    getSecretsStoreOwnerId?: () => string | undefined;
    log: {
      warn?: (message: string) => void;
      error?: (message: string) => void;
      debug?: (message: string) => void;
    };
    onApprovalLifecycle?: (event: OperatorApprovalLifecycleEvent) => void;
    onAgentRunAuthorityClosed?: (
      authority: AgentRunDelegatedAuthority,
      approvalReason?: AgentRunApprovalClosureReason,
    ) => void;
    validateAgentRuntimeDelegatedAuthority?: (authority: AgentRuntimeDelegatedAuthority) => boolean;
    hasRunAbortMarker?: (runId: string) => boolean;
    getNativeApprovalRouteCoordinator: () => ApprovalNativeRouteCoordinator | undefined;
    isSessionViewedByProfile?: (profileId: string, sessionKey: string) => boolean;
    resolveGrantDefaultExpiresAtMs?: (nowMs: number) => number | null;
    registerWorkerTurnClaimClosedHandler?: (
      handler: (claim: WorkerSessionTurnClaim) => void,
    ) => () => void;
  },
) {
  const approvalPersistence = { runtimeEpoch: randomUUID() };
  const placementStandingGrants = createPlacementStandingGrantRuntime({
    runtimeEpoch: approvalPersistence.runtimeEpoch,
  });
  const ready = recoverOperatorApprovalsOnStartup({
    runtimeEpoch: approvalPersistence.runtimeEpoch,
    nowMs: Date.now(),
  });
  const presentationWork = new AsyncWorkScope();
  const trackPresentationWork = (run: () => Promise<void>): Promise<void> =>
    presentationWork.track(() => runWithRetainedGatewayRootWork(run));
  const createApprovalManager = <TPayload extends ApprovalPayload>(
    approvalKind: "exec" | "plugin" | "system-agent",
    resolveAllowedDecisions: (request: TPayload) => readonly ExecApprovalDecision[],
    resolveStandingGrantMint?: (request: TPayload) => OperatorStandingGrantMintSpec | null,
    retainPlacementStandingGrantAsync?: PlacementStandingGrantRuntime["retainAsync"],
  ) =>
    new ExecApprovalManager<TPayload>({
      scheduler: params.scheduler,
      approvalKind,
      persistence: approvalPersistence,
      resolveAudienceSessionKeys: resolveApprovalSessionAudienceWithFallback,
      resolveAllowedDecisions,
      ...(resolveStandingGrantMint ? { resolveStandingGrantMint } : {}),
      ...(retainPlacementStandingGrantAsync ? { retainPlacementStandingGrantAsync } : {}),
      ...(params.resolveGrantDefaultExpiresAtMs
        ? { resolveStandingGrantExpiresAtMs: params.resolveGrantDefaultExpiresAtMs }
        : {}),
      onLifecycle: params.onApprovalLifecycle,
      onExpired: (record, liveRecord) =>
        publishAuthorityClosure({ kind: approvalKind, record, liveRecord }),
      validateAgentRuntimeDelegatedAuthority: params.validateAgentRuntimeDelegatedAuthority,
      onError: (error, context) =>
        params.log.error?.(
          `${context.approvalKind} approval ${context.operation} failed for ${context.approvalId}: ${String(error)}`,
        ),
    });
  const execApprovalManager = createApprovalManager<ExecApprovalRequestPayload>(
    "exec",
    resolveExecApprovalRequestAllowedDecisions,
    (request) => {
      const source = request.cronExecutionSource;
      const operationBinding = request.cronOperationBinding?.trim();
      const agentId = request.agentId?.trim();
      if (!source || !operationBinding || !agentId) {
        return null;
      }
      if (request.runId && params.hasRunAbortMarker?.(request.runId) === true) {
        return null;
      }
      return {
        kind: "cron",
        agentId,
        cronJobId: source.jobId,
        jobConfigRevision: source.jobConfigRevision,
        operationBinding,
      };
    },
  );
  const execApprovalForwarder = createExecApprovalForwarder({
    getNativeApprovalRouteCoordinator: params.getNativeApprovalRouteCoordinator,
  });
  const approvalWebPushDelivery = createApprovalWebPushDelivery({
    getRuntimeConfig,
    log: params.log,
  });
  const approvalChannelDelivery = createChannelNotificationDestination({
    getRuntimeConfig,
    getNativeApprovalRouteCoordinator: params.getNativeApprovalRouteCoordinator,
    ...(params.isSessionViewedByProfile
      ? { isViewedByProfile: params.isSessionViewedByProfile }
      : {}),
  });
  const execApprovalIosPushDelivery = createExecApprovalIosPushDelivery({ log: params.log });
  const loadExecApprovalHandlers = createLazyPromise(
    () =>
      import("./server-methods/exec-approval.js").then(({ createExecApprovalHandlers }) =>
        createExecApprovalHandlers(execApprovalManager, {
          forwarder: execApprovalForwarder,
          iosPushDelivery: execApprovalIosPushDelivery,
        }),
      ),
    { cacheRejections: true },
  );
  const reloadSecrets = createGatewaySecretsReloader(params);
  const loadSecretStoreWriteService = createLazyPromise(
    async () => {
      const { createSecretStoreWriteService } = await import("./server-methods/secrets.js");
      return createSecretStoreWriteService({ reloadSecrets, log: params.log });
    },
    { cacheRejections: true },
  );
  const protectedCommandSubmissions = createProtectedCommandSubmissions();
  const unbindProtectedExec = bindProtectedExecRuntime(async (options) => {
    const approval = execApprovalManager.getLocalSnapshot(options.approvalId);
    const claim = approval && execApprovalManager.readProtectedStdinClaim(approval);
    const requesterId = approval?.requestedByProfileId;
    const runtime = approval?.agentRuntimeDelegatedAuthority;
    const readCurrentRequester = () => {
      const run =
        runtime &&
        getActiveAgentRunDelegatedAuthority(runtime.operationalRunInstance)?.operationalRunInstance;
      return run && readAdmittedLinkedDiscordProfileId(run);
    };
    if (
      !approval ||
      !claim ||
      !requesterId ||
      readCurrentRequester() !== requesterId ||
      approval.request.runId !== options.runId ||
      options.signal?.aborted
    ) {
      return { status: "denied" };
    }
    let exit: Promise<number | null> | undefined;
    const prompt = await offerProtectedCommandInput({
      manager: execApprovalManager,
      cfg: getRuntimeConfig(),
      submissions: protectedCommandSubmissions,
      claim,
      approved: { ...options, hostId: "gateway", requesterId },
      assertCurrent: () => {
        options.assertCurrent();
        if (readCurrentRequester() !== requesterId) {
          throw new Error("Protected input requester is no longer current.");
        }
      },
      revalidate: options.revalidate,
      signal: options.signal,
      observeExit: (result) => {
        exit = result;
      },
      send: options.send,
    });
    if (!prompt) {
      return { status: "denied" };
    }
    const status = await prompt.result;
    if (status === "written") {
      const exitCode = await exit;
      return typeof exitCode === "number"
        ? { status: "exited", exitCode }
        : { status: "unconfirmed" };
    }
    return { status: status === "unconfirmed" ? "unconfirmed" : "denied" };
  });
  const questionManager = new QuestionManager(params.scheduler, () =>
    params.log.warn?.("Question terminal publication failed; answer state retained."),
  );
  const loadQuestionHandlers = createLazyPromise(
    async () => {
      const [{ createQuestionHandlers }, storeWriteService] = await Promise.all([
        import("./server-methods/question.js"),
        loadSecretStoreWriteService(),
      ]);
      return createQuestionHandlers(questionManager, storeWriteService, params.scheduler);
    },
    { cacheRejections: true },
  );
  const pluginApprovalManager = createApprovalManager<PluginApprovalRequestPayload>(
    "plugin",
    resolveCanonicalPluginApprovalRequestAllowedDecisions,
    (request) => {
      if (request.runId && params.hasRunAbortMarker?.(request.runId) === true) {
        return null;
      }
      if (
        request.mcpTool &&
        request.agentId &&
        request.agentId !== "*" &&
        request.agentId !== "default"
      ) {
        const servers = getRuntimeConfig().mcp?.servers;
        const server =
          servers && Object.hasOwn(servers, request.mcpTool.server)
            ? servers[request.mcpTool.server]
            : undefined;
        const mode =
          server &&
          resolveProjectedMcpCodexToolApprovalMode(request.mcpTool.server, server, server);
        if (server && server.enabled !== false && (mode === undefined || mode === "auto")) {
          return { kind: "mcp-tool", agentId: request.agentId, ...request.mcpTool };
        }
      }
      if (!request.placementGrant) {
        return null;
      }
      return { kind: "placement", ...request.placementGrant };
    },
    placementStandingGrants.retainAsync,
  );
  const systemAgentApprovalManager = createApprovalManager<SystemAgentApprovalRequestPayload>(
    "system-agent",
    () => SYSTEM_AGENT_APPROVAL_DECISIONS,
  );
  const approvalManagers = [execApprovalManager, pluginApprovalManager, systemAgentApprovalManager];
  const pluginApprovalIosPushDelivery = createPluginApprovalIosPushDelivery({ log: params.log });
  type PendingAuthorityPublication = {
    kind: ChannelApprovalKind;
    record: Parameters<typeof publishAppliedApprovalResolution>[0]["record"];
    liveRecord: Parameters<typeof publishAppliedApprovalResolution>[0]["liveRecord"];
  };
  let approvalPublicationContext: GatewayRequestContext | undefined;
  const pendingAuthorityPublications: PendingAuthorityPublication[] = [];
  const publishResolution = (
    { kind, record, liveRecord }: PendingAuthorityPublication,
    context: GatewayRequestContext,
    reason: "authority-close" | "run-abort",
  ) => {
    void trackPresentationWork(() =>
      publishAppliedApprovalResolution({
        record,
        liveRecord,
        context,
        forwarder: execApprovalForwarder,
        ...(kind === "exec"
          ? { iosPushDelivery: execApprovalIosPushDelivery }
          : kind === "plugin"
            ? { pluginIosPushDelivery: pluginApprovalIosPushDelivery }
            : {}),
      }).catch((error: unknown) => {
        context.logGateway?.error?.(
          `${kind} approvals: ${reason} publication failed: ${String(error)}`,
        );
      }),
    );
  };
  const publishAuthorityClosure = (publication: PendingAuthorityPublication) => {
    if (presentationWork.isClosing) {
      return;
    }
    if (approvalPublicationContext) {
      publishResolution(publication, approvalPublicationContext, "authority-close");
    } else {
      pendingAuthorityPublications.push(publication);
    }
  };
  const bindApprovalPublicationContext = (context: GatewayRequestContext) => {
    if (presentationWork.isClosing) {
      return;
    }
    approvalPublicationContext = context;
    for (const publication of pendingAuthorityPublications.splice(0)) {
      publishAuthorityClosure(publication);
    }
  };
  const unregisterApprovalAuthorityClosedObserver = registerAgentRunDelegatedAuthorityClosedHandler(
    (authority, approvalReason) => {
      for (const manager of approvalManagers) {
        const kind = manager.approvalKind;
        void cancelAgentRuntimeBoundApprovals<ApprovalPayload>({
          authority,
          reason: approvalReason,
          manager,
          publish: (record, liveRecord) => publishAuthorityClosure({ kind, record, liveRecord }),
        }).catch((error: unknown) => {
          params.log.error?.(
            `${kind} approvals: authority-close settlement failed: ${String(error)}`,
          );
        });
      }
      questionManager.cancelClosedAuthorities(authority.operationalRunInstance);
      params.onAgentRunAuthorityClosed?.(authority, approvalReason);
    },
  );
  const unregisterWorkerTurnClaimClosedObserver = params.registerWorkerTurnClaimClosedHandler?.(
    (claim) => {
      for (const manager of approvalManagers) {
        const kind = manager.approvalKind;
        void cancelWorkerTurnClaimBoundApprovals<ApprovalPayload>({
          claim,
          manager,
          publish: (record, liveRecord) => publishAuthorityClosure({ kind, record, liveRecord }),
        }).catch((error: unknown) => {
          params.log.error?.(`${kind} approvals: worker-claim settlement failed: ${String(error)}`);
        });
      }
      questionManager.cancelClosedAuthorities({ runId: claim.runId });
    },
  );
  const cancelRunBoundApprovals = (
    target: string | AgentRunDelegatedAuthority,
    context: GatewayRequestContext,
  ): Promise<number> => {
    if (presentationWork.isClosing) {
      return Promise.resolve(0);
    }
    const cancellations: Promise<number>[] = [];
    for (const manager of approvalManagers) {
      const kind = manager.approvalKind;
      const publish = (
        record: PendingAuthorityPublication["record"],
        liveRecord: PendingAuthorityPublication["liveRecord"],
      ) => publishResolution({ kind, record, liveRecord }, context, "run-abort");
      cancellations.push(
        typeof target === "string"
          ? cancelUnboundRunApprovals<ApprovalPayload>({ runId: target, manager, publish })
          : cancelAgentRuntimeBoundApprovals<ApprovalPayload>({
              authority: target,
              reason: "permission-change",
              manager,
              publish,
            }),
      );
    }
    return Promise.all(cancellations).then((counts) =>
      counts.reduce((sum, count) => sum + count, 0),
    );
  };
  const loadPluginApprovalHandlers = createLazyPromise(
    () =>
      import("./server-methods/plugin-approval.js").then(({ createPluginApprovalHandlers }) =>
        createPluginApprovalHandlers(pluginApprovalManager, {
          forwarder: execApprovalForwarder,
          iosPushDelivery: pluginApprovalIosPushDelivery,
        }),
      ),
    { cacheRejections: true },
  );
  const loadApprovalHandlers = createLazyPromise(
    () =>
      import("./server-methods/approval.js").then(({ createApprovalHandlers }) =>
        createApprovalHandlers({
          execApprovalManager,
          pluginApprovalManager,
          systemAgentApprovalManager,
          forwarder: execApprovalForwarder,
          iosPushDelivery: execApprovalIosPushDelivery,
          pluginIosPushDelivery: pluginApprovalIosPushDelivery,
        }),
      ),
    { cacheRejections: true },
  );
  const loadSecretsHandlers = createLazyPromise(
    async () => {
      const [{ createSecretsHandlers }, storeWriteService] = await Promise.all([
        import("./server-methods/secrets.js"),
        loadSecretStoreWriteService(),
      ]);
      return createSecretsHandlers({
        getSecretsStoreOwnerId: params.getSecretsStoreOwnerId,
        reloadSecrets,
        storeWriteService,
        log: params.log,
        resolveSecrets: async ({
          allowedPaths,
          commandName,
          forcedActivePaths,
          optionalActivePaths,
          providerOverrides,
          targetIds,
        }) => {
          const { assignments, diagnostics, inactiveRefPaths } =
            await resolveCommandSecretsFromActiveRuntimeSnapshot({
              commandName,
              targetIds: new Set(targetIds),
              ...(allowedPaths ? { allowedPaths: new Set(allowedPaths) } : {}),
              ...(forcedActivePaths ? { forcedActivePaths: new Set(forcedActivePaths) } : {}),
              ...(optionalActivePaths ? { optionalActivePaths: new Set(optionalActivePaths) } : {}),
              ...(providerOverrides ? { providerOverrides } : {}),
            });
          return { assignments, diagnostics, inactiveRefPaths };
        },
      });
    },
    { cacheRejections: true },
  );

  const beginCloseApprovalObservers = () => {
    for (const manager of approvalManagers) {
      manager.beginClose();
    }
  };
  let stopPromise: Promise<void> | undefined;
  const stopOperatorInteractions = (): Promise<void> => {
    if (!stopPromise) {
      stopPromise = (async () => {
        unregisterWorkerTurnClaimClosedObserver?.();
        unregisterApprovalAuthorityClosedObserver();
        beginCloseApprovalObservers();
        for (const manager of approvalManagers) {
          manager.retire();
        }
        unbindProtectedExec();
        protectedCommandSubmissions.close();
        questionManager.close();
        await Promise.allSettled([ready]);
        await questionManager.drain();
        await Promise.all(approvalManagers.map((manager) => manager.drain()));
        await presentationWork.drain();
        await execApprovalForwarder.stop();
        approvalPublicationContext = undefined;
        pendingAuthorityPublications.length = 0;
      })();
    }
    return stopPromise;
  };

  void trackPresentationWork(async () => {
    try {
      await ready;
      await approvalWebPushDelivery.recoverTerminalDeliveries();
    } catch (error: unknown) {
      params.log.error?.(`approval Web Push restart recovery failed: ${String(error)}`);
    }
  });

  const bindLazyHandlers =
    (load: () => Promise<GatewayRequestHandlers>) =>
    (method: string): GatewayRequestHandler =>
    async (opts) => {
      const handler = (await load())[method];
      if (!handler) {
        throw new Error(`lazy gateway handler not found: ${method}`);
      }
      await handler(opts);
    };
  const execApprovalHandler = bindLazyHandlers(loadExecApprovalHandlers);
  const pluginApprovalHandler = bindLazyHandlers(loadPluginApprovalHandlers);
  const approvalHandler = bindLazyHandlers(loadApprovalHandlers);
  const questionHandler = bindLazyHandlers(loadQuestionHandlers);
  const secretsHandler = bindLazyHandlers(loadSecretsHandlers);

  return {
    ready,
    execApprovalManager,
    cancelRunBoundApprovals,
    forwardPluginApprovalRequest: execApprovalForwarder.handlePluginApprovalRequested,
    forwardExecApprovalRequest: execApprovalForwarder.handleRequested,
    forwardSystemAgentApprovalRequest: execApprovalForwarder.handleSystemAgentApprovalRequested,
    forwardSystemAgentApprovalResolved: execApprovalForwarder.handleSystemAgentApprovalResolved,
    execApprovalIosPushDelivery,
    approvalWebPushDelivery,
    approvalChannelDelivery,
    pluginApprovalIosPushDelivery,
    pluginApprovalManager,
    placementStandingGrants,
    systemAgentApprovalManager,
    bindApprovalPublicationContext,
    beginCloseApprovalObservers,
    stopOperatorInteractions,
    questionManager,
    extraHandlers: {
      "exec.protectedInput.submit": createProtectedCommandInputHandler(protectedCommandSubmissions),
      "exec.approval.get": execApprovalHandler("exec.approval.get"),
      "exec.approval.list": execApprovalHandler("exec.approval.list"),
      "exec.approval.request": execApprovalHandler("exec.approval.request"),
      "exec.approval.waitDecision": execApprovalHandler("exec.approval.waitDecision"),
      "exec.approval.resolve": execApprovalHandler("exec.approval.resolve"),
      "exec.approval.grants.list": execApprovalHandler("exec.approval.grants.list"),
      "exec.approval.grants.revoke": execApprovalHandler("exec.approval.grants.revoke"),
      "plugin.approval.list": pluginApprovalHandler("plugin.approval.list"),
      "plugin.approval.request": pluginApprovalHandler("plugin.approval.request"),
      "plugin.approval.waitDecision": pluginApprovalHandler("plugin.approval.waitDecision"),
      "plugin.approval.resolve": pluginApprovalHandler("plugin.approval.resolve"),
      "approval.get": approvalHandler("approval.get"),
      "approval.history": approvalHandler("approval.history"),
      "approval.resolve": approvalHandler("approval.resolve"),
      "question.request": questionHandler("question.request"),
      "question.waitAnswer": questionHandler("question.waitAnswer"),
      "question.resolve": questionHandler("question.resolve"),
      "question.get": questionHandler("question.get"),
      "question.list": questionHandler("question.list"),
      "secrets.reload": secretsHandler("secrets.reload"),
      "secrets.resolve": secretsHandler("secrets.resolve"),
      "secrets.store.list": secretsHandler("secrets.store.list"),
      "secrets.store.set": secretsHandler("secrets.store.set"),
      "secrets.store.delete": secretsHandler("secrets.store.delete"),
      "secrets.store.import": secretsHandler("secrets.store.import"),
      "secrets.store.allowedHosts": secretsHandler("secrets.store.allowedHosts"),
    },
  };
}
