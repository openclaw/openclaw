import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";

type ActiveNodeContext = {
  nodeId: string;
  pairingGeneration?: string;
};

type ActiveNodeContextState = ActiveNodeContext & {
  profileId?: string;
  isCurrent?: () => boolean;
  prepare?: () => Promise<unknown>;
};

let activeNodeContexts = new Map<string | undefined, ActiveNodeContextState>();

function personProfileId(profileId: string | undefined): string | undefined {
  return profileId === GATEWAY_OWNER_PROFILE_ID ? undefined : profileId;
}

export function getActiveNodeIdentityScope(profileId?: string): "requester" | "unknown" {
  return personProfileId(profileId) ? "requester" : "unknown";
}

export function setActiveNodeContexts(next: readonly ActiveNodeContextState[]): void {
  activeNodeContexts = new Map(
    next.map((entry) => [personProfileId(entry.profileId), { ...entry }]),
  );
}

export async function prepareActiveNodeContext(profileId?: string): Promise<void> {
  const key = personProfileId(profileId);
  const captured = activeNodeContexts.get(key);
  try {
    await captured?.prepare?.();
  } catch {
    if (activeNodeContexts.get(key) === captured) {
      activeNodeContexts.delete(key);
    }
  }
}

export function getCurrentActiveNodeContext(profileId?: string): ActiveNodeContext | null {
  const activeNodeContext = activeNodeContexts.get(personProfileId(profileId));
  if (!activeNodeContext) {
    return null;
  }
  try {
    if (activeNodeContext.isCurrent && !activeNodeContext.isCurrent()) {
      return null;
    }
  } catch {
    return null;
  }
  return {
    nodeId: activeNodeContext.nodeId,
    ...(activeNodeContext.pairingGeneration
      ? { pairingGeneration: activeNodeContext.pairingGeneration }
      : {}),
  };
}

export function formatActiveNodeContextLabel(context: ActiveNodeContext | null): string {
  const nodeId = context?.nodeId;
  return nodeId && /^[a-zA-Z0-9._:-]{1,128}$/.test(nodeId) ? nodeId : "unknown";
}

export function buildActiveNodeContextText(profileId?: string): string {
  const nodeId = formatActiveNodeContextLabel(getCurrentActiveNodeContext(profileId));
  const identity = getActiveNodeIdentityScope(profileId);
  return `Current active computer (latest reported app/system input, not message origin): active_node=${nodeId} active_node_identity=${identity}`;
}
