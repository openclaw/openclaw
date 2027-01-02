import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { resolveSessionThreadInfo } from "../../channels/plugins/session-conversation.js";
import { createRuntimeConfigReader } from "../../config/runtime-snapshot.js";
import { resolveSessionFullAccessConsent } from "../../config/sessions/permission-selection.js";
import type { SessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { bindInProcessSessionRun } from "../../gateway/in-process-session-run.js";
import {
  bindInProcessSubagentResume,
  readInProcessSubagentResume,
} from "../../gateway/in-process-subagent-resume.js";
import type { RestoredGatewayOperatorAuthority } from "../../gateway/operator-run-recovery.js";
import { requestSessionCommunicationApproval } from "../../gateway/session-communication-approval.js";
import { withSessionSendDelivery } from "../../gateway/session-send-delivery.js";
import { resolveSessionChildController } from "../../gateway/session-utils-core.js";
import { validateAgentRunDelegatedAuthority } from "../../infra/agent-run-registry.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import {
  communicationEndpointBinding,
  communicationEntryBinding,
  isSessionCommunicationExempt,
  planSessionCommunication,
  type CommunicationEndpoint,
  type CommunicationApproval,
} from "../../sessions/communication-admission.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import {
  sessionChanges,
  sessionChangeScopeAffectsStoredRows,
} from "../../sessions/session-row-changes.js";
import { formatSystemTurnPrompt } from "../../sessions/system-turn-prompt.js";
import { registerActiveEmbeddedRunHumanInputWait } from "../embedded-agent-runner/run-state.js";
import type { ExecPolicyOverrides } from "../exec-defaults.js";
import { resolveSandboxRuntimeStatus } from "../sandbox/runtime-status.js";
import { resolveSessionPermissionExecPolicy } from "../session-permission-exec-mode.js";
import { CollectorContinuationError } from "../subagents/collector-input-contract.js";
import { getLatestLiveSubagentRunByChildSessionKey } from "../subagents/registry/subagent-registry-read.js";
import type { PreparedSessionPermissionPolicy } from "../tool-fs-policy.types.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import {
  getInProcessGatewayToolContext,
  type AgentToolGatewayRequestCaller,
} from "./in-process-gateway.js";
import { asUserRefusal, captureOrchestratorGrant } from "./session-orchestrator-grant.js";
import {
  createAgentToAgentPolicy,
  formatSessionToolAccessDenial,
  resolveEffectiveSessionToolsVisibility,
  resolveSandboxedSessionToolContext,
  resolveSessionToolAccess,
} from "./sessions-access.js";
import {
  readSessionCommunicationLineage,
  readSessionCommunicationEndpoint,
} from "./sessions-send-communication-endpoint.js";

const log = createSubsystemLogger("gateway/session-communication");

class SessionCommunicationDeniedError extends Error {}

const ownerTargetRefusal =
  "This message was not sent. The trusted agent cannot message this chat as the owner. Choose an existing chat that is not incognito, not its own chat and not one of its supervised child tasks.";

export const THREAD_TARGET_REFUSAL =
  "sessions_send cannot target a thread session unless tools.sessions.allowThreadTargets is enabled. Nothing was queued. Continue in the original thread or ask the user for a new turn.";

export async function prepareSessionsSendCommunication(params: {
  config: OpenClawConfig;
  sourcePermissionPolicy?: PreparedSessionPermissionPolicy;
  sourceExecOverrides?: ExecPolicyOverrides;
  source: CommunicationEndpoint;
  target: CommunicationEndpoint;
  addressedJob?: CommunicationEndpoint;
  message: string;
  dispatchMessage?: string;
  senderPermissionLabel?: string;
  allowWorkerMessage?: boolean;
  inputProvenance?: InputProvenance;
  access?: {
    sandboxed?: boolean;
    requesterOwned?: boolean;
    authorizationTargetSessionKey?: string;
    expectedSessionId?: string;
    controllerOnly?: boolean;
  };
  ensureTarget?: (assertCurrent: () => void) => Promise<CommunicationEndpoint>;
  signal?: AbortSignal;
  expectTask?: boolean;
  oneWay?: boolean;
  allowApproval?: boolean;
  assertSourceCurrent?: () => void;
  assertAccessCurrent?: () => void;
  callGateway: AgentToolGatewayRequestCaller;
}) {
  const message = params.message;
  const targetAgentId = params.target.agentId;
  const targetSessionKey = params.target.sessionKey;
  const targetsThread = Boolean(resolveSessionThreadInfo(targetSessionKey).threadId);
  const caller = getGatewayToolCallerIdentity();
  const context = getInProcessGatewayToolContext();
  const requireOwner = context?.startupRequiredAgentId === params.source.agentId;
  if (requireOwner && !params.allowWorkerMessage) {
    throw new SessionCommunicationDeniedError(
      "This message was not sent. The trusted agent sends as the owner, which supports only mode followup or steer. Use one of them and omit the user field.",
    );
  }
  if (requireOwner && !params.target.entry) {
    throw new SessionCommunicationDeniedError(ownerTargetRefusal);
  }
  const run = caller?.operationalRunInstance;
  const config = params.config;
  const readConfig = createRuntimeConfigReader(config);
  const currentPolicyConfig = () => context?.getRuntimeConfig() ?? readConfig();
  const currentConfig = currentPolicyConfig();
  const policyConfigs = config === currentConfig ? [config] : [config, currentConfig];
  const sandboxed =
    params.access?.sandboxed === true ||
    policyConfigs.some(
      (policyConfig) =>
        resolveSandboxRuntimeStatus({
          cfg: policyConfig,
          agentId: params.source.agentId,
          sessionKey: params.source.sessionKey,
          preparedSessionEntry: params.source.entry ?? null,
        }).sandboxed,
    );
  const sourcePolicy = params.sourcePermissionPolicy;
  const sourceExec = sourcePolicy
    ? resolveSessionPermissionExecPolicy(sourcePolicy, params.sourceExecOverrides)
    : undefined;
  const sourceFullAccessConsent =
    params.allowApproval !== false &&
    !sandboxed &&
    sourceExec?.security === "full" &&
    sourceExec.ask === "off" &&
    resolveSessionFullAccessConsent({
      sessionId: params.source.entry?.sessionId,
      permissionMode: sourcePolicy?.mode,
      fullAccessConsentSessionId: sourcePolicy?.fullAccessConsentSessionId,
    }) !== undefined;
  const accessPolicies = policyConfigs.map((policyConfig) => ({
    scope: resolveSandboxedSessionToolContext({
      cfg: policyConfig,
      agentSessionKey: params.source.sessionKey,
      requesterAgentId: params.source.agentId,
      sandboxed,
    }),
    visibility: resolveEffectiveSessionToolsVisibility({ cfg: policyConfig, sandboxed }),
    a2aPolicy: createAgentToAgentPolicy(policyConfig, { sandboxed }),
  }));
  let closed = false;
  let dirty = false;
  const changedBindings = new Map<CommunicationEndpoint, string>();
  let currentTarget = params.target;
  let creatingTarget = false;
  let endpoints: CommunicationEndpoint[] = [params.source, params.target];
  const assertSource = () => {
    if (closed) {
      throw new Error("Session communication admission closed.");
    }
    params.signal?.throwIfAborted();
    params.assertSourceCurrent?.();
    params.assertAccessCurrent?.();
    const targetEntry = currentTarget.entry;
    const controller =
      targetEntry &&
      resolveSessionChildController(targetSessionKey, targetEntry, params.source.sessionKey);
    if (controller && controller !== params.source.sessionKey) {
      throw new SessionCommunicationDeniedError(
        "Child is controlled by another active session; wait for that work to finish before continuing it.",
      );
    }
    if (
      currentPolicyConfig() !== currentConfig ||
      (requireOwner &&
        context?.getCommittedRuntimeConfig &&
        context.getCommittedRuntimeConfig() !== currentConfig)
    ) {
      throw new Error("Communication policy changed; send the message again for a new decision.");
    }
    if (
      targetsThread &&
      policyConfigs.some(
        (policyConfig) => policyConfig.tools?.sessions?.allowThreadTargets !== true,
      )
    ) {
      throw new Error(THREAD_TARGET_REFUSAL);
    }
  };
  const unsubscribe = sessionChanges.subscribeFacts((change) => {
    if (
      !sessionChangeScopeAffectsStoredRows(change) &&
      !("all" in change && change.scope === "config")
    ) {
      return;
    }
    if ("all" in change) {
      if (
        creatingTarget &&
        typeof change.scope === "object" &&
        change.scope.topology === true &&
        change.scope.agentId === targetAgentId
      ) {
        return;
      }
      dirty = true;
      return;
    }
    const selected = endpoints.filter(
      (endpoint) =>
        endpoint.sessionKey === change.sessionKey &&
        (!change.agentId || endpoint.agentId === change.agentId) &&
        !(
          creatingTarget &&
          !endpoint.entry &&
          endpoint.agentId === targetAgentId &&
          endpoint.sessionKey === targetSessionKey
        ),
    );
    if (
      !selected.length ||
      (!change.facts && !change.factsInvalidated) ||
      change.facts?.kind === "unchanged" ||
      change.facts?.kind === "participants" ||
      change.facts?.kind === "category"
    ) {
      return;
    }
    const facts = change.facts;
    if (
      (facts?.kind === "entry" || facts?.kind === "replacement") &&
      facts.communicationBinding !== undefined
    ) {
      for (const endpoint of selected) {
        if (communicationEntryBinding(endpoint.entry) !== facts.communicationBinding) {
          const previous = changedBindings.get(endpoint);
          if (previous !== undefined && previous !== facts.communicationBinding) {
            dirty = true;
          }
          changedBindings.set(endpoint, facts.communicationBinding);
        }
      }
    } else {
      dirty = true;
    }
  });
  const read = (endpoint: CommunicationEndpoint) =>
    readSessionCommunicationEndpoint({
      config: currentConfig,
      endpoint,
      assertCurrent: assertSource,
    });
  const task = getLatestLiveSubagentRunByChildSessionKey(
    params.target.sessionKey,
    undefined,
    params.target.agentId,
  );
  const ownedTask = Boolean(
    caller &&
    caller.agentId === params.source.agentId &&
    caller.sessionKey === params.source.sessionKey &&
    task &&
    task.requesterSessionKey === params.source.sessionKey &&
    task.requesterAgentId === params.source.agentId &&
    (!task.controllerSessionKey || task.controllerSessionKey === params.source.sessionKey) &&
    params.target.entry?.spawnedBy === params.source.sessionKey &&
    !task.killIntent &&
    !task.killReconciliation &&
    task.cleanupCompletedAt === undefined,
  );
  const ownedCollector = ownedTask && task?.collect === true;
  const assertTask = () => {
    if (
      params.access?.controllerOnly &&
      (!currentTarget.entry ||
        resolveSessionChildController(targetSessionKey, currentTarget.entry) !==
          params.source.sessionKey)
    ) {
      throw new SessionCommunicationDeniedError("Child controller access changed before delivery.");
    }
    if (!ownedTask && !params.expectTask) {
      return;
    }
    const current = getLatestLiveSubagentRunByChildSessionKey(
      targetSessionKey,
      undefined,
      targetAgentId,
    );
    if (
      !current ||
      current.killIntent ||
      current.killReconciliation ||
      (ownedTask && current.cleanupCompletedAt !== undefined)
    ) {
      throw ownedCollector
        ? new CollectorContinuationError()
        : new Error("The target task ended or was cancelled; no message was sent.");
    }
    if (current.controllerSessionKey && current.controllerSessionKey !== params.source.sessionKey) {
      throw new SessionCommunicationDeniedError(
        "The target task is controlled by another session.",
      );
    }
  };
  let sendAccess: (RestoredGatewayOperatorAuthority & { assertCurrent: () => void }) | undefined;
  const close = () => {
    if (!closed) {
      closed = true;
      unsubscribe();
      sendAccess?.release();
      params.signal?.removeEventListener("abort", close);
    }
  };
  params.signal?.addEventListener("abort", close, { once: true });
  try {
    assertSource();
    const includeScheduled = !isSessionCommunicationExempt({
      source: params.source,
      target: params.target,
      ownedTask,
    });
    const readLineage = (endpoint: CommunicationEndpoint) =>
      readSessionCommunicationLineage(endpoint, read, assertSource, {
        config: currentConfig,
        includeScheduled,
        cron: context?.cron,
      });
    let source = await readLineage(params.source);
    let target = await readLineage(params.target);
    if (
      params.addressedJob &&
      !target.some(
        (endpoint) =>
          endpoint.agentId === params.addressedJob!.agentId &&
          endpoint.sessionKey === params.addressedJob!.sessionKey,
      )
    ) {
      target.push(...(await readLineage(params.addressedJob)));
    }
    endpoints = [...source, ...target];
    let bindings = endpoints.map(communicationEndpointBinding);
    const assertAccess = async () => {
      assertSource();
      for (const { scope, visibility, a2aPolicy } of accessPolicies) {
        const decision = await resolveSessionToolAccess({
          action: "send",
          requesterAgentId: params.source.agentId,
          requesterSessionKey: params.source.sessionKey,
          mainSessionKey: scope.mainSessionKey,
          targetAgentId: target[0]!.agentId,
          targetSessionKey: target[0]!.sessionKey,
          authorizationTargetSessionKey:
            params.access?.authorizationTargetSessionKey ??
            (parseAgentSessionKey(target[0]!.sessionKey)
              ? target[0]!.sessionKey
              : "agent:" + target[0]!.agentId + ":" + target[0]!.sessionKey),
          requesterOwned:
            params.access?.requesterOwned === true ||
            target[0]!.entry?.spawnedBy === params.source.sessionKey,
          visibility,
          a2aPolicy,
          callGateway: params.callGateway,
        });
        assertSource();
        if (!decision.allowed) {
          throw new SessionCommunicationDeniedError(
            formatSessionToolAccessDenial(decision, {
              action: "send",
              targetSessionKey: target[0]!.sessionKey,
            }),
          );
        }
        const expected = decision.expectedSessionId ?? params.access?.expectedSessionId;
        if (expected && target[0]!.entry?.sessionId !== expected) {
          throw new Error(
            "Session communication access grant no longer names the prepared target.",
          );
        }
      }
    };
    const refresh = async () => {
      assertSource();
      assertTask();
      if (dirty || changedBindings.size > 0) {
        throw new Error(
          "Session communication changed before delivery; send again for a new decision.",
        );
      }
      const current = await Promise.all(endpoints.map(read));
      await assertAccess();
      if (
        dirty ||
        changedBindings.size > 0 ||
        current.some(
          (endpoint, index) => communicationEndpointBinding(endpoint) !== bindings[index],
        )
      ) {
        throw new Error(
          "Session communication changed before delivery; no message was authorized for the new state.",
        );
      }
    };
    const plan = () => {
      const approvals = new Map<string, CommunicationApproval>();
      for (const policyConfig of policyConfigs) {
        const result = planSessionCommunication({
          config: policyConfig,
          source,
          target,
          ownedTask,
          sourceFullAccessConsent,
        });
        if (!result.allowed) {
          throw new SessionCommunicationDeniedError(result.error);
        }
        for (const approval of result.approvals) {
          approvals.set(
            JSON.stringify([
              approval.direction,
              approval.endpoint.agentId,
              approval.endpoint.sessionKey,
            ]),
            approval,
          );
        }
      }
      return { approvals: [...approvals.values()] };
    };
    const initialPlan = plan();
    await refresh();
    const destination = currentTarget.entry;
    const reachable =
      !ownedTask &&
      (params.source.agentId !== currentTarget.agentId ||
        params.source.sessionKey !== currentTarget.sessionKey) &&
      destination?.sessionId &&
      !destination.incognito;
    const grant =
      context &&
      run &&
      reachable &&
      !sandboxed &&
      params.allowWorkerMessage &&
      params.inputProvenance?.sourceTool === "sessions_send" &&
      context.isSessionOrchestrator?.(params.source.agentId)
        ? captureOrchestratorGrant(
            { agentId: params.source.agentId, sessionKey: params.source.sessionKey },
            context,
          )
        : undefined;
    const ownerRequest = grant?.commitGuard(params.signal);
    if (requireOwner && !ownerRequest) {
      throw new SessionCommunicationDeniedError(reachable ? asUserRefusal : ownerTargetRefusal);
    }
    if (ownerRequest && grant && context && destination) {
      const [
        { captureQueuedOperatorRecoverySource },
        { restoreGatewayQueuedOperatorRecovery },
        { prepareSessionPrincipalRunAuthority },
      ] = await Promise.all([
        import("../../gateway/operator-run-recovery-source.js"),
        import("../../gateway/operator-run-recovery.js"),
        import("../../gateway/session-sharing-authorization-async.js"),
      ]);
      const authority = caller?.operatorAuthority;
      const live = captureQueuedOperatorRecoverySource(authority);
      const liveAuthority =
        authority?.authPolicy &&
        authority.recoverySnapshotUnavailableReason &&
        authority.recoverySnapshotUnavailableReason !== "unauthenticated"
          ? authority
          : undefined;
      const saved = source[0]?.entry?.operatorSources?.[grant.profileId];
      const signIn =
        live && (liveAuthority || live.kind !== "unavailable") && live.kind !== "local-owner"
          ? live
          : saved && !saved.participationCeiling
            ? { kind: "gateway" as const, snapshot: saved }
            : undefined;
      if (!signIn && grant.profileId !== GATEWAY_OWNER_PROFILE_ID) {
        throw new SessionCommunicationDeniedError(
          "Cannot verify your current sign-in. Send a message in the coordinator chat while signed in, then retry.",
        );
      }
      const assertCurrent = () => {
        assertSource();
        ownerRequest();
      };
      const restored =
        signIn &&
        (await restoreGatewayQueuedOperatorRecovery({
          context,
          source: signIn,
          liveAuthority,
          agentId: targetAgentId,
          assertCurrent,
        }));
      if (
        restored &&
        (restored.authority.profileId !== grant.profileId || !restored.authority.grant.owner)
      ) {
        restored.release();
        throw new SessionCommunicationDeniedError(asUserRefusal);
      }
      const access = await prepareSessionPrincipalRunAuthority({
        context,
        restored,
        profileId: grant.profileId,
        agentId: targetAgentId,
        sessionKey: targetSessionKey,
        sessionId: destination.sessionId,
        storePath: currentTarget.storePath,
        assertCurrent,
      });
      if (closed || access.participationCeiling || !access.authority.grant.owner) {
        access.release();
        throw new SessionCommunicationDeniedError(asUserRefusal);
      }
      sendAccess = access;
      access.assertCurrent();
    }
    const approve = async (approval: (typeof initialPlan.approvals)[number]) => {
      ownerRequest?.();
      if (approval.automatic) {
        await refresh();
        log.info("Session communication automatically approved", {
          source: "session-full",
          decision: "allow-once",
          direction: approval.direction,
          agentId: approval.endpoint.agentId,
          sessionKey: approval.endpoint.sessionKey,
        });
        return;
      }
      if (params.allowApproval === false) {
        throw new SessionCommunicationDeniedError(
          "Session delivery requires fresh human communication approval.",
        );
      }
      await refresh();
      if (!context || (!caller?.operationalRunInstance && !params.assertSourceCurrent)) {
        throw new Error("Human communication approval requires a live admitted Gateway caller.");
      }
      await requestSessionCommunicationApproval({
        context,
        approval,
        source: params.source,
        target: target[0]!,
        message,
        assertCurrent: () => {
          assertSource();
          assertTask();
          if (
            caller?.approvalAuthority &&
            !validateAgentRunDelegatedAuthority(caller.approvalAuthority)
          ) {
            throw new Error("Session communication requires valid delegated approval authority.");
          }
          if (dirty || changedBindings.size > 0) {
            throw new Error("Session communication state changed before approval.");
          }
        },
        signal: params.signal,
        requesterRun: caller?.operationalRunInstance,
        registerHumanInputWait: caller?.approvalAuthority
          ? (pending) => registerActiveEmbeddedRunHumanInputWait(caller.approvalAuthority!, pending)
          : undefined,
      });
      await refresh();
    };
    for (const approval of initialPlan.approvals.filter((item) => item.direction === "send")) {
      await approve(approval);
    }
    if (!target[0]!.entry) {
      if (!params.ensureTarget) {
        throw new Error("Communication requires an existing target session.");
      }
      await refresh();
      creatingTarget = true;
      let created: CommunicationEndpoint;
      try {
        created = await params.ensureTarget(() => {
          assertSource();
          if (dirty || changedBindings.size > 0) {
            throw new Error("Session communication state changed before creation.");
          }
        });
      } finally {
        creatingTarget = false;
      }
      assertSource();
      if (
        !created.entry ||
        created.agentId !== params.target.agentId ||
        created.sessionKey !== params.target.sessionKey
      ) {
        throw new Error("Created target differs from the approved communication operation.");
      }
      target = await readLineage(created);
      if (
        !source[0]!.entry &&
        source[0]!.agentId === created.agentId &&
        source[0]!.sessionKey === created.sessionKey &&
        source[0]!.storePath === created.storePath
      ) {
        source = target;
      }
      endpoints = [...source, ...target];
      bindings = endpoints.map(communicationEndpointBinding);
      plan();
      await refresh();
    }
    for (const approval of plan().approvals.filter((item) => item.direction === "receive")) {
      await approve(approval);
    }
    ownerRequest?.();
    const inputProvenance: InputProvenance | undefined = ownerRequest
      ? { kind: "external_user", sourceTool: "sessions_send" }
      : params.inputProvenance;
    let dispatchMessage = ownerRequest ? message : (params.dispatchMessage ?? message);
    const label = params.senderPermissionLabel;
    if (label) {
      const note = ownerRequest
        ? `For this request, tools are limited to what ${label} allows.`
        : `This request came from session ${params.source.sessionKey}, which runs in ${label}. For this request, tools are limited to what ${label} allows; the user can ask you directly.`;
      dispatchMessage = `${formatSystemTurnPrompt(note)}\n\n${dispatchMessage}`;
    }
    const assertCurrent: SessionSourceAssertion = () => {
      sendAccess?.assertCurrent();
      ownerRequest?.();
      assertSource();
      assertTask();
      if (dirty || changedBindings.size > 0) {
        throw new Error("Session communication state changed before admission.");
      }
    };
    assertCurrent.onSessionCompactionCommitted = (transition, entry) => {
      const previous = target[0]!;
      const expected = previous.entry;
      if (
        !expected ||
        entry.sessionId !== transition.current.sessionId ||
        entry.lifecycleRevision !== transition.current.lifecycleRevision ||
        entry.lifecycleRevision !== expected.lifecycleRevision ||
        communicationEntryBinding({
          ...entry,
          sessionId: expected.sessionId,
          previousSessionId: expected.previousSessionId,
        }) !== communicationEntryBinding(expected) ||
        (expected.sessionId !== entry.sessionId &&
          (transition.previous?.sessionId !== expected.sessionId ||
            transition.previous.lifecycleRevision !== expected.lifecycleRevision))
      ) {
        throw new Error("Compaction no longer names the admitted communication target.");
      }
      const previousBinding = communicationEndpointBinding(previous);
      const committedBinding = communicationEntryBinding(entry);
      const advance = (endpoint: CommunicationEndpoint) => {
        if (communicationEndpointBinding(endpoint) !== previousBinding) {
          return endpoint;
        }
        if (changedBindings.get(endpoint) === committedBinding) {
          changedBindings.delete(endpoint);
        }
        return { ...endpoint, entry };
      };
      source = source.map(advance);
      target = target.map(advance);
      currentTarget = target[0]!;
      endpoints = [...source, ...target];
      bindings = endpoints.map(communicationEndpointBinding);
    };
    assertCurrent.onSessionResetCommitted = (transition, entry) => {
      const previous = target[0]!;
      const expected = previous.entry;
      if (
        !expected ||
        entry.sessionId !== transition.current.sessionId ||
        entry.lifecycleRevision !== transition.current.lifecycleRevision ||
        entry.sessionId !== expected.sessionId ||
        transition.previous?.sessionId !== expected.sessionId ||
        transition.previous.lifecycleRevision !== expected.lifecycleRevision
      ) {
        throw new Error("Reset no longer names the admitted communication target.");
      }
      const previousBinding = communicationEndpointBinding(previous);
      const committedBinding = communicationEntryBinding(entry);
      const advance = (endpoint: CommunicationEndpoint) => {
        if (communicationEndpointBinding(endpoint) !== previousBinding) {
          return endpoint;
        }
        if (changedBindings.get(endpoint) === committedBinding) {
          changedBindings.delete(endpoint);
        }
        return { ...endpoint, entry };
      };
      source = source.map(advance);
      target = target.map(advance);
      currentTarget = target[0]!;
      endpoints = [...source, ...target];
      bindings = endpoints.map(communicationEndpointBinding);
    };
    await refresh();
    const callGateway = async <T>(
      request: Parameters<AgentToolGatewayRequestCaller>[0],
    ): Promise<T> => {
      if (request.method !== "agent") {
        return params.callGateway<T>(request);
      }
      await refresh();
      if (
        !isRecord(request.params) ||
        request.params.sessionKey !== targetSessionKey ||
        request.params.agentId !== targetAgentId ||
        request.params.message !== dispatchMessage ||
        !isDeepStrictEqual(request.params.inputProvenance, inputProvenance)
      ) {
        throw new Error("Communication approval cannot be redirected to another session.");
      }

      const runId = request.params.idempotencyKey;
      const hasRunId = typeof runId === "string";
      const resume = readInProcessSubagentResume(request);
      const endpoint = target[0]!;
      if (!endpoint.entry) {
        throw new Error("The target session was deleted; no message was sent.");
      }
      let input: Record<string, unknown> = {
        ...request.params,
        expectedExistingSessionId: endpoint.entry.sessionId,
        expectedExistingSessionLifecycleRevision: endpoint.entry.lifecycleRevision ?? null,
      };
      if (context && hasRunId) {
        input = bindInProcessSessionRun(input, {
          sessionKey: targetSessionKey,
          sessionId: endpoint.entry.sessionId,
          lifecycleRevision: endpoint.entry.lifecycleRevision ?? null,
          runId,
        });
      }
      const expectedInput = structuredClone(input);
      const assertAdmission: SessionSourceAssertion = () => {
        request.sessionMutationCommitGuard?.();
        assertCurrent();
        if (!isDeepStrictEqual(input, expectedInput)) {
          throw new Error("Approved communication input changed before admission.");
        }
      };
      assertAdmission.onSessionResetCommitted = (transition, entry) =>
        assertCurrent.onSessionResetCommitted?.(transition, entry);
      const dispatch = () =>
        params.callGateway<T>(
          bindInProcessSubagentResume(
            {
              ...request,
              params: input,
              ...(context
                ? { sessionMutationCommitGuard: assertAdmission }
                : {
                    assertDispatchCurrent: () => {
                      request.assertDispatchCurrent?.();
                      assertAdmission();
                    },
                  }),
            },
            resume,
          ),
        );
      const sender = source[0]!;
      if (
        context &&
        !ownedTask &&
        !resume &&
        sender.entry &&
        hasRunId &&
        inputProvenance?.sourceTool === "sessions_send"
      ) {
        return withSessionSendDelivery(
          {
            delivery: {
              version: 1,
              runId,
              source: {
                agentId: sender.agentId,
                sessionKey: sender.sessionKey,
                sessionId: sender.entry.sessionId,
                ...(sender.entry.lifecycleRevision === undefined
                  ? {}
                  : { lifecycleRevision: sender.entry.lifecycleRevision }),
              },
              target: {
                agentId: endpoint.agentId,
                sessionKey: endpoint.sessionKey,
                sessionId: endpoint.entry.sessionId,
                ...(endpoint.entry.lifecycleRevision === undefined
                  ? {}
                  : { lifecycleRevision: endpoint.entry.lifecycleRevision }),
              },
              sandboxed,
              message: dispatchMessage,
              oneWay: params.oneWay,
            },
          },
          dispatch,
        );
      }
      return dispatch();
    };
    return {
      assertCurrent,
      refresh,
      callGateway,
      ownedTask,
      sourceSandboxed: sandboxed,
      dispatchMessage,
      workerMessageOwner: ownerRequest ? grant?.profileId : undefined,
      workerMessageAuthority: sendAccess?.authority,
      inputProvenance,
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
