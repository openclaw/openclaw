import type { ProviderModelRef as ModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { AgentRuntimeRestrictionErrorDetails } from "../../../packages/gateway-protocol/src/agent-runtime-restriction-error-details.js";
import {
  resolveRememberedNativeRuntimeConsent,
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
import { resolveSessionAgentId } from "../agent-scope.js";
import { canInheritUnrestrictedHostExec } from "../agent-tools.execution-policy.js";
import { isHostScopedAgentToolActive } from "../agent-tools.ring-zero-context.js";
import { resolveConversationCapabilityProfile } from "../conversation-capability-profile.js";
import type { EmbeddedRunAttemptParams } from "../embedded-agent-runner/run/types.js";
import { resolveExecConfigState } from "../exec-defaults.js";
import { resolveRequesterConversationToolPolicy } from "../requester-tool-policy.js";
import {
  resolveSandboxRuntimeStatus,
  withSandboxRuntimeStatusInWorker,
} from "../sandbox/runtime-status.js";
import { resolveScheduledToolCallerContext } from "../scheduled-tool-policy.js";
import {
  withPreparedSessionCapabilityRead,
  type PreparedSessionCapabilityEntry,
  type SessionCapabilitySnapshot,
} from "../subagents/spawn/subagent-session-store.js";
import { resolveEffectiveToolFsWorkspaceOnly } from "../tool-fs-policy.js";
import { isToolAllowedByPolicies } from "../tool-policy-match.js";
import {
  expandToolGroups,
  mergeAlsoAllowPolicy,
  normalizeToolPolicyName,
  readToolAllowlistIntersection,
  toolPolicyRestrictsTools,
} from "../tool-policy.js";
import {
  resolveWebSearchToolPolicy,
  type WebSearchToolPolicyParams,
} from "../web-search-tool-policy.js";
import { AgentHarnessPreflightError } from "./errors.js";
import {
  collectHarnessSafeDeniedToolNames,
  policyDeniesAllTools,
  resolveHarnessSafeDenies,
  toolPolicyRestrictsHarnessNativeTools,
  type PluginHarnessToolPolicy,
} from "./native-tool-deny-policy.js";
import type { AgentHarness } from "./types.js";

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
  remoteExecution?: boolean;
  nativeRuntimeConsent?: string;
  toolPolicyRestricted?: boolean;
  workspaceRequired?: boolean;
};

type ExecutionRestriction = {
  reason: AgentRuntimeRestrictionErrorDetails["reason"];
  message: string;
};

/** Selection and invocation share this decision; a native working directory is not containment. */
function resolveAgentHarnessExecutionRestriction(
  harness: AgentHarnessExecutionMetadata,
  facts: ExecutionEnvironmentFacts,
): ExecutionRestriction | undefined {
  if (harness.executionEnvironment !== "host-only") {
    return undefined;
  }
  const label = harness.label;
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
      facts.remoteExecution && !harness.remoteExecutionSupported,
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

/** Classifies stored or prospective session policy without selecting runtime availability. */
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
  /** Absent when the session has no model; sandbox and remote-execution rules still apply. */
  provider?: string;
  modelId?: string;
  /** An owner caller, whose unset chat modes remembered agent consent covers. */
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
  const remembered = resolveRememberedNativeRuntimeConsent(cfg, agentId, harness.id);
  const fullAccess = modes.permissionMode === "full" && modes.sandboxMode === "off";
  const explicit =
    fullAccess && (remembered === "agent" || entry.nativeRuntimeConsent === harness.id);
  return resolveAgentHarnessExecutionRestriction(harness, {
    sandboxed: sandbox.sandboxed || exec.host === "sandbox",
    sandboxRequired: sandbox.sandboxRequired || exec.host === "sandbox",
    workspaceOnly: resolveEffectiveToolFsWorkspaceOnly({ cfg, agentId }),
    permissionMode: entry.permissionMode,
    nativeRuntimeConsent: explicit ? harness.id : undefined,
    remoteExecution: exec.host === "node",
    toolPolicyRestricted:
      !explicit &&
      harness.conversationToolPolicySupport !== "exact" &&
      resolvePluginHarnessToolPolicies(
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
        undefined,
        harness.conversationToolPolicyNativeTools,
        sandbox,
      ).toolPolicyRestricted,
  });
}

type ExecutionEnvironmentParams = PluginHarnessToolPolicyContext &
  Pick<
    EmbeddedRunAttemptParams,
    "sessionId" | "permissionMode" | "requireWorkspaceOnly" | "execOverrides"
  >;

export function nativeHarnessPolicyRoute(
  params: NativeToolPolicyScope & { model?: { provider?: string } },
  config: OpenClawConfig | undefined,
  boundModel?: ModelRef | null,
): NativeToolPolicyScope {
  const searchProvider = params.model?.provider ?? params.provider;
  return {
    config,
    agentId: params.agentId,
    provider: boundModel?.provider ?? params.provider,
    modelId: boundModel?.model ?? params.modelId,
    webSearchModel:
      boundModel === undefined && searchProvider && params.modelId
        ? { provider: searchProvider, model: params.modelId }
        : boundModel,
  };
}

/** Revalidates execution policy and returns whether this run has native permission consent. */
export async function assertAgentHarnessExecutionEnvironment(
  harness: AgentHarnessExecutionMetadata,
  params: ExecutionEnvironmentParams,
  route?: NativeToolPolicyScope,
  handedOffSafeDenies?: readonly string[],
): Promise<boolean> {
  if (harness.executionEnvironment !== "host-only") {
    return false;
  }
  const { config, provider, modelId, webSearchModel } =
    route ?? nativeHarnessPolicyRoute(params, params.config);
  const agentId = resolveSessionAgentId({
    config,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
  });
  const scope = { config, agentId, provider, modelId, webSearchModel };
  const source = params.sessionKey
    ? captureSessionActorStorageOwner(
        {
          agentId,
          sessionKey: params.sessionKey,
          storePath: config?.session?.store
            ? resolveSessionStorePathCore(config.session.store, { agentId })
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
          storePath: resolveSessionStorePathCore(config?.session?.store, { agentId }),
        })
      : undefined;
  const runtimeParams = {
    cfg: config,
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
      scope,
      entry,
      source !== undefined,
      resolveSandboxRuntimeStatus({ ...runtimeParams, preparedSessionEntry: entry ?? null }),
      handedOffSafeDenies,
    );
  }
  return withSandboxRuntimeStatusInWorker(
    runtimeParams,
    { env: process.env, cwd: process.cwd(), assertCurrent() {} },
    async (runtime) =>
      assertPreparedAgentHarnessExecutionEnvironment(
        harness,
        params,
        scope,
        entry,
        source !== undefined,
        runtime,
        handedOffSafeDenies,
      ),
  );
}

async function assertPreparedAgentHarnessExecutionEnvironment(
  harness: AgentHarnessExecutionMetadata,
  params: ExecutionEnvironmentParams,
  scope: NativeToolPolicyScope & { agentId: string },
  entry: SessionEntry | undefined,
  nativeSource: boolean,
  runtime: ReturnType<typeof resolveSandboxRuntimeStatus>,
  handedOffSafeDenies?: readonly string[],
): Promise<boolean> {
  const { config, agentId } = scope;
  const remembered = resolveRememberedNativeRuntimeConsent(config, agentId, harness.id);
  // Per-chat consent belongs to this incarnation; agent consent authorizes the selected harness.
  // Only a live owner sender counts; a stored spawn receipt is not current authority.
  const ownerTurn = params.senderIsOwner ?? params.scheduledToolPolicy !== undefined;
  const modes = entry && withOwnerNativeConsentModes(entry, ownerTurn, runtime.sandboxed);
  const eligible =
    entry?.sessionId === params.sessionId &&
    modes?.permissionMode === "full" &&
    (params.permissionMode ?? modes.permissionMode) === "full" &&
    !params.sandbox?.enabled &&
    modes.sandboxMode === "off" &&
    !params.disableTools &&
    (params.toolsAllow === undefined ||
      (params.toolsAllow.length > 0 && !toolPolicyRestrictsTools({ allow: params.toolsAllow }))) &&
    !params.scheduledToolPolicy?.execTarget?.ask &&
    !params.swarmCollector;
  const explicit =
    eligible &&
    (remembered === "agent" ||
      (entry.agentRuntimeOverride === harness.id && entry.nativeRuntimeConsent === harness.id));
  const execScope = {
    cfg: config,
    agentId: runtime.classificationAgentId,
    sessionKey: params.sessionKey,
    execOverrides: params.execOverrides,
    sessionEntry: entry,
  };
  const exec = resolveExecConfigState(execScope);
  const sandboxed =
    params.sandbox?.enabled === true || runtime.sandboxed || exec.host === "sandbox";
  const sandboxRequired = runtime.sandboxRequired || exec.host === "sandbox";
  const workspaceOnly =
    params.requireWorkspaceOnly === true ||
    resolveEffectiveToolFsWorkspaceOnly({
      cfg: config,
      agentId: runtime.classificationAgentId,
    });
  let consented = explicit;
  if (
    !explicit &&
    remembered === "defaults" &&
    scope.webSearchModel !== null &&
    eligible &&
    !Object.hasOwn(entry, "execSecurity") &&
    !Object.hasOwn(entry, "execAsk") &&
    params.senderIsOwner === true &&
    !sandboxed &&
    !workspaceOnly &&
    exec.host !== "node"
  ) {
    const policies = await prepareAgentHarnessNativeToolPolicies(params, harness, scope, runtime);
    consented =
      isUnrestrictedNativeToolPolicy(policies, handedOffSafeDenies) &&
      (await canInheritUnrestrictedHostExec(
        {
          ...execScope,
          execOverrides: { ...params.execOverrides, host: exec.host },
          scheduledToolPolicy: params.scheduledToolPolicy,
          model: { provider: scope.provider, id: scope.modelId },
        },
        runtime,
      ));
  }
  const restriction = resolveAgentHarnessExecutionRestriction(harness, {
    sandboxed,
    sandboxRequired,
    workspaceOnly,
    nativeRuntimeConsent: consented ? harness.id : undefined,
    workspaceRequired: params.requireWorkspaceOnly === true,
    permissionMode:
      nativeSource && params.permissionMode === "full" && entry?.sessionId === params.sessionId
        ? (entry.permissionMode ?? params.permissionMode)
        : params.permissionMode,
    remoteExecution: exec.host === "node",
  });
  if (restriction) {
    throw new AgentHarnessPreflightError(restriction.message, {
      scope: "harness",
      userMessage: restriction.message,
    });
  }
  return consented;
}

const PLUGIN_HARNESS_SENDER_DENY_ALL_PROMPT =
  "Tool and file actions are disabled for this sender by chat policy. If asked to edit files or use tools, say this sender is not allowed by policy; do not imply retrying will help.";
const PLUGIN_HARNESS_GROUP_DENY_ALL_PROMPT =
  "Tool and file actions are disabled for this chat by policy. If asked to edit files or use tools, say this chat is not allowed by policy.";
const PLUGIN_HARNESS_RUNTIME_DENY_ALL_PROMPT =
  "Tool and file actions are disabled by runtime policy. If asked to edit files or use tools, say tools are disabled by policy.";

type PluginHarnessToolPolicyContext = Pick<
  EmbeddedRunAttemptParams,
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
  | "toolsAllow"
  | "disableTools"
  | "swarmCollector"
> &
  Partial<Pick<EmbeddedRunAttemptParams, "workspaceDir" | "preparedModelRuntime">> & {
    /** Absent before a session has a model; model-scoped policy then does not apply. */
    provider?: string;
    modelId?: string;
    sessionId?: string;
    preparedSessionEntry?: Pick<SessionEntry, "sandbox" | "sandboxMode" | "createdActor"> | null;
    preparedSessionCapabilityEntry?: PreparedSessionCapabilityEntry;
  };

export type ResolvedPluginHarnessToolPolicies = {
  webSearchPolicy?: EmbeddedRunAttemptParams["preparedWebSearchPolicy"];
  requesterPolicy?: WebSearchToolPolicyParams["preparedRequesterPolicy"];
  senderPolicy?: PluginHarnessToolPolicy;
  senderScopedGroupPolicy?: PluginHarnessToolPolicy;
  groupPolicy?: PluginHarnessToolPolicy;
  runtimePolicies: Array<PluginHarnessToolPolicy | undefined>;
  safeDeniedToolNames: string[];
  requiresLiveToolAuthority: boolean;
  toolPolicyScope: "conversation" | "turn";
  toolPolicyRestricted: boolean;
  requesterIsSubagent: boolean;
};

function isUnrestrictedNativeToolPolicy(
  policies: ResolvedPluginHarnessToolPolicies,
  handedOffSafeDenies: readonly string[] = policies.safeDeniedToolNames,
): boolean {
  const safe = new Set(policies.safeDeniedToolNames);
  return (
    policies.webSearchPolicy?.allowed !== false &&
    policies.webSearchPolicy?.persistentAllowed !== false &&
    !policies.toolPolicyRestricted &&
    policies.safeDeniedToolNames.every((tool) => handedOffSafeDenies.includes(tool)) &&
    ![
      policies.senderPolicy,
      policies.senderScopedGroupPolicy,
      policies.groupPolicy,
      ...policies.runtimePolicies,
    ].some((policy) => toolPolicyRestrictsHarnessNativeTools(policy, safe))
  );
}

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
  scope: NativeToolPolicyScope = params,
  sandbox?: ReturnType<typeof resolveSandboxRuntimeStatus>,
): Promise<ResolvedPluginHarnessToolPolicies> {
  return preparePluginHarnessToolPolicies(
    params,
    harness.conversationToolPolicySupport === "exact"
      ? harness.conversationToolPolicySafeDenyTools
      : undefined,
    harness.conversationToolPolicyNativeTools,
    scope.webSearchModel,
    scope,
    sandbox,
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
  scope: NativeToolPolicyScope = params,
  preparedSandbox?: ReturnType<typeof resolveSandboxRuntimeStatus>,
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
          scope,
        );
        const webSearchPolicy = webSearchModel
          ? resolveWebSearchToolPolicy({
              ...params,
              config: scope.config,
              modelProvider: webSearchModel.provider,
              modelId: webSearchModel.model,
              preparedRequesterPolicy: policies.requesterPolicy,
              // An independent policy session can belong to another agent than the execution.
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
  if (preparedSandbox) {
    return consume(preparedSandbox);
  }
  const runtimeParams = {
    cfg: scope.config,
    agentId: scope.agentId,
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

type NativeToolPolicyScope = Pick<
  PluginHarnessToolPolicyContext,
  "config" | "agentId" | "provider" | "modelId"
> & { webSearchModel?: ModelRef | null };

export function resolvePluginHarnessToolPolicies(
  params: PluginHarnessToolPolicyContext,
  safeDenyToolNames?: readonly string[],
  nativeToolNames?: readonly string[],
  preparedSandbox?: ReturnType<typeof resolveSandboxRuntimeStatus>,
  { config, agentId, provider, modelId }: NativeToolPolicyScope = params,
): ResolvedPluginHarnessToolPolicies {
  const messageProvider = params.messageProvider ?? params.messageChannel;
  const sandboxSessionKey = params.sandboxSessionKey ?? params.sessionKey;
  const sandboxRuntime =
    preparedSandbox ??
    resolveSandboxRuntimeStatus({
      cfg: config,
      agentId,
      // Compaction can supply an execution owner without its own session key.
      sessionKey: params.sessionKey ?? (params.agentId ? undefined : sandboxSessionKey),
      classificationSessionKey: sandboxSessionKey,
      classificationAgentId: params.sandboxAgentId,
      preparedSessionEntry: params.preparedSessionEntry,
    });
  const sandboxPolicy = sandboxRuntime.sandboxed ? sandboxRuntime.toolPolicy : undefined;
  const capabilityProfile = resolveConversationCapabilityProfile({
    config,
    preparedSessionEntry: params.preparedSessionCapabilityEntry,
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    sandboxSessionKey,
    agentId,
    modelProvider: provider,
    modelId,
    messageProvider,
    messageChannel: params.messageChannel,
    conversationToolPolicy: params.conversationToolPolicy,
    requesterOrigin: params.requesterOrigin,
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
    conversationId: params.conversationId,
    chatType: params.chatType,
    config,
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
  // Runtime allowlists treat [] as deny-all; config allow: [] means unrestricted.
  const runtimeRestrictions =
    params.toolsAllow && (readToolAllowlistIntersection(params.toolsAllow) ?? [params.toolsAllow]);
  const requestedToolPolicy =
    params.disableTools || runtimeRestrictions?.some((allow) => allow.length === 0)
      ? { deny: ["*"] }
      : params.toolsAllow
        ? { allow: params.toolsAllow }
        : undefined;
  const explicitPolicies = [
    policy.globalPolicy,
    policy.globalProviderPolicy,
    policy.agentPolicy,
    policy.agentProviderPolicy,
    policy.groupPolicy,
    policy.senderPolicy,
    policy.sandboxPolicy,
    policy.subagentPolicy,
    policy.inheritedToolPolicy,
    policy.runtimeToolPolicyForInheritance,
    requestedToolPolicy,
  ];
  const safeDenyToolNameSet = resolveHarnessSafeDenies(explicitPolicies, safeDenyToolNames, {
    config,
    workspaceDir: params.workspaceDir,
    preparedModelRuntime: params.preparedModelRuntime,
  });
  const profilePolicies = [
    mergeAlsoAllowPolicy(policy.profilePolicy, policy.profileAlsoAllow),
    mergeAlsoAllowPolicy(policy.providerProfilePolicy, policy.providerProfileAlsoAllow),
  ];
  const systemAgentOnlyAllowlist =
    isHostScopedAgentToolActive("openclaw") && isSystemAgentOnlyAllowlist(params.toolsAllow);
  const senderScopedGroupPolicy = resolveSenderScopedGroupToolPolicy(
    params,
    groupPolicyParams,
    policy.groupPolicy,
  );
  return {
    // A no-op wildcard policy does not change lifetime; additive grants still do.
    toolPolicyScope:
      params.disableTools ||
      (!systemAgentOnlyAllowlist && toolPolicyRestrictsTools(requestedToolPolicy)) ||
      (params.scheduledToolPolicy?.mode === "account" &&
        (explicitPolicies.some(toolPolicyRestrictsTools) ||
          profilePolicies.some(toolPolicyRestrictsTools))) ||
      params.runtimePluginToolGrant !== undefined ||
      // A persisted delegation floor still requires this turn's live grant projection.
      Boolean(policy.delegatedToolPolicy) ||
      // A child completion narrows this turn, not its requester's stored conversation.
      (policy.requesterPolicySource === "completion-handoff" &&
        toolPolicyRestrictsTools(policy.inheritedToolPolicy)) ||
      params.swarmCollector === true ||
      toolPolicyRestrictsTools(policy.senderPolicy) ||
      toolPolicyRestrictsTools(senderScopedGroupPolicy)
        ? "turn"
        : "conversation",
    senderPolicy: policy.senderPolicy,
    senderScopedGroupPolicy,
    groupPolicy: policy.groupPolicy,
    requesterPolicy: policy,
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
    // Native tools bypass the collector's noninteractive OpenClaw wrappers.
    // Keep policy-allowed host replacements, without ambient input or approval surfaces.
    toolPolicyRestricted:
      // Delegated tools require OpenClaw’s live pre-effect grant checks.
      Boolean(policy.delegatedToolPolicy) ||
      params.swarmCollector === true ||
      nativeToolNames?.some((toolName) => !isToolAllowedByPolicies(toolName, profilePolicies)) ===
        true ||
      explicitPolicies.some((explicitPolicy) =>
        toolPolicyRestrictsHarnessNativeTools(explicitPolicy, safeDenyToolNameSet),
      ),
    requesterIsSubagent: policy.subagentPolicy !== undefined,
  };
}

export function isSystemAgentOnlyAllowlist(toolsAllow: readonly string[] | undefined): boolean {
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
      ? {
          ...params.requesterOrigin,
          senderId: undefined,
          senderName: undefined,
          senderUsername: undefined,
          senderE164: undefined,
        }
      : undefined,
    senderId: undefined,
    senderName: undefined,
    senderUsername: undefined,
    senderE164: undefined,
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
