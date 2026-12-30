import type { ProviderModelRef as ModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { AgentRuntimeRestrictionErrorDetails } from "../../../packages/gateway-protocol/src/agent-runtime-restriction-error-details.js";
import {
  hasRememberedNativeRuntimeConsent,
  withOwnerNativeConsentModes,
} from "../../config/native-runtime-consent.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  captureSessionActorStorageOwner,
  readCapturedSessionActorEntry,
} from "../../config/sessions/session-actor-storage-binding.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ExecTarget } from "../../infra/exec-approvals.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  resolveGatewayOwnerOnlyToolDenylist,
  resolveOperatorScopedToolDenylist,
} from "../../security/dangerous-tools.js";
import {
  type ToolGrant,
  isExactToolGrant,
  readToolGrant,
  toolGrantNames,
} from "../../shared/tool-grant.js";
import { formatAgentRuntimeName } from "../../status/agent-runtime-label.js";
import { readRunExecutionGrant } from "../admitted-run-context.js";
import { resolveSessionAgentId } from "../agent-scope.js";
import { isHostScopedAgentToolActive } from "../agent-tools.ring-zero-context.js";
import { resolveConversationCapabilityProfile } from "../conversation-capability-profile.js";
import type { EmbeddedRunAttemptParams } from "../embedded-agent-runner/run/types.js";
import { resolveExecConfigState } from "../exec-defaults.js";
import { NO_REQUESTER_SENDER } from "../requester-origin.js";
import { resolveRequesterConversationToolPolicy } from "../requester-tool-policy.js";
import {
  resolveSandboxRuntimeStatus,
  withSandboxRuntimeStatusInWorker,
} from "../sandbox/runtime-status.js";
import { resolveScheduledToolCallerContext } from "../scheduled-tool-policy.js";
import {
  resolveSpawnWorkspacePolicy,
  type SpawnWorkspacePolicy,
} from "../spawn-requester-policy.js";
import {
  withPreparedSessionCapabilityRead,
  type PreparedSessionCapabilityEntry,
  type SessionCapabilitySnapshot,
} from "../subagents/spawn/subagent-session-store.js";
import { resolveEffectiveToolFsWorkspaceOnly } from "../tool-fs-policy.js";
import { isToolAllowedByPolicies } from "../tool-policy-match.js";
import {
  classifyToolPolicyScope,
  isSessionEventSteerEligible,
  resolveRequestedToolPolicy,
} from "../tool-policy-scope.js";
import {
  expandToolGroups,
  mergeAlsoAllowPolicy,
  normalizeToolPolicyName,
  toolPolicyRestrictsTools,
} from "../tool-policy.js";
import {
  resolveWebSearchToolPolicy,
  type WebSearchToolPolicyParams,
} from "../web-search-tool-policy.js";
import { AgentHarnessPreflightError, recordAgentHarnessPreflightOwner } from "./errors.js";
import {
  collectHarnessSafeDeniedToolNames,
  policyDeniesAllTools,
  resolveHarnessSafeDenies,
  toolPolicyRestrictsHarnessNativeTools,
  type PluginHarnessToolPolicy,
} from "./native-tool-deny-policy.js";
import type { AgentHarness } from "./types.js";

const log = createSubsystemLogger("agents/harness");

export type AgentHarnessExecutionMetadata = Pick<
  AgentHarness,
  | "id"
  | "label"
  | "executionEnvironment"
  | "conversationToolPolicySupport"
  | "conversationToolPolicySafeDenyTools"
  | "conversationToolPolicyNativeTools"
> & {
  remoteExecutionSupported?: boolean;
  toolExecutionMediated?: boolean;
};

type ExecutionEnvironmentFacts = {
  sandboxed: boolean;
  sandboxRequired: boolean;
  workspaceOnly: boolean;
  permissionMode?: EmbeddedRunAttemptParams["permissionMode"];
  execHost: ExecTarget;
  nativeRuntimeConsent?: string;
  toolPolicyRestricted?: boolean;
  workspaceRequired?: boolean;
};

type ExecutionRestriction = {
  reason: AgentRuntimeRestrictionErrorDetails["reason"];
  message: string;
};

function resolveAgentHarnessExecutionRestriction(
  harness: AgentHarnessExecutionMetadata,
  facts: ExecutionEnvironmentFacts,
): ExecutionRestriction | undefined {
  if (harness.executionEnvironment !== "host-only") {
    return undefined;
  }
  const label = harness.label;
  if (facts.execHost === "sandbox" && !facts.sandboxRequired) {
    const runtime = formatAgentRuntimeName(harness.id, label);
    log.warn(
      `Cannot run ${runtime} with the sandbox execution target. Check tools.exec.host and any session or run override.`,
    );
    return {
      reason: "sandbox-required",
      message: `${runtime} runs outside the sandbox. Choose a compatible runtime or ask an administrator to review the execution host setting.`,
    };
  }
  const consented = facts.nativeRuntimeConsent === harness.id;
  const restrictions: Array<
    [applies: boolean | undefined, reason: ExecutionRestriction["reason"], message: string]
  > = [
    [
      facts.sandboxRequired,
      "sandbox-required",
      " runs on the Gateway host, but this chat requires a sandbox. Choose another runtime; this requirement cannot be removed.",
    ],
    [
      facts.execHost === "node" && !harness.remoteExecutionSupported,
      "remote-execution",
      " runs on the Gateway host and cannot use this chat's remote execution environment. Choose another runtime or a local chat.",
    ],
    [
      facts.workspaceRequired,
      "workspace-only",
      " cannot enforce this run's required workspace boundary. Choose another runtime.",
    ],
    [
      !consented && facts.workspaceOnly && !harness.toolExecutionMediated,
      "workspace-only",
      " cannot enforce this chat's workspace-only file access. Choose another runtime or ask an administrator to review the file-access policy.",
    ],
    [
      !consented && facts.sandboxed && !harness.toolExecutionMediated,
      "sandbox",
      " runs on the Gateway host, outside the sandbox. Use its own permissions for this chat, or choose another runtime.",
    ],
    [
      !consented &&
        Boolean(facts.permissionMode && facts.permissionMode !== "full") &&
        !harness.toolExecutionMediated,
      "permission-mode",
      " uses its own permissions and requires Full access. Change this chat's permissions explicitly, or choose another runtime.",
    ],
    [
      !consented && facts.toolPolicyRestricted,
      "tool-policy",
      " uses its own tools and cannot enforce this chat's OpenClaw tool restrictions.",
    ],
  ];
  const restriction = restrictions.find(([applies]) => applies);
  return restriction ? { reason: restriction[1], message: label + restriction[2] } : undefined;
}

export function resolveAgentHarnessSessionExecutionRestriction(params: {
  harness: AgentHarnessExecutionMetadata;
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  entry: Pick<
    SessionEntry,
    | "sandbox"
    | "sandboxMode"
    | "createdActor"
    | "permissionMode"
    | "execHost"
    | "nativeRuntimeConsent"
  > & { sessionId?: string };
  preparedSessionCapabilityEntry?: PreparedSessionCapabilityEntry;
  provider?: string;
  modelId?: string;
  callerCanConsent?: boolean;
}): ExecutionRestriction | undefined {
  const { cfg, agentId, sessionKey, entry, harness } = params;
  if (harness.executionEnvironment !== "host-only") {
    return undefined;
  }
  const sandbox = resolveSandboxRuntimeStatus({
    cfg,
    agentId,
    sessionKey,
    preparedSessionEntry: entry,
  });
  const exec = resolveExecConfigState({ cfg, agentId, sessionKey, sessionEntry: entry });
  const modes = withOwnerNativeConsentModes(entry, params.callerCanConsent, sandbox.sandboxed);
  const nativeRuntimeConsent =
    modes.permissionMode === "full" && modes.sandboxMode === "off"
      ? (entry.nativeRuntimeConsent ??
        (hasRememberedNativeRuntimeConsent(cfg, agentId, harness.id) ? harness.id : undefined))
      : undefined;
  return resolveAgentHarnessExecutionRestriction(harness, {
    sandboxed: sandbox.sandboxed,
    sandboxRequired: sandbox.sandboxRequired,
    execHost: exec.host,
    workspaceOnly: resolveEffectiveToolFsWorkspaceOnly({ cfg, agentId }),
    permissionMode: entry.permissionMode,
    nativeRuntimeConsent,
    toolPolicyRestricted:
      nativeRuntimeConsent !== harness.id &&
      harness.conversationToolPolicySupport !== "exact" &&
      resolveAgentHarnessNativeToolPolicyRestricted(
        {
          config: cfg,
          agentId,
          sessionKey,
          sessionId: entry.sessionId,
          preparedSessionEntry: entry,
          preparedSessionCapabilityEntry: params.preparedSessionCapabilityEntry,
          provider: params.provider,
          modelId: params.modelId,
        },
        harness,
      ),
  });
}

type ExecutionEnvironmentParams = Pick<
  EmbeddedRunAttemptParams,
  | "config"
  | "agentId"
  | "sessionKey"
  | "sessionId"
  | "sandboxSessionKey"
  | "sandboxAgentId"
  | "sandbox"
  | "permissionMode"
  | "requireWorkspaceOnly"
  | "execOverrides"
  | "exactToolGrant"
  | "disableTools"
  | "swarmCollector"
  | "senderIsOwner"
  | "scheduledToolPolicy"
> &
  Parameters<typeof readRunExecutionGrant>[0] & { toolsAllow?: ToolGrant };

/**
 * `consented`: the turn may use the runtime's own permissions (remembered or per-chat
 * consent). `canOfferConsent`: a live owner turn that would be consented if the owner
 * remembered consent for this runtime; preflight may ask once. It grants nothing.
 */
export type AgentHarnessNativePermissions = Readonly<{
  consented: boolean;
  canOfferConsent: boolean;
}>;

const NO_NATIVE_PERMISSIONS: AgentHarnessNativePermissions = Object.freeze({
  consented: false,
  canOfferConsent: false,
});

export async function assertAgentHarnessExecutionEnvironment(
  harness: AgentHarnessExecutionMetadata,
  params: ExecutionEnvironmentParams,
): Promise<AgentHarnessNativePermissions> {
  if (harness.executionEnvironment !== "host-only") {
    return NO_NATIVE_PERMISSIONS;
  }
  const agentId = resolveSessionAgentId({
    config: params.config,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
  });
  const source = params.sessionKey
    ? captureSessionActorStorageOwner(
        {
          agentId,
          sessionKey: params.sessionKey,
          storePath: params.config?.session?.store
            ? resolveSessionStorePathCore(params.config.session.store, { agentId })
            : undefined,
        },
        { assertCurrent() {}, authorize() {} },
      )
    : undefined;
  const entry = source
    ? readCapturedSessionActorEntry(source, params.sessionKey!)
    : params.sessionKey
      ? await readSessionEntryReadOnlyInWorker({
          agentId,
          sessionKey: params.sessionKey,
          storePath: resolveSessionStorePathCore(params.config?.session?.store, { agentId }),
        })
      : undefined;
  const runtimeParams = {
    cfg: params.config,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    classificationSessionKey: params.sandboxSessionKey,
    classificationAgentId: params.sandboxAgentId,
  };
  if (
    (!params.sandboxSessionKey || params.sandboxSessionKey === params.sessionKey) &&
    (!params.sandboxAgentId || params.sandboxAgentId === agentId)
  ) {
    return assertPreparedAgentHarnessExecutionEnvironment(
      harness,
      params,
      agentId,
      entry,
      source !== undefined,
      resolveSandboxRuntimeStatus({ ...runtimeParams, preparedSessionEntry: entry ?? null }),
    );
  }
  return withSandboxRuntimeStatusInWorker(
    runtimeParams,
    { env: process.env, cwd: process.cwd(), assertCurrent() {} },
    async (runtime) =>
      assertPreparedAgentHarnessExecutionEnvironment(
        harness,
        params,
        agentId,
        entry,
        source !== undefined,
        runtime,
      ),
  );
}

function assertPreparedAgentHarnessExecutionEnvironment(
  harness: AgentHarnessExecutionMetadata,
  params: ExecutionEnvironmentParams,
  agentId: string,
  entry:
    | Pick<
        SessionEntry,
        | "sessionId"
        | "agentRuntimeOverride"
        | "permissionMode"
        | "sandbox"
        | "sandboxMode"
        | "createdActor"
        | "execHost"
        | "execNode"
        | "execCwd"
        | "nativeRuntimeConsent"
      >
    | undefined,
  nativeSource: boolean,
  runtime: ReturnType<typeof resolveSandboxRuntimeStatus>,
): AgentHarnessNativePermissions {
  const grant = readToolGrant(params);
  const remembered = hasRememberedNativeRuntimeConsent(params.config, agentId, harness.id);
  const ownerTurn = params.senderIsOwner ?? params.scheduledToolPolicy !== undefined;
  const modes = entry && withOwnerNativeConsentModes(entry, ownerTurn, runtime.sandboxed);
  const consentable =
    entry?.sessionId === params.sessionId &&
    modes?.permissionMode === "full" &&
    (params.permissionMode ?? modes.permissionMode) === "full" &&
    !params.sandbox?.enabled &&
    modes.sandboxMode === "off" &&
    !params.disableTools &&
    (grant === undefined ||
      (!isExactToolGrant(grant) &&
        grant.length > 0 &&
        !toolPolicyRestrictsTools({ allow: grant }))) &&
    !params.scheduledToolPolicy?.execTarget?.ask &&
    !params.swarmCollector;
  const nativeRuntimeConsent =
    entry && consentable && (entry.agentRuntimeOverride === harness.id || remembered)
      ? remembered
        ? harness.id
        : entry.nativeRuntimeConsent
      : undefined;
  const exec = resolveExecConfigState({
    cfg: params.config,
    agentId: runtime.classificationAgentId,
    sessionKey: params.sessionKey,
    execOverrides: params.execOverrides,
    sessionEntry: nativeSource ? entry : undefined,
  });
  const restriction = resolveAgentHarnessExecutionRestriction(harness, {
    sandboxed: params.sandbox?.enabled === true || runtime.sandboxed,
    nativeRuntimeConsent,
    workspaceRequired: params.requireWorkspaceOnly === true,
    sandboxRequired: runtime.sandboxRequired,
    execHost: exec.host,
    workspaceOnly:
      params.requireWorkspaceOnly === true ||
      resolveEffectiveToolFsWorkspaceOnly({
        cfg: params.config,
        agentId: runtime.classificationAgentId,
      }),
    permissionMode:
      nativeSource && params.permissionMode === "full" && entry?.sessionId === params.sessionId
        ? (entry.permissionMode ?? params.permissionMode)
        : params.permissionMode,
  });
  if (restriction) {
    const message =
      restriction.reason === "permission-mode" &&
      readRunExecutionGrant(params)?.scheduledOwnerReadOnly
        ? `${harness.label} requires Full access, but the scheduling conversation is Read only. If no fallback can run, choose a model that supports Read only for this job: openclaw automations edit <jobId> --model <provider/model>`
        : restriction.message;
    const error = new AgentHarnessPreflightError(message, {
      scope: "harness",
      userMessage: message,
    });
    recordAgentHarnessPreflightOwner(error, harness.id);
    throw error;
  }
  const consented = nativeRuntimeConsent === harness.id;
  return {
    consented,
    canOfferConsent:
      !consented &&
      consentable &&
      params.senderIsOwner === true &&
      params.scheduledToolPolicy === undefined,
  };
}

const PLUGIN_HARNESS_SENDER_DENY_ALL_PROMPT =
  "Tool and file actions are disabled for this sender by chat policy. If asked to edit files or use tools, say this sender is not allowed by policy; do not imply retrying will help.";
const PLUGIN_HARNESS_GROUP_DENY_ALL_PROMPT =
  "Tool and file actions are disabled for this chat by policy. If asked to edit files or use tools, say this chat is not allowed by policy.";
const PLUGIN_HARNESS_RUNTIME_DENY_ALL_PROMPT =
  "Tool and file actions are disabled by runtime policy. If asked to edit files or use tools, say tools are disabled by policy.";

type PluginHarnessToolPolicyContext = Pick<
  EmbeddedRunAttemptParams,
  | "agentHarnessId"
  | "config"
  | "sessionKey"
  | "sandboxSessionKey"
  | "sandboxAgentId"
  | "sandbox"
  | "agentId"
  | "messageProvider"
  | "messageChannel"
  | "conversationToolPolicy"
  | "requesterOrigin"
  | "toolPolicyCeilingOrigin"
  | "operatorProfileId"
  | "conversationId"
  | "chatType"
  | "messageThreadId"
  | "memberRoleIds"
  | "spawnedBy"
  | "groupId"
  | "groupChannel"
  | "groupSpace"
  | "agentAccountId"
  | "senderId"
  | "senderName"
  | "senderUsername"
  | "senderE164"
  | "senderIsOwner"
  | "inputProvenance"
  | "trustedInternalHandoff"
  | "scheduledToolPolicy"
  | "runtimePluginToolGrant"
  | "exactToolGrant"
  | "disableTools"
  | "swarmCollector"
> &
  Partial<Pick<EmbeddedRunAttemptParams, "workspaceDir" | "preparedModelRuntime">> & {
    provider?: string;
    modelId?: string;
    toolsAllow?: ToolGrant;
    sessionId?: string;
    preparedSessionEntry?: Pick<SessionEntry, "sandbox" | "sandboxMode" | "createdActor"> | null;
    preparedSessionCapabilityEntry?: PreparedSessionCapabilityEntry;
  };

export type ResolvedPluginHarnessToolPolicies = {
  spawnWorkspacePolicy: SpawnWorkspacePolicy;
  webSearchPolicy?: EmbeddedRunAttemptParams["preparedWebSearchPolicy"];
  requesterPolicy?: WebSearchToolPolicyParams["preparedRequesterPolicy"];
  senderPolicy?: PluginHarnessToolPolicy;
  senderScopedGroupPolicy?: PluginHarnessToolPolicy;
  groupPolicy?: PluginHarnessToolPolicy;
  runtimePolicies: Array<PluginHarnessToolPolicy | undefined>;
  safeDeniedToolNames: string[];
  requiresLiveToolAuthority: boolean;
  toolPolicyScope: "conversation" | "turn";
  sessionEventSteerEligible: boolean;
  toolPolicyRestricted: boolean;
  scheduledOwnerToolPolicyRestricted: boolean;
  requesterIsSubagent: boolean;
};

export function resolvePluginHarnessPolicyToolsAllow(
  policies: ResolvedPluginHarnessToolPolicies,
): [] | undefined {
  return [policies.senderPolicy, policies.groupPolicy, ...policies.runtimePolicies].some(
    toolPolicyRestrictsTools,
  )
    ? []
    : undefined;
}

export async function prepareAgentHarnessNativeToolPolicies(
  params: PluginHarnessToolPolicyContext,
  harness: AgentHarnessExecutionMetadata,
): Promise<ResolvedPluginHarnessToolPolicies> {
  return preparePluginHarnessToolPolicies(
    { ...params, agentHarnessId: harness.id },
    harness.conversationToolPolicySupport === "exact"
      ? harness.conversationToolPolicySafeDenyTools
      : undefined,
    harness.conversationToolPolicyNativeTools,
  );
}

export function describeAgentHarnessToolPolicyBlock(
  policies: Pick<
    ResolvedPluginHarnessToolPolicies,
    "senderPolicy" | "groupPolicy" | "runtimePolicies" | "requesterIsSubagent"
  >,
  harness: Pick<AgentHarness, "conversationToolPolicyNativeTools">,
): { tool?: string; subagent: boolean } {
  const applied = [policies.senderPolicy, policies.groupPolicy, ...policies.runtimePolicies];
  return {
    tool:
      harness.conversationToolPolicyNativeTools?.find(
        (toolName) => !isToolAllowedByPolicies(toolName, applied),
      ) ??
      applied
        .flatMap((policy) => expandToolGroups(policy?.deny ?? []))
        .map(normalizeToolPolicyName)
        .find((toolName) => toolName !== "*"),
    subagent: policies.requesterIsSubagent,
  };
}

export async function preparePluginHarnessToolPolicies(
  params: PluginHarnessToolPolicyContext,
  safeDenyToolNames?: readonly string[],
  nativeToolNames?: readonly string[],
  webSearchModel?: ModelRef | null,
): Promise<ResolvedPluginHarnessToolPolicies> {
  const consume = (sandbox: ReturnType<typeof resolveSandboxRuntimeStatus>) => {
    const requesterFacts = new Map<string, SessionCapabilitySnapshot>();
    return withPreparedSessionCapabilityRead(
      () => {
        requesterFacts.clear();
        const policies = resolvePluginHarnessToolPolicies(
          params,
          safeDenyToolNames,
          nativeToolNames,
          sandbox,
        );
        const webSearchPolicy = webSearchModel
          ? resolveWebSearchToolPolicy({
              ...params,
              modelProvider: webSearchModel.provider,
              modelId: webSearchModel.model,
              preparedRequesterPolicy: policies.requesterPolicy,
              agentId: sandbox.classificationAgentId,
              sessionKey: sandbox.classificationSessionKey || params.sessionId,
              messageProvider: params.messageChannel ?? params.messageProvider,
              sandboxToolPolicy:
                params.sandbox !== undefined
                  ? params.sandbox?.tools
                  : sandbox.sandboxed
                    ? sandbox.toolPolicy
                    : undefined,
            })
          : undefined;
        return {
          ...policies,
          webSearchPolicy:
            webSearchModel === null
              ? { allowed: false, persistentAllowed: false }
              : webSearchPolicy && {
                  ...webSearchPolicy,
                  modelRef: webSearchModel,
                  requesterFacts: [...requesterFacts.values()],
                },
        };
      },
      {
        onRead: webSearchModel
          ? (snapshot) => requesterFacts.set(JSON.stringify(snapshot.query), snapshot)
          : undefined,
      },
    );
  };
  const runtimeParams = {
    cfg: params.config,
    agentId: params.agentId,
    sessionKey: params.sessionKey ?? (params.agentId ? undefined : params.sandboxSessionKey),
    classificationSessionKey: params.sandboxSessionKey ?? params.sessionKey,
    classificationAgentId: params.sandboxAgentId,
  };
  if (params.preparedSessionEntry !== undefined) {
    return consume(
      resolveSandboxRuntimeStatus({
        ...runtimeParams,
        preparedSessionEntry: params.preparedSessionEntry,
      }),
    );
  }
  return withSandboxRuntimeStatusInWorker(
    runtimeParams,
    { env: process.env, cwd: process.cwd(), assertCurrent() {} },
    consume,
  );
}

function resolveAgentHarnessNativeToolPolicyRestricted(
  params: PluginHarnessToolPolicyContext,
  harness: AgentHarnessExecutionMetadata,
): boolean {
  return resolvePluginHarnessToolPolicies(
    { ...params, agentHarnessId: harness.id },
    harness.conversationToolPolicySupport === "exact"
      ? harness.conversationToolPolicySafeDenyTools
      : undefined,
    harness.conversationToolPolicyNativeTools,
  ).toolPolicyRestricted;
}

export function resolvePluginHarnessDenyAllToolPolicyPrompt(
  policies: ResolvedPluginHarnessToolPolicies,
): string | undefined {
  const sources = [
    [
      [policies.senderPolicy, policies.senderScopedGroupPolicy],
      PLUGIN_HARNESS_SENDER_DENY_ALL_PROMPT,
    ],
    [[policies.groupPolicy], PLUGIN_HARNESS_GROUP_DENY_ALL_PROMPT],
    [policies.runtimePolicies, PLUGIN_HARNESS_RUNTIME_DENY_ALL_PROMPT],
  ] as const;
  return sources.find(([candidates]) => candidates.some(policyDeniesAllTools))?.[1];
}

export function resolvePluginHarnessToolPolicies(
  params: PluginHarnessToolPolicyContext,
  safeDenyToolNames?: readonly string[],
  nativeToolNames?: readonly string[],
  preparedSandbox?: ReturnType<typeof resolveSandboxRuntimeStatus>,
): ResolvedPluginHarnessToolPolicies {
  const messageProvider = params.messageProvider ?? params.messageChannel;
  const sandboxSessionKey = params.sandboxSessionKey ?? params.sessionKey;
  const sandboxRuntime =
    preparedSandbox ??
    resolveSandboxRuntimeStatus({
      cfg: params.config,
      agentId: params.agentId,
      sessionKey: params.sessionKey ?? (params.agentId ? undefined : sandboxSessionKey),
      classificationSessionKey: sandboxSessionKey,
      classificationAgentId: params.sandboxAgentId,
      preparedSessionEntry: params.preparedSessionEntry,
    });
  const sandboxPolicy = sandboxRuntime.sandboxed ? sandboxRuntime.toolPolicy : undefined;
  const capabilityProfile = resolveConversationCapabilityProfile({
    config: params.config,
    preparedSessionEntry: params.preparedSessionCapabilityEntry,
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    sandboxSessionKey,
    agentId: params.agentId,
    modelProvider: params.provider,
    modelId: params.modelId,
    messageProvider,
    messageChannel: params.messageChannel,
    conversationToolPolicy: params.conversationToolPolicy,
    requesterOrigin: params.requesterOrigin,
    toolPolicyCeilingOrigin: params.toolPolicyCeilingOrigin,
    operatorProfileId: params.operatorProfileId,
    conversationId: params.conversationId,
    chatType: params.chatType,
    messageThreadId: params.messageThreadId,
    memberRoleIds: params.memberRoleIds,
    agentAccountId: params.agentAccountId,
    groupId: params.groupId,
    groupChannel: params.groupChannel,
    groupSpace: params.groupSpace,
    spawnedBy: params.spawnedBy,
    senderId: params.senderId,
    senderName: params.senderName,
    senderUsername: params.senderUsername,
    senderE164: params.senderE164,
    senderIsOwner: params.senderIsOwner,
    sandboxToolPolicy: sandboxPolicy,
    inputProvenance: params.inputProvenance,
    trustedInternalHandoff: params.trustedInternalHandoff,
    scheduledToolPolicy: params.scheduledToolPolicy,
    runtimePluginToolGrant: params.runtimePluginToolGrant,
  });
  const callerContext = resolveScheduledToolCallerContext({
    scheduledToolPolicy: params.scheduledToolPolicy,
    channel: messageProvider,
  });
  const groupPolicyParams = {
    requesterOrigin: params.requesterOrigin,
    toolPolicyCeilingOrigin: params.toolPolicyCeilingOrigin,
    conversationId: params.conversationId,
    chatType: params.chatType,
    config: params.config,
    sessionKey: params.scheduledToolPolicy?.ownerSessionKey ?? params.sessionKey,
    spawnedBy: params.spawnedBy,
    messageProvider: callerContext.local ? messageProvider : (callerContext.channel ?? undefined),
    groupChannel: params.groupChannel,
    groupSpace: params.groupSpace,
    accountId: params.scheduledToolPolicy?.ownerAccountId ?? params.agentAccountId,
    requireConfiguredGroupAccount: params.scheduledToolPolicy?.mode === "account",
    senderId: params.senderId,
    senderName: params.senderName,
    senderUsername: params.senderUsername,
    senderE164: params.senderE164,
    senderPolicyMode: params.scheduledToolPolicy ? ("never" as const) : ("always" as const),
  };
  const { policy } = capabilityProfile;
  const grant = readToolGrant(params);
  const requestedToolPolicy = resolveRequestedToolPolicy({
    disableTools: params.disableTools,
    toolsAllow: grant,
  });
  const currentPolicies = [
    policy.globalPolicy,
    policy.globalProviderPolicy,
    policy.agentPolicy,
    policy.agentProviderPolicy,
    policy.groupPolicy,
    policy.senderPolicy,
    policy.sandboxPolicy,
    policy.subagentPolicy,
    policy.runtimeToolPolicyForInheritance,
    requestedToolPolicy,
  ];
  const explicitPolicies = [...currentPolicies, policy.inheritedToolPolicy];
  const safeDenyToolNameSet = resolveHarnessSafeDenies(explicitPolicies, safeDenyToolNames, params);
  const profilePolicies = [
    mergeAlsoAllowPolicy(policy.profilePolicy, policy.profileAlsoAllow),
    mergeAlsoAllowPolicy(policy.providerProfilePolicy, policy.providerProfileAlsoAllow),
  ];
  const systemAgentOnlyAllowlist =
    isHostScopedAgentToolActive("openclaw") && isSystemAgentOnlyAllowlist(grant);
  const senderScopedGroupPolicy = resolveSenderScopedGroupToolPolicy(
    params,
    groupPolicyParams,
    policy.groupPolicy,
  );
  const currentRestricted =
    Boolean(policy.delegatedToolPolicy) ||
    params.swarmCollector === true ||
    nativeToolNames?.some((toolName) => !isToolAllowedByPolicies(toolName, profilePolicies)) ===
      true ||
    currentPolicies.some((explicitPolicy) =>
      toolPolicyRestrictsHarnessNativeTools(explicitPolicy, safeDenyToolNameSet),
    );
  function canReuseCodexConversation() {
    if (
      params.agentHarnessId !== "codex" ||
      !safeDenyToolNameSet ||
      policy.requesterPolicySource !== "completion-handoff" ||
      !policy.inheritedToolPolicyScope
    ) {
      return false;
    }
    if (
      policy.inheritedToolPolicyScope === "restricted-conversation" &&
      (!currentRestricted || toolPolicyRestrictsTools({ allow: policy.inheritedToolPolicy?.allow }))
    ) {
      return false;
    }
    const senderRoleDenies = new Set([
      ...resolveGatewayOwnerOnlyToolDenylist(params.senderIsOwner),
      ...resolveOperatorScopedToolDenylist(params.senderIsOwner, undefined),
    ]);
    const currentSafeDenies = collectHarnessSafeDeniedToolNames(
      currentPolicies,
      safeDenyToolNameSet,
    );
    return expandToolGroups(policy.inheritedToolPolicy?.deny ?? []).every((entry) => {
      const name = normalizeToolPolicyName(entry);
      return (
        (!currentRestricted && senderRoleDenies.has(name)) ||
        (name !== "*" &&
          !isToolAllowedByPolicies(name, [...profilePolicies, ...currentPolicies]) &&
          (!currentRestricted ||
            !safeDenyToolNameSet.has(name) ||
            currentSafeDenies.includes(name)))
      );
    });
  }
  const helperLimitsFollowConversation = canReuseCodexConversation();
  const scopePolicy = helperLimitsFollowConversation
    ? { ...policy, inheritedToolPolicy: undefined }
    : policy;
  const nativeSurfacePolicy = helperLimitsFollowConversation
    ? {
        ...policy,
        inheritedToolPolicy: policy.inheritedToolPolicy?.deny
          ? { deny: policy.inheritedToolPolicy.deny }
          : undefined,
      }
    : policy;
  return {
    spawnWorkspacePolicy: resolveSpawnWorkspacePolicy(policy.inheritedToolPolicySource),
    toolPolicyScope: classifyToolPolicyScope({
      disableTools: params.disableTools,
      requestedToolPolicy,
      exemptRequestedToolPolicy: systemAgentOnlyAllowlist,
      scheduledPolicyRestricts:
        params.scheduledToolPolicy?.mode === "account" &&
        (explicitPolicies.some(toolPolicyRestrictsTools) ||
          profilePolicies.some(toolPolicyRestrictsTools)),
      runtimePluginToolGrant: params.runtimePluginToolGrant,
      swarmCollector: params.swarmCollector,
      policy: scopePolicy,
      senderScopedGroupPolicy,
    }),
    sessionEventSteerEligible:
      !systemAgentOnlyAllowlist &&
      !toolPolicyRestrictsTools(senderScopedGroupPolicy) &&
      isSessionEventSteerEligible({
        disableTools: params.disableTools,
        toolsAllow: grant,
        scheduled: params.scheduledToolPolicy !== undefined,
        runtimePluginToolGrant: params.runtimePluginToolGrant,
        swarmCollector: params.swarmCollector,
        policy,
      }),
    senderPolicy: policy.senderPolicy,
    senderScopedGroupPolicy,
    groupPolicy: policy.groupPolicy,
    requesterPolicy: nativeSurfacePolicy,
    runtimePolicies: [
      ...profilePolicies,
      policy.globalPolicy,
      policy.globalProviderPolicy,
      policy.agentPolicy,
      policy.agentProviderPolicy,
      sandboxPolicy,
      policy.subagentPolicy,
      policy.inheritedToolPolicy,
      requestedToolPolicy,
    ],
    safeDeniedToolNames: collectHarnessSafeDeniedToolNames(explicitPolicies, safeDenyToolNameSet),
    requiresLiveToolAuthority: Boolean(policy.delegatedToolPolicy),
    toolPolicyRestricted:
      currentRestricted ||
      (!helperLimitsFollowConversation &&
        toolPolicyRestrictsHarnessNativeTools(policy.inheritedToolPolicy, safeDenyToolNameSet)),
    scheduledOwnerToolPolicyRestricted:
      params.scheduledToolPolicy?.ownerSender !== undefined &&
      toolPolicyRestrictsHarnessNativeTools(policy.senderPolicy, safeDenyToolNameSet),
    requesterIsSubagent: policy.subagentPolicy !== undefined,
  };
}

export function isSystemAgentOnlyAllowlist(
  grant: ToolGrant<readonly string[]> | undefined,
): boolean {
  const toolsAllow = toolGrantNames(grant);
  return toolsAllow?.length === 1 && normalizeToolPolicyName(toolsAllow[0] ?? "") === "openclaw";
}

function resolveSenderScopedGroupToolPolicy(
  params: PluginHarnessToolPolicyContext,
  groupPolicyParams: Parameters<typeof resolveRequesterConversationToolPolicy>[0],
  groupPolicy: { deny?: string[] } | undefined,
): { deny?: string[] } | undefined {
  if (!policyDeniesAllTools(groupPolicy) || !hasSenderIdentity(params)) {
    return undefined;
  }
  const groupPolicyWithoutSender = resolveRequesterConversationToolPolicy({
    ...groupPolicyParams,
    requesterOrigin: params.requesterOrigin
      ? { ...params.requesterOrigin, ...NO_REQUESTER_SENDER }
      : undefined,
    ...NO_REQUESTER_SENDER,
  });
  return policyDeniesAllTools(groupPolicyWithoutSender) ? undefined : groupPolicy;
}

function hasSenderIdentity(params: PluginHarnessToolPolicyContext): boolean {
  const requester = params.requesterOrigin ?? params;
  return Boolean(
    requester.senderId?.trim() ||
    requester.senderName?.trim() ||
    requester.senderUsername?.trim() ||
    requester.senderE164?.trim(),
  );
}
