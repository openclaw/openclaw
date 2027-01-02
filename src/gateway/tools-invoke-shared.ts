import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { GatewayClientRequestError } from "../../packages/gateway-client/src/request-error.js";
import { ErrorCodes, errorShape } from "../../packages/gateway-protocol/src/index.js";
import { runWithSessionMcpToolCallAuthority } from "../agents/agent-bundle-mcp-request-context.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope-config.js";
import { executeAgentToolGate } from "../agents/agent-tool-availability.js";
import { runBeforeToolCallHook } from "../agents/agent-tools.before-tool-call.js";
import { getChannelAgentToolMeta } from "../agents/channel-tool-metadata.js";
import { readEmbeddedMessageDeliveryFact } from "../agents/embedded-agent-message-delivery.js";
import { createGatewayToolPolicyAssertion } from "../agents/gateway-tool-policy.js";
import { captureRequesterOrigin } from "../agents/requester-origin.js";
import { resolveSessionModelRef } from "../agents/session-model-ref.js";
import { resolveIngressWorkspaceOverrideForSessionRun } from "../agents/spawned-context.js";
import { isKnownCoreToolId } from "../agents/tool-catalog.js";
import { readToolExecutionRefusal } from "../agents/tool-effect-receipt.js";
import { resolveStoredSessionPermissionPolicy } from "../agents/tool-fs-policy.js";
import { hasToolActionSelector } from "../agents/tool-operation-identity.js";
import {
  AUTOMATIONS_TOOL_NAME,
  isAutomationsToolName,
} from "../agents/tools/automations-tool-name.js";
import { ToolInputError, type AnyAgentTool } from "../agents/tools/common.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import {
  normalizeConversationReadInvocationOrigin,
  type ConversationReadInvocationOrigin,
} from "../channels/plugins/conversation-read-origin.js";
import { isMessageToolSendActionName } from "../channels/plugins/message-action-names.js";
import { getRuntimeConfig } from "../config/io.js";
import { withSessionActorStorage } from "../config/sessions/session-actor-storage-acquisition.js";
import { resolveSessionLimitSource } from "../config/sessions/session-entry-provenance.js";
import { captureSessionEntryMetadataRead } from "../config/sessions/session-entry-source-authority.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { logWarn } from "../logger.js";
import { isTestDefaultMemorySlotDisabled } from "../plugins/config-state.js";
import {
  markPluginToolRefusedBeforeEntry,
  PluginInstanceUnavailableError,
  readPluginToolRefusedBeforeEntry,
} from "../plugins/plugin-instance-error.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { defaultSlotIdForKey } from "../plugins/slots.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import {
  AGENT_HARNESS_SESSION_KEY_RESERVED_MESSAGE,
  isAgentHarnessSessionKey,
  isAgentHarnessSessionStoreEntryProtected,
} from "../sessions/agent-harness-session-key.js";
import { resolveSessionKeyConversationScope } from "../sessions/session-conversation-scope.js";
import { normalizeSessionKeyPreservingOpaquePeerIds } from "../sessions/session-key-utils.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel-constants.js";
import { readOperatorToolRunAuthority } from "./operator-invocation-authority.js";
import { isNamedOperatorRoleEnforcementEnabled } from "./operator-role-enforcement.js";
import {
  authorizeGatewaySessionCreation,
  resolveOperatorRolePolicy,
  resolveOperatorRolePolicyForProfile,
} from "./operator-role-policy.js";
import { APPROVALS_SCOPE } from "./operator-scopes.js";
import { captureOperatorRequesterOrigin } from "./server-methods/gateway-client-identity.js";
import type { GatewayClient } from "./server-methods/shared-types.js";
import { withOperatorToolGatewayAuthority } from "./server-plugin-in-process-dispatch.js";
import { createSyntheticPluginRuntimeClient } from "./server-plugin-runtime-client.js";
import {
  SessionMutationAuthorizationChangedError,
  sessionMutationForbiddenError,
} from "./session-mutation-authorization-error.js";
import { resolveRequestedSessionAgentId } from "./session-request-agent.js";
import {
  authorizePreparedSessionMutation,
  authorizeSessionAgentRun,
  isGatewayAdmin,
} from "./session-sharing-policy.js";
import {
  prepareSessionMutationFacts,
  SessionMutationFactsUnavailableError,
} from "./session-sharing-preparation.js";
import {
  prepareProjectedSessionSharing,
  prepareSessionSharingProfiles,
} from "./session-sharing-read.js";
import { resolveStoredSessionKeyForAgentStore } from "./session-store-key.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";
import { resolveGatewayScopedTools } from "./tool-resolution.js";
import { resolveToolsWithInvocationMcp } from "./tools-invoke-mcp.js";
import { isToolUploadRequest } from "./tools-invoke-upload.js";
import {
  areGatewayUploadsEnabled,
  assertGatewayUploadsEnabled,
  GATEWAY_UPLOADS_DISABLED_MESSAGE,
} from "./upload-policy.js";
import { formatPeerTextForLog } from "./ws-log.js";

const MEMORY_TOOL_NAMES = new Set(["memory_search", "memory_get"]);

export type ToolsInvokeInput = {
  tool?: unknown;
  name?: unknown;
  action?: unknown;
  args?: unknown;
  sessionKey?: unknown;
  agentId?: unknown;
  idempotencyKey?: unknown;
  dryRun?: unknown;
};

type ToolsInvokeErrorType = "invalid_request" | "not_found" | "tool_call_blocked" | "tool_error";

type ToolsInvokeOutcome =
  | {
      ok: true;
      status: 200;
      toolName: string;
      source: "core" | "plugin" | "mcp" | "channel";
      result: unknown;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 500;
      toolName: string;
      error: {
        type: ToolsInvokeErrorType;
        message: string;
        requiresApproval?: boolean;
      };
    };

function resolveSessionTarget(params: { cfg: OpenClawConfig; input: ToolsInvokeInput }) {
  const rawSessionKey = normalizeOptionalString(params.input.sessionKey) ?? "main";
  const resolved = resolveRequestedSessionAgentId(
    params.cfg,
    rawSessionKey,
    normalizeOptionalString(params.input.agentId),
  );
  if (!resolved.ok) {
    return resolved;
  }
  return {
    ok: true as const,
    agentId: resolved.agentId,
    sessionKey: resolveStoredSessionKeyForAgentStore({
      cfg: params.cfg,
      agentId: resolved.agentId,
      sessionKey: rawSessionKey,
    }),
  };
}

function resolveMemoryToolDisableReasons(cfg: OpenClawConfig): string[] {
  if (!process.env.VITEST) {
    return [];
  }
  const reasons: string[] = [];
  const plugins = cfg.plugins;
  const slotRaw = plugins?.slots?.memory;
  const slotDisabled = slotRaw === null || normalizeOptionalLowercaseString(slotRaw) === "none";
  const pluginsDisabled = plugins?.enabled === false;
  const defaultDisabled = isTestDefaultMemorySlotDisabled(cfg);

  if (pluginsDisabled) {
    reasons.push("plugins.enabled=false");
  }
  if (slotDisabled) {
    reasons.push(slotRaw === null ? "plugins.slots.memory=null" : 'plugins.slots.memory="none"');
  }
  if (!pluginsDisabled && !slotDisabled && defaultDisabled) {
    reasons.push("memory plugin disabled by test default");
  }
  return reasons;
}

function resolveToolInputErrorStatus(err: unknown): number | null {
  if (
    err instanceof SessionMutationAuthorizationChangedError ||
    err instanceof SessionMutationFactsUnavailableError
  ) {
    return 403;
  }
  if (err instanceof GatewayClientRequestError && err.code === ErrorCodes.FORBIDDEN) {
    return 403;
  }
  if (err instanceof ToolInputError) {
    const status = err.status;
    return typeof status === "number" ? status : 400;
  }
  if (typeof err !== "object" || err === null || !("name" in err)) {
    return null;
  }
  const name = err.name;
  if (name !== "ToolInputError" && name !== "ToolAuthorizationError") {
    return null;
  }
  const status = (err as { status?: unknown }).status;
  if (typeof status === "number") {
    return status;
  }
  return name === "ToolAuthorizationError" ? 403 : 400;
}

function quoteMcpNameForLog(name: string): string {
  return JSON.stringify(formatPeerTextForLog(name));
}

function resolveToolSource(tool: AnyAgentTool): "core" | "plugin" | "mcp" | "channel" {
  if (getPluginToolMeta(tool)) {
    return getPluginToolMeta(tool)?.mcp ? "mcp" : "plugin";
  }
  if (getChannelAgentToolMeta(tool)) {
    return "channel";
  }
  return "core";
}

type InvokeGatewayToolParams = {
  cfg: OpenClawConfig;
  input: ToolsInvokeInput;
  messageChannel?: string;
  accountId?: string;
  agentTo?: string;
  agentThreadId?: string;
  authenticatedUserProfile?: GatewayClient["authenticatedUserProfile"];
  operatorRoleActor?: NonNullable<GatewayClient["internal"]>["operatorRoleActor"];
  openclawIdPrincipal?: NonNullable<GatewayClient["internal"]>["openclawIdPrincipal"];
  operatorScopes?: readonly string[];
  approvalReviewerDeviceId?: string;
  senderIsOwner?: boolean;
  clientCaps?: string[];
  conversationReadOrigin?: ConversationReadInvocationOrigin;
  toolCallIdPrefix: string;
  approvalMode?: "request" | "report";
  signal?: AbortSignal;
  assertInvocationCurrent?: () => void;
};

async function invokeGatewayToolWithSignal(
  params: InvokeGatewayToolParams & {
    signal: AbortSignal;
    preparedSession?: { entry: SessionEntry | undefined };
    releaseSessionFacts: Array<() => void>;
    disposals: Array<() => Promise<void>>;
  },
): Promise<ToolsInvokeOutcome> {
  let hasClientUploads = false;
  const assertCapturedInputCommitAllowed = () => {
    params.signal.throwIfAborted();
    if (hasClientUploads) {
      assertGatewayUploadsEnabled(getRuntimeConfig());
    }
  };
  const sessionChecks: Array<() => void> = [];
  const assertCallerCurrent = () => {
    params.signal.throwIfAborted();
    params.assertInvocationCurrent?.();
  };
  const assertInvocationCurrent = () => {
    assertCallerCurrent();
    for (const check of sessionChecks) {
      check();
    }
  };
  const conversationReadOrigin = normalizeConversationReadInvocationOrigin(
    params.conversationReadOrigin,
  );
  const requestedToolName = normalizeOptionalString(params.input.name ?? params.input.tool) ?? "";
  const toolName = isAutomationsToolName(requestedToolName)
    ? AUTOMATIONS_TOOL_NAME
    : requestedToolName;
  const failure = (
    status: Extract<ToolsInvokeOutcome, { ok: false }>["status"],
    type: ToolsInvokeErrorType,
    message: string,
    details?: { requiresApproval: boolean },
  ): ToolsInvokeOutcome => ({ ok: false, status, toolName, error: { type, message, ...details } });
  if (!toolName) {
    return failure(400, "invalid_request", "tools.invoke requires name");
  }

  if (process.env.VITEST && MEMORY_TOOL_NAMES.has(toolName)) {
    const reasons = resolveMemoryToolDisableReasons(params.cfg);
    if (reasons.length > 0) {
      const suffix = ` (${reasons.join(", ")})`;
      return failure(
        400,
        "invalid_request",
        `memory tools are disabled in tests${suffix}. ` +
          `Enable by setting plugins.slots.memory="${defaultSlotIdForKey("memory")}" (and check that plugins.enabled is not false).`,
      );
    }
  }

  const knownCoreTool = isKnownCoreToolId(toolName);

  const argsRaw = params.input.args;
  const args =
    argsRaw && typeof argsRaw === "object" && !Array.isArray(argsRaw)
      ? (argsRaw as Record<string, unknown>)
      : {};
  const sourceClient = getPluginRuntimeGatewayRequestScope()?.client;
  const internalRpc =
    params.toolCallIdPrefix === "rpc" &&
    (sourceClient?.internal?.syntheticClient === true ||
      sourceClient?.internal?.agentRuntimeIdentity !== undefined);
  const assertInputCommitAllowed = () => {
    params.signal.throwIfAborted();
    if (!internalRpc) {
      assertGatewayUploadsEnabled(getRuntimeConfig());
    }
  };
  hasClientUploads = !internalRpc && isToolUploadRequest(toolName, args);
  if (hasClientUploads && !areGatewayUploadsEnabled(params.cfg)) {
    return failure(403, "tool_call_blocked", GATEWAY_UPLOADS_DISABLED_MESSAGE);
  }
  const sessionTarget = resolveSessionTarget({ cfg: params.cfg, input: params.input });
  if (!sessionTarget.ok) {
    return failure(400, "invalid_request", sessionTarget.error.message);
  }
  const { agentId: selectedAgentId, sessionKey } = sessionTarget;
  const profile = params.authenticatedUserProfile;
  const authenticatedUserProfile =
    isNamedOperatorRoleEnforcementEnabled(params.cfg) ||
    (profile && resolveOperatorRolePolicyForProfile(profile.profileId, params.cfg))
      ? profile
      : undefined;
  const client = createSyntheticPluginRuntimeClient({
    ...(authenticatedUserProfile ? { authenticatedUserProfile } : {}),
    operatorRoleActor: params.operatorRoleActor,
    openclawIdPrincipal: params.openclawIdPrincipal ?? sourceClient?.internal?.openclawIdPrincipal,
    scopes: [...(params.operatorScopes ?? [])],
  });
  const sessionEntry = params.preparedSession
    ? params.preparedSession.entry
    : (
        await loadGatewaySessionEntryReadOnlyInWorker({
          cfg: params.cfg,
          key: sessionKey,
          agentId: selectedAgentId,
          signal: params.signal,
          assertActive: assertInvocationCurrent,
        })
      ).entry;
  const profiles =
    isGatewayAdmin(client) &&
    !isNamedOperatorRoleEnforcementEnabled(params.cfg) &&
    resolveOperatorRolePolicy(client, params.cfg) === undefined
      ? undefined
      : await prepareSessionSharingProfiles(client);
  const prepareAuthorization = async (
    key: string,
    agentId: string,
    authorizeMissing: (
      cfg: OpenClawConfig,
      prepared?: Parameters<typeof authorizeSessionAgentRun>[1],
    ) => ReturnType<typeof authorizeGatewaySessionCreation> | null,
  ) => {
    if (!profiles) {
      sessionChecks.push(() => {
        if (
          isNamedOperatorRoleEnforcementEnabled(getRuntimeConfig()) ||
          resolveOperatorRolePolicy(client, getRuntimeConfig()) !== undefined
        ) {
          throw sessionMutationForbiddenError("Session role policy changed; retry the request");
        }
      });
      return () => null;
    }
    const facts = await prepareSessionMutationFacts({
      cfg: params.cfg,
      sessionKey: key,
      agentId,
      allowMissing: true,
    });
    params.releaseSessionFacts.push(facts.release);
    const authorize = (cfg = params.cfg) => {
      const current = facts.readCurrent(cfg);
      const sharing = prepareProjectedSessionSharing({
        cfg,
        client,
        profiles,
        isMember: (_target, identityId) => current.membership.has(identityId),
      });
      const prepared = {
        policy: sharing.policy,
        aliases: profiles.readCurrent().profile?.aliases ?? new Set<string>(),
      };
      return (
        authorizePreparedSessionMutation(
          { cfg, client, sessionKey: key, agentId },
          current,
          prepared,
        ) ?? (!current.target ? authorizeMissing(cfg, prepared) : null)
      );
    };
    sessionChecks.push(() => {
      const error = authorize(getRuntimeConfig());
      if (error) {
        throw new SessionMutationAuthorizationChangedError(error);
      }
    });
    return authorize;
  };
  const authorizePrimary = await prepareAuthorization(
    sessionKey,
    selectedAgentId,
    (cfg, prepared) =>
      authorizeSessionAgentRun(
        {
          cfg,
          client,
          target: { agentId: selectedAgentId, canonicalKey: sessionKey },
        },
        prepared,
      ),
  );
  const primarySessionAuthorizationError = authorizePrimary();
  if (primarySessionAuthorizationError) {
    return failure(403, "tool_call_blocked", primarySessionAuthorizationError.message);
  }
  if (authenticatedUserProfile && (toolName === "sessions_spawn" || toolName === "sessions_send")) {
    const rawNestedSessionKey = normalizeOptionalString(args.sessionKey);
    const nestedSessionKey = rawNestedSessionKey
      ? normalizeSessionKeyPreservingOpaquePeerIds(rawNestedSessionKey)
      : undefined;
    const nestedAgentId = normalizeOptionalString(args.agentId);
    const targetAgent = nestedSessionKey
      ? resolveRequestedSessionAgentId(params.cfg, nestedSessionKey, nestedAgentId)
      : undefined;
    if (targetAgent && !targetAgent.ok) {
      return failure(400, "invalid_request", targetAgent.error.message);
    }
    const targetAgentId = targetAgent?.agentId ?? nestedAgentId ?? selectedAgentId;
    const authorizeCreation = (
      cfg = params.cfg,
      prepared?: Parameters<typeof authorizeGatewaySessionCreation>[1],
    ) =>
      authorizeGatewaySessionCreation(
        { cfg, client, agentId: targetAgentId },
        prepared ??
          (profiles &&
            prepareProjectedSessionSharing({ cfg, client, profiles, isMember: () => false })),
      );
    const authorizeNested =
      toolName === "sessions_send" && nestedSessionKey
        ? await prepareAuthorization(nestedSessionKey, targetAgentId, authorizeCreation)
        : authorizeCreation;
    if (authorizeNested === authorizeCreation) {
      sessionChecks.push(() => {
        const error = authorizeCreation(getRuntimeConfig());
        if (error) {
          throw new SessionMutationAuthorizationChangedError(error);
        }
      });
    }
    const authorizationError = authorizeNested();
    const nestedSource =
      nestedSessionKey &&
      captureSessionEntryMetadataRead(
        { sessionKey: nestedSessionKey, agentId: targetAgentId },
        () => {
          params.signal.throwIfAborted();
          params.assertInvocationCurrent?.();
        },
      );
    if (nestedSource) {
      const initial = nestedSource.readCurrent();
      sessionChecks.push(() => {
        const current = nestedSource.readCurrent();
        const error = authorizeNested(getRuntimeConfig());
        if (
          error ||
          current?.sessionId !== initial?.sessionId ||
          current?.lifecycleRevision !== initial?.lifecycleRevision
        ) {
          throw new SessionMutationAuthorizationChangedError(
            error ?? errorShape(ErrorCodes.FORBIDDEN, "Target session changed; retry the request"),
          );
        }
      });
    }
    if (authorizationError) {
      return failure(403, "tool_call_blocked", authorizationError.message);
    }
  }
  if (
    isAgentHarnessSessionKey(sessionKey) &&
    (!sessionEntry || isAgentHarnessSessionStoreEntryProtected(sessionKey, sessionEntry))
  ) {
    return failure(400, "invalid_request", AGENT_HARNESS_SESSION_KEY_RESERVED_MESSAGE);
  }
  const sessionWorkspace =
    resolveIngressWorkspaceOverrideForSessionRun({
      spawnedBy: sessionEntry?.spawnedBy,
      workspaceDir: sessionEntry?.spawnedWorkspaceDir,
      cwd: sessionEntry?.spawnedCwd,
    }) ?? resolveAgentWorkspaceDir(params.cfg, selectedAgentId);
  const sessionPermissionPolicy = resolveStoredSessionPermissionPolicy(
    sessionEntry,
    sessionWorkspace,
  );
  const sessionModel = resolveSessionModelRef(params.cfg, sessionEntry, selectedAgentId);
  const authProfileId = sessionEntry?.authProfileOverride;
  const nativeSearch =
    toolName === "web_search" &&
    sessionEntry &&
    sessionModel &&
    (sessionModel.provider === "anthropic" || sessionModel.provider === "claude-cli")
      ? await (
          await import("../agents/cli-runner/native-web-search.js")
        ).resolveCliWebSearch(params.cfg, selectedAgentId, sessionEntry, sessionModel)
      : undefined;
  const parentSessionKey = resolveSessionLimitSource(sessionEntry).sessionKey;
  const originSource = { sessionKey, agentAccountId: params.accountId };
  const requesterOrigin =
    captureOperatorRequesterOrigin(params.senderIsOwner ? undefined : profile, originSource) ??
    (resolveSessionKeyConversationScope(parentSessionKey)
      ? captureRequesterOrigin({ ...originSource, messageProvider: INTERNAL_MESSAGE_CHANNEL })
      : undefined);
  const { resolved, mcpUnavailable } = await resolveToolsWithInvocationMcp({
    toolName,
    knownCoreTool,
    resolveTools: (disablePluginTools, overrides) =>
      resolveGatewayScopedTools({
        cfg: params.cfg,
        sessionKey,
        sessionId: sessionEntry?.sessionId,
        sessionPermissionPolicy,
        preparedSessionWorkspaceDir: sessionWorkspace,
        agentId: selectedAgentId,
        modelProvider: sessionModel?.provider,
        modelId: sessionModel?.model,
        webSearchModelSelection: sessionModel && { ...sessionModel, authProfileId },
        webSearchDisabled: sessionEntry?.toolOverrides?.webSearch === false ? true : undefined,
        spawnedBy: nativeSearch ? parentSessionKey : undefined,
        nativeWebSearch: nativeSearch
          ? () => ({ ...nativeSearch, operatorAuthority: readOperatorToolRunAuthority() })
          : undefined,
        messageProvider: params.messageChannel,
        requesterOrigin,
        accountId: params.accountId,
        agentTo: params.agentTo,
        agentThreadId: params.agentThreadId,
        approvalReviewerDeviceId: params.approvalReviewerDeviceId,
        senderIsOwner: params.senderIsOwner,
        clientCaps: params.clientCaps,
        conversationReadOrigin,
        allowGatewaySubagentBinding: true,
        allowMediaInvokeCommands: true,
        surface: "http",
        assertInvocationCurrent,
        assertInputCommitAllowed,
        disablePluginTools,
        ...overrides,
      }),
    mcp: {
      cfg: params.cfg,
      workspaceDir: sessionWorkspace,
      agentId: selectedAgentId,
      session: { key: sessionKey, entry: sessionEntry },
      owner: { disposals: params.disposals, sessionChecks },
      signal: params.signal,
    },
  }).catch((error: unknown) => {
    // No tool call has started while tools resolve, so a plugin swap here is safe to retry.
    throw error instanceof PluginInstanceUnavailableError
      ? markPluginToolRefusedBeforeEntry(error, toolName)
      : error;
  });
  const { agentId, tools, workspaceDir } = resolved;
  const requestedAgentId = normalizeOptionalString(params.input.agentId);
  if (requestedAgentId && agentId && selectedAgentId !== agentId) {
    return failure(
      400,
      "invalid_request",
      `agent id "${requestedAgentId}" does not match session agent "${agentId}"`,
    );
  }
  const tool = tools.find((candidate) => candidate.name === toolName);
  if (!tool) {
    if (mcpUnavailable) {
      return failure(500, "tool_error", mcpUnavailable);
    }
    return failure(404, "not_found", `Tool not available: ${toolName}`);
  }

  try {
    const idempotencyKey = normalizeOptionalString(params.input.idempotencyKey);
    const toolCallId = idempotencyKey
      ? `${params.toolCallIdPrefix}-${conversationReadOrigin}-${idempotencyKey}`
      : `${params.toolCallIdPrefix}-${conversationReadOrigin}-${Date.now()}`;
    const action = normalizeOptionalString(params.input.action);
    let toolArgs = args;
    if (
      args.action === undefined &&
      params.input.action !== undefined &&
      hasToolActionSelector(tool.parameters, { requiredInBranch: !action })
    ) {
      if (!action) {
        return failure(400, "invalid_request", "action must be a non-empty string");
      }
      toolArgs = { ...args, action };
    }
    assertInvocationCurrent();
    if (readToolExecutionRefusal(tool.execute)?.pureGate === true) {
      const result = await executeAgentToolGate(tool, toolCallId, toolArgs, params.signal);
      return failure(
        403,
        "tool_call_blocked",
        readToolExecutionRefusal(result)?.reason ?? formatErrorMessage(result),
      );
    }
    return await withOperatorToolGatewayAuthority(
      {
        authenticatedUserProfile,
        operatorRoleActor: params.operatorRoleActor,
        scopes: client.connect.scopes ?? [],
        assertCurrent: assertInvocationCurrent,
        assertInputCommitAllowed: assertCapturedInputCommitAllowed,
      },
      async () => {
        const scope = getPluginRuntimeGatewayRequestScope();
        const context = scope?.context;
        return await withGatewayToolCallerIdentity(
          {
            agentId: agentId ?? selectedAgentId,
            sessionKey,
            gatewayContextResolver: scope?.resolveGatewayContext ?? (context && (() => context)),
          },
          async () => {
            const hookResult = await runBeforeToolCallHook({
              toolName,
              params: toolArgs,
              toolCallId,
              ctx: {
                agentId,
                config: params.cfg,
                sessionKey,
                approvalReviewerDeviceId: params.approvalReviewerDeviceId,
                requestOperatorHookApproval:
                  params.toolCallIdPrefix === "rpc" &&
                  !internalRpc &&
                  sourceClient?.connect.role === "operator"
                    ? async (request, timeoutMs) => {
                        const { dispatchTrustedPluginGatewayMethod } =
                          await import("./server-plugins.js");
                        assertInvocationCurrent();
                        return dispatchTrustedPluginGatewayMethod(
                          "plugin.approval.request",
                          request,
                          {
                            scopes: [APPROVALS_SCOPE],
                            timeoutMs,
                            signal: params.signal,
                          },
                        );
                      }
                    : undefined,
                workspaceDir,
              },
              signal: params.signal,
              approvalMode: params.approvalMode,
            });
            if (hookResult.blocked) {
              return failure(403, "tool_call_blocked", hookResult.reason, {
                requiresApproval: hookResult.deniedReason === "plugin-approval",
              });
            }
            hasClientUploads ||= !internalRpc && isToolUploadRequest(toolName, hookResult.params);
            assertInvocationCurrent();
            assertCapturedInputCommitAllowed();
            createGatewayToolPolicyAssertion(tool, params.cfg)(hookResult.params);
            const result = await runWithSessionMcpToolCallAuthority(
              getPluginToolMeta(tool)?.mcp ? assertInvocationCurrent : undefined,
              () => tool.execute?.(toolCallId, hookResult.params, params.signal),
            );
            const refusal = readToolExecutionRefusal(result);
            if (refusal) {
              return failure(403, "tool_call_blocked", refusal.reason);
            }
            const executedAction = asOptionalRecord(hookResult.params)?.action;
            const delivery =
              toolName === "message" &&
              resolveToolSource(tool) === "core" &&
              (isMessageToolSendActionName(executedAction) ||
                executedAction === "poll" ||
                executedAction === "dice" ||
                executedAction === "broadcast")
                ? readEmbeddedMessageDeliveryFact(
                    asOptionalRecord(asOptionalRecord(result)?.details)?.messageDelivery,
                  )
                : undefined;
            if (delivery?.status === "settled" || delivery?.partialDelivery === true) {
              assertCallerCurrent();
            } else {
              assertInvocationCurrent();
            }
            return {
              ok: true,
              status: 200,
              toolName,
              source: resolveToolSource(tool),
              result,
            };
          },
        );
      },
    );
  } catch (err) {
    // Only the requested tool's own pre-entry refusal is safe to retry; a nested tool's is not.
    if (readPluginToolRefusedBeforeEntry(err) === toolName) {
      throw err;
    }
    const inputStatus = resolveToolInputErrorStatus(err);
    if (inputStatus !== null) {
      return failure(
        inputStatus === 403 ? 403 : 400,
        "tool_error",
        formatErrorMessage(err) || "invalid tool arguments",
      );
    }
    if (!params.signal?.aborted) {
      const mcp = getPluginToolMeta(tool)?.mcp;
      const source = mcp
        ? ` (MCP server ${quoteMcpNameForLog(mcp.serverName)}, tool ${quoteMcpNameForLog(mcp.toolName)})`
        : "";
      logWarn(`tools-invoke: tool execution failed${source}: ${String(err)}`);
    }
    return failure(500, "tool_error", "tool execution failed");
  }
}

export async function invokeGatewayTool(
  params: InvokeGatewayToolParams,
): Promise<ToolsInvokeOutcome> {
  const requestAbort = new AbortController();
  const releaseSessionFacts: Array<() => void> = [];
  const disposals: Array<() => Promise<void>> = [];
  const signal = params.signal
    ? AbortSignal.any([params.signal, requestAbort.signal])
    : requestAbort.signal;
  try {
    const target = resolveSessionTarget({ cfg: params.cfg, input: params.input });
    if (target.ok && isIncognitoSessionKey(target.sessionKey)) {
      const assertSourceCurrent = () => {
        signal.throwIfAborted();
        params.assertInvocationCurrent?.();
      };
      return (
        (await withSessionActorStorage(
          target,
          {
            lifetime: { assertCurrent: assertSourceCurrent, assertReadable: assertSourceCurrent },
            authority: { assertCurrent: assertSourceCurrent, authorize: assertSourceCurrent },
          },
          ({ actor, authority }) => {
            const entry = actor.snapshot(authority)?.entry;
            const assertCurrent = () => {
              const current = actor.snapshot(authority)?.entry;
              if (
                current?.sessionId !== entry?.sessionId ||
                current?.lifecycleRevision !== entry?.lifecycleRevision ||
                current?.permissionMode !== entry?.permissionMode ||
                current?.spawnedCwd !== entry?.spawnedCwd ||
                current?.spawnedWorkspaceDir !== entry?.spawnedWorkspaceDir ||
                current?.spawnedBy !== entry?.spawnedBy
              ) {
                throw sessionMutationForbiddenError(
                  "Session tool policy changed; retry the request",
                );
              }
            };
            return invokeGatewayToolWithSignal({
              ...params,
              signal,
              releaseSessionFacts,
              disposals,
              preparedSession: { entry },
              assertInvocationCurrent: assertCurrent,
            });
          },
        )) ?? {
          ok: false,
          status: 404,
          toolName: normalizeOptionalString(params.input.name ?? params.input.tool) ?? "",
          error: { type: "not_found", message: `Session not found: ${target.sessionKey}` },
        }
      );
    }
    return await invokeGatewayToolWithSignal({ ...params, signal, releaseSessionFacts, disposals });
  } catch (error) {
    const revoked = resolveToolInputErrorStatus(error) === 403;
    if (!revoked && !(error instanceof SessionMutationFactsUnavailableError)) {
      throw error;
    }
    return {
      ok: false,
      status: 403,
      toolName: normalizeOptionalString(params.input.name ?? params.input.tool) ?? "",
      error: { type: "tool_call_blocked", message: formatErrorMessage(error) },
    };
  } finally {
    for (const release of releaseSessionFacts) {
      release();
    }
    await Promise.all(disposals.map(async (dispose) => await dispose()));
    requestAbort.abort();
  }
}
