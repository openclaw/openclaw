import { createHash } from "node:crypto";
import type { FeatureInvocationContext } from "openclaw/plugin-sdk/feature-plugin";
import type { MemoryCallerContext } from "./memory-provider-types.js";
import type { Scope } from "./model.js";
import type { PersonGrant } from "./person-grants-contract.js";
import type { GrantAccess } from "./stores-contract.js";

export function attachmentWorkspace(
  tool: Extract<FeatureInvocationContext, { source: "tool" }>["tool"],
) {
  if (tool.memoryAudience?.requesterProfileId !== undefined) {
    throw new Error(
      "Person-scoped Knowledge requires byte uploads; host workspace file imports are unavailable.",
    );
  }
  return tool.sandboxed || tool.sandbox ? undefined : (tool.fsPolicy?.root ?? tool.workspaceDir);
}

const denied = () =>
  new Error("Knowledge access unavailable: trusted agent/session authority is required.");
const noAudience = () =>
  new Error(
    'Knowledge access unavailable: the host granted this session no memory audience. The Gateway log entry "memory_audience_denied" for this session names the reason and its repair.',
  );
const readOnly = () =>
  new Error(
    "Knowledge is read-only in this conversation: its owner granted it read access to the agent's private knowledge, not saves. Nothing was saved.",
  );
export type Partition = Exclude<Scope, { visibility: "sample" }>;
export type Principal = { agentId: string; scope: Partition };
export type VaultAccess = Principal & {
  assertCurrent: () => void;
  signal?: AbortSignal;
  onWorkerCheck?: () => void;
  activity?: import("./session-activity.js").ActivityOrigin;
};
type MemoryAudience = NonNullable<
  Extract<MemoryCallerContext["authority"], { kind: "session" }>["audience"]
>;
export type GrantLookup = (sessionKey: string) => GrantAccess | undefined;
export type PersonGrantLookup = (profileId: string, agent: string) => PersonGrant | undefined;
export type MemoryPrincipal = Principal & { healthOnly: boolean; sessionPrivate: boolean };
const OPERATOR_READ = new Set(["operator.read", "operator.write", "operator.admin"]),
  OPERATOR_WRITE = new Set(["operator.write", "operator.admin"]);

export function featurePrincipal(
  context: FeatureInvocationContext,
  operatorRead: boolean,
  write: boolean,
  operatorAgent: string | undefined,
  grants: GrantLookup,
  requiredVisibility?: "private",
  personGrants: PersonGrantLookup = () => undefined,
): (admitted?: Principal) => Principal {
  const audience = context.source === "tool" ? context.tool.memoryAudience : undefined;
  return (admitted) => {
    if (context.source === "session-action") {
      const { client, sessionKey } = context.action;
      if (!operatorRead || !client?.connId || !client.scopes.some((s) => OPERATOR_READ.has(s))) {
        throw denied();
      }
      if (write && !client.scopes.some((s) => OPERATOR_WRITE.has(s))) {
        throw denied();
      }
      if (client.isSharedGateway?.() === true && !client.scopes.includes("operator.admin")) {
        throw new Error(
          "Knowledge access unavailable: on a shared Gateway, browsing an agent's private knowledge requires an administrator.",
        );
      }
      if (sessionKey) {
        throw denied();
      }
      if (!operatorAgent) {
        throw new Error(
          "Several agents are configured and none is the default; choose which agent's knowledge to view.",
        );
      }
      if (client.allowsAgent && !client.allowsAgent(operatorAgent)) {
        throw new Error(
          `Knowledge access unavailable: your operator role does not include agent "${operatorAgent}".`,
        );
      }
      return { agentId: operatorAgent, scope: { visibility: "private" } };
    }
    if (context.source !== "tool") {
      throw denied();
    }
    const tool = context.tool;
    context.signal?.throwIfAborted();
    if (typeof tool.assertInvocationCurrent !== "function") {
      throw denied();
    }
    tool.assertInvocationCurrent();
    tool.assertMemoryAudienceCurrent?.();
    if (tool.memoryAudience !== audience) {
      throw denied();
    }
    const principal = audiencePrincipal(audience, grants, write, admitted, personGrants);
    if (requiredVisibility && principal.scope.visibility !== requiredVisibility) {
      throw new Error(
        "This conversation needs permission to save to the agent's private Knowledge.",
      );
    }
    return principal;
  };
}

export function toolGrant(
  context: FeatureInvocationContext,
  grants: GrantLookup,
  personGrants: PersonGrantLookup = () => undefined,
): GrantAccess | undefined {
  const audience = context.source === "tool" ? context.tool.memoryAudience : undefined;
  return audience?.requesterProfileId
    ? personGrants(audience.requesterProfileId, audience.agentId)?.access
    : audience?.kind === "conversation"
      ? grants(audience.sessionKey)
      : undefined;
}

function audiencePrincipal(
  audience: MemoryAudience | undefined,
  grants: GrantLookup,
  write: boolean,
  admitted?: Principal,
  personGrants: PersonGrantLookup = () => undefined,
): Principal {
  if (!audience) {
    throw noAudience();
  }
  if (audience.requesterProfileId !== undefined) {
    const grant = personGrants(audience.requesterProfileId, audience.agentId);
    if (!grant) {
      throw new Error(
        "Knowledge access unavailable: an explicit person/agent grant is required. Ask a Gateway administrator to grant this person access to the agent’s Knowledge space using the operator-only person_grants and person_grant actions. See https://docs.openclaw.ai/plugins/knowledge/stores-and-access.",
      );
    }
    if (write && grant.access !== "read-write") {
      throw new Error("Knowledge is read-only: this person/agent grant does not allow saves.");
    }
    if (grant.space === null) {
      if (audience.kind !== "owner-private") {
        throw new Error(
          "This Knowledge grant requires an administrator in a private chat. Learn more: https://docs.openclaw.ai/plugins/knowledge/stores-and-access#verified-person-spaces.",
        );
      }
      return { agentId: audience.agentId, scope: { visibility: "private" } };
    }
    // Person and project names are not filesystem paths. The store-local
    // partition identity includes the canonical person, so equal project names
    // belonging to different people never share data.
    const spaceId = createHash("sha256")
      .update(JSON.stringify([audience.requesterProfileId, grant.space]))
      .digest("hex");
    return { agentId: audience.agentId, scope: { visibility: "space", spaceId } };
  }
  if (audience.kind === "owner-private") {
    return { agentId: audience.agentId, scope: { visibility: "private" } };
  }
  if (admitted?.scope.visibility === "conversation" && admitted.agentId === audience.agentId) {
    return admitted;
  }
  const grant = grants(audience.sessionKey);
  if (grant && write && grant !== "read-write") {
    throw readOnly();
  }
  if (grant) {
    return { agentId: audience.agentId, scope: { visibility: "private" } };
  }
  return {
    agentId: audience.agentId,
    scope: { visibility: "conversation", sessionId: audience.sessionId },
  };
}

export function memoryPrincipal(
  context: MemoryCallerContext,
  requestedAgent: string,
  operatorRead: boolean,
  purpose: "default" | "status" | "cli" | undefined,
  grants: GrantLookup,
  personGrants: PersonGrantLookup = () => undefined,
): () => MemoryPrincipal {
  if (!context.authority) {
    throw denied();
  }
  return () => {
    if (typeof context.assertCurrent !== "function") {
      throw denied();
    }
    context.signal?.throwIfAborted();
    context.assertCurrent();
    const caller = context.authority;
    if (caller.kind === "host") {
      if (purpose !== "status") {
        throw denied();
      }
      return {
        agentId: requestedAgent,
        scope: { visibility: "private" },
        healthOnly: true,
        sessionPrivate: false,
      };
    }
    if (caller.kind === "operator") {
      if (!operatorRead || !caller.connId || !caller.scopes.some((s) => OPERATOR_READ.has(s))) {
        throw denied();
      }
      return {
        agentId: requestedAgent,
        scope: { visibility: "private" },
        healthOnly: false,
        sessionPrivate: false,
      };
    }
    if (caller.kind !== "session" || caller.sandboxed) {
      throw denied();
    }
    const principal = audiencePrincipal(caller.audience, grants, false, undefined, personGrants);
    if (principal.agentId !== requestedAgent) {
      throw denied();
    }
    return {
      ...principal,
      healthOnly: false,
      sessionPrivate: principal.scope.visibility !== "conversation",
    };
  };
}

const MAINTENANCE_AGENT = "knowledge-maintenance";
export function maintenancePrincipal(scope: Partition): Principal {
  return { agentId: MAINTENANCE_AGENT, scope };
}

export function canChangeAssignments(context: FeatureInvocationContext): boolean {
  return (
    context.source === "session-action" &&
    Boolean(context.action.client?.connId) &&
    Boolean(context.action.client?.scopes.includes("operator.admin")) &&
    typeof context.action.client?.assertCurrent === "function"
  );
}

export function assertCallerCurrent(context: FeatureInvocationContext): void {
  if (context.source !== "session-action" || !context.action.client?.assertCurrent) {
    throw new Error("Knowledge can't confirm the operator's access; nothing was changed.");
  }
  context.action.client.assertCurrent();
}

export function pinPrincipal<P extends Principal>(
  resolve: (admitted?: P) => P,
): { principal: P; assertSame(): void } {
  const principal = resolve(),
    identity = JSON.stringify(principal);
  return {
    principal,
    assertSame() {
      if (JSON.stringify(resolve(principal)) !== identity) {
        throw denied();
      }
    },
  };
}
