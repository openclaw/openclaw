import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../packages/gateway-protocol/src/client-info.js";
import { PROTOCOL_VERSION } from "../../packages/gateway-protocol/src/version.js";
import { isPluginBuiltCoreToolId } from "../agents/core-tool-facts.js";
import { isKnownCoreToolId } from "../agents/tool-catalog.js";
import { normalizeToolPolicyName } from "../agents/tool-policy.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import type { RuntimePluginToolGrant } from "../plugins/runtime/tool-grant.js";
import type { AgentRuntimeIdentity } from "./agent-runtime-identity-token.js";
import {
  bindInProcessSubagentResume,
  readInProcessSubagentResume,
} from "./in-process-subagent-resume.js";
import { APPROVALS_SCOPE, WRITE_SCOPE } from "./method-scopes.js";
import {
  readOperatorToolGatewayAuthority,
  runOutsideOperatorToolGatewayAuthority,
} from "./operator-tool-gateway-authority.js";
import type { GatewayNodeInvokeStream, GatewayRequestOptions } from "./server-methods/types.js";
import type { GatewayWsClient } from "./server/ws-types.js";

type RuntimeClient = NonNullable<GatewayRequestOptions["client"]> &
  Pick<GatewayWsClient, "preparedRecipientProfileId">;

const clientProfileSource = Symbol("clientProfileSource");
type ScopedRuntimeClient = RuntimeClient & { [clientProfileSource]: RuntimeClient };
const clientProfileAccessors = {
  preparedSessionProfile: {
    configurable: true,
    enumerable: true,
    get(this: ScopedRuntimeClient) {
      return this[clientProfileSource].preparedSessionProfile;
    },
    set(this: ScopedRuntimeClient, profile: RuntimeClient["preparedSessionProfile"]) {
      this[clientProfileSource].preparedSessionProfile = profile;
    },
  },
  preparedRecipientProfileId: {
    configurable: true,
    enumerable: true,
    get(this: ScopedRuntimeClient) {
      return this[clientProfileSource].preparedRecipientProfileId;
    },
    set(this: ScopedRuntimeClient, profileId: RuntimeClient["preparedRecipientProfileId"]) {
      this[clientProfileSource].preparedRecipientProfileId = profileId;
    },
  },
};

export function createSyntheticPluginRuntimeClient(
  params?: Pick<RuntimeClient, "authenticatedUserProfile"> &
    Pick<
      NonNullable<RuntimeClient["internal"]>,
      | "allowModelOverride"
      | "agentToolCaller"
      | "agentRunTracking"
      | "operatorRoleActor"
      | "openclawIdPrincipal"
      | "operatorRunAuthority"
      | "scheduledRequesterCeiling"
      | "operatorAccessAuthority"
      | "runtimeContextFragments"
      | "internalDeliverySuppressErrors"
      | "pluginRuntimeOwnerId"
      | "pluginApprovalRequestOwnerId"
      | "nodeInvokeApprovalSessionKey"
      | "pluginSubagentRequester"
      | "runtimePluginToolGrant"
      | "pluginSubagentToolsAllow"
      | "delegatedToolPolicyHandoffId"
      | "sessionCreation"
    > & { scopes?: string[] },
): NonNullable<GatewayRequestOptions["client"]> {
  const pluginRuntimeOwnerId = normalizeOptionalString(params?.pluginRuntimeOwnerId);
  return {
    ...(params?.authenticatedUserProfile
      ? { authenticatedUserProfile: params.authenticatedUserProfile }
      : {}),
    connect: {
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      client: {
        id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
        version: "internal",
        platform: "node",
        mode: GATEWAY_CLIENT_MODES.BACKEND,
      },
      role: "operator",
      caps: [GATEWAY_CLIENT_CAPS.CHAT_HISTORY_QUEUE_OBSERVATION],
      scopes: params?.scopes ?? [WRITE_SCOPE],
    },
    internal: {
      syntheticClient: true,
      ...(params?.operatorRoleActor ? { operatorRoleActor: params.operatorRoleActor } : {}),
      ...(params?.openclawIdPrincipal ? { openclawIdPrincipal: params.openclawIdPrincipal } : {}),
      ...(params?.operatorRunAuthority
        ? { operatorRunAuthority: params.operatorRunAuthority }
        : {}),
      ...(params?.scheduledRequesterCeiling
        ? { scheduledRequesterCeiling: params.scheduledRequesterCeiling }
        : {}),
      ...(params?.operatorAccessAuthority !== undefined
        ? { operatorAccessAuthority: params.operatorAccessAuthority }
        : {}),
      ...(params?.sessionCreation ? { sessionCreation: params.sessionCreation } : {}),
      ...(params?.agentToolCaller ? { agentToolCaller: params.agentToolCaller } : {}),
      allowModelOverride: params?.allowModelOverride === true,
      ...(params?.agentRunTracking ? { agentRunTracking: params.agentRunTracking } : {}),
      ...(params?.runtimeContextFragments
        ? { runtimeContextFragments: params.runtimeContextFragments }
        : {}),
      ...(params?.internalDeliverySuppressErrors === true
        ? { internalDeliverySuppressErrors: true }
        : {}),
      ...(params?.scopes?.includes(APPROVALS_SCOPE) ? { approvalRuntime: true } : {}),
      ...(pluginRuntimeOwnerId ? { pluginRuntimeOwnerId } : {}),
      ...(params?.pluginApprovalRequestOwnerId
        ? { pluginApprovalRequestOwnerId: params.pluginApprovalRequestOwnerId }
        : {}),
      ...(params?.nodeInvokeApprovalSessionKey
        ? { nodeInvokeApprovalSessionKey: params.nodeInvokeApprovalSessionKey }
        : {}),
      ...(params?.pluginSubagentRequester
        ? { pluginSubagentRequester: params.pluginSubagentRequester }
        : {}),
      ...(params?.runtimePluginToolGrant
        ? { runtimePluginToolGrant: params.runtimePluginToolGrant }
        : {}),
      ...(params?.pluginSubagentToolsAllow
        ? { pluginSubagentToolsAllow: [...params.pluginSubagentToolsAllow] }
        : {}),
      ...(params?.delegatedToolPolicyHandoffId
        ? { delegatedToolPolicyHandoffId: params.delegatedToolPolicyHandoffId }
        : {}),
    },
  };
}

export function projectPluginRuntimeClientExecution(params: {
  client: RuntimeClient;
  streamClient?: RuntimeClient | null;
  identity?: AgentRuntimeIdentity;
  nodeInvokeStream?: GatewayNodeInvokeStream;
}): RuntimeClient {
  const identity = params.streamClient?.internal?.agentRuntimeIdentity ?? params.identity;
  return identity || params.nodeInvokeStream
    ? {
        ...(params.streamClient ?? params.client),
        ...(identity && !params.streamClient
          ? { connId: `agent-runtime:${identity.operationalRunInstance.instanceId}` }
          : {}),
        ...(params.streamClient
          ? {
              connect: {
                ...params.streamClient.connect,
                scopes: params.client.connect.scopes,
              },
            }
          : {}),
        internal: {
          ...params.streamClient?.internal,
          ...params.client.internal,
          ...(identity ? { agentRuntimeIdentity: identity } : {}),
          ...(params.nodeInvokeStream ? { nodeInvokeStream: params.nodeInvokeStream } : {}),
        },
      }
    : params.client;
}

export function mergePluginRuntimeClientInternal(
  client: RuntimeClient,
  internal: RuntimeClient["internal"],
  scopes?: string[],
): RuntimeClient;
export function mergePluginRuntimeClientInternal(
  client: RuntimeClient | null | undefined,
  internal: RuntimeClient["internal"],
  scopes?: string[],
): RuntimeClient | null;
export function mergePluginRuntimeClientInternal(
  client: RuntimeClient | null | undefined,
  internal: RuntimeClient["internal"],
  scopes?: string[],
): RuntimeClient | null {
  if (!client || (!internal && !scopes)) {
    return client ?? null;
  }
  return Object.defineProperties(
    {
      ...client,
      ...(scopes ? { connect: { ...client.connect, scopes } } : {}),
      internal: bindInProcessSubagentResume(
        { ...client.internal, ...internal },
        readInProcessSubagentResume(client.internal),
      ),
    },
    {
      [clientProfileSource]: { value: client },
      ...clientProfileAccessors,
    },
  );
}

export function resolvePluginSubagentToolsAlsoAllow(params: {
  pluginId?: string;
  toolsAlsoAllow?: string[];
}): RuntimePluginToolGrant | undefined {
  const requested = uniqueStrings(
    (params.toolsAlsoAllow ?? [])
      .map((entry) => normalizeToolPolicyName(entry.trim()))
      .filter(Boolean),
  );
  if (requested.length === 0) {
    return undefined;
  }
  const pluginId = params.pluginId?.trim();
  if (!pluginId) {
    throw new Error("toolsAlsoAllow requires plugin identity for subagent runs.");
  }
  const registry = getActivePluginRegistry();
  const declaredTools = new Set(
    (registry?.plugins.find((plugin) => plugin.id === pluginId)?.contracts?.tools ?? []).map(
      (name) => normalizeToolPolicyName(name),
    ),
  );
  for (const toolName of requested) {
    const pluginOwned = declaredTools.has(toolName) && isPluginBuiltCoreToolId(toolName);
    if (isKnownCoreToolId(toolName) && !pluginOwned) {
      throw new Error(`plugin "${pluginId}" may not add core tool "${toolName}" to subagent runs.`);
    }
    const owners = uniqueStrings(
      (registry?.tools ?? [])
        .filter((registration) =>
          [...registration.names, ...(registration.declaredNames ?? [])].some(
            (registeredName) => normalizeToolPolicyName(registeredName) === toolName,
          ),
        )
        .map((registration) => registration.pluginId),
    );
    if (owners.length !== 1 || owners[0] !== pluginId) {
      throw new Error(`plugin "${pluginId}" does not uniquely own subagent tool "${toolName}".`);
    }
  }
  return { pluginId, toolNames: requested };
}
export function runWithOperatorToolGatewayCleanupContext<T>(run: () => T): T {
  const authority = readOperatorToolGatewayAuthority();
  if (!authority) {
    return run();
  }
  authority.signal.throwIfAborted();
  const scope = getPluginRuntimeGatewayRequestScope();
  const client = createSyntheticPluginRuntimeClient({
    authenticatedUserProfile: authority.authenticatedUserProfile,
    scopes: [...authority.scopes],
    operatorRoleActor:
      authority.operatorRoleActor ??
      scope?.client?.internal?.operatorRoleActor ??
      (authority.authenticatedUserProfile
        ? {
            kind: "operator",
            profileId: authority.authenticatedUserProfile.profileId,
          }
        : undefined),
  });
  return runOutsideOperatorToolGatewayAuthority(() =>
    withPluginRuntimeGatewayRequestScope(
      { ...scope, client, isWebchatConnect: scope?.isWebchatConnect ?? (() => false) },
      run,
    ),
  );
}
