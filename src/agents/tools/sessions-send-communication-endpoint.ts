import {
  captureSessionActorStorageOwner,
  readCapturedSessionActorEntry,
} from "../../config/sessions/session-actor-storage-binding.js";
import { listSessionTranscriptInstancesInWorker } from "../../config/sessions/session-history.js";
import { resolvePersistedSessionStoreOwnerForKey } from "../../config/sessions/session-store-owner.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveGatewaySessionStoreTargetInWorker } from "../../gateway/session-utils-store-worker.js";
import { isIncognitoSessionKey, parseAgentSessionKey } from "../../routing/session-key.js";
import type { CommunicationEndpoint } from "../../sessions/communication-admission.js";

export async function readSessionCommunicationLineage(
  endpoint: CommunicationEndpoint,
  read: (endpoint: CommunicationEndpoint) => Promise<CommunicationEndpoint>,
  assertCurrent: () => void,
  config: OpenClawConfig,
): Promise<CommunicationEndpoint[]> {
  const chain = [endpoint];
  while (true) {
    const child = chain.at(-1)!;
    const scheduledParent = child.entry?.scheduledMemoryParent;
    const scheduledPolicy = child.entry?.cronRunContinuation?.scheduledToolPolicy;
    const key =
      child.entry?.spawnedBy ??
      scheduledParent?.sessionKey ??
      (scheduledPolicy?.mode === "account" ? scheduledPolicy.ownerSessionKey : undefined);
    if (!key) {
      break;
    }
    if (chain.length >= 32 || chain.some((entry) => entry.sessionKey === key)) {
      throw new Error("Session communication ancestry is invalid.");
    }
    const owner = resolvePersistedSessionStoreOwnerForKey(config, key);
    const parent = await read({
      agentId:
        parseAgentSessionKey(key)?.agentId ??
        (owner.kind === "none" ? child.agentId : owner.agentId),
      sessionKey: key,
      storePath: "",
      entry: undefined,
    });
    if (
      !(await matchesSessionCommunicationParent(
        parent,
        child.entry?.spawnedBy ? child.entry.parentSessionId : scheduledParent?.sessionId,
        assertCurrent,
      ))
    ) {
      throw new Error("The child's parent session lineage changed; re-spawn the child.");
    }
    chain.push(parent);
  }
  return chain;
}

async function matchesSessionCommunicationParent(
  parent: CommunicationEndpoint,
  expectedId: string | undefined,
  assertCurrent: () => void,
): Promise<boolean> {
  if (!parent.entry) {
    return false;
  }
  if (!expectedId || expectedId === parent.entry.sessionId) {
    return true;
  }
  if (isIncognitoSessionKey(parent.sessionKey)) {
    return false;
  }
  let sessionId: string | undefined = parent.entry.sessionId;
  for (let depth = 0; sessionId && depth < 32; depth++) {
    const [window] = await listSessionTranscriptInstancesInWorker(
      { agentId: parent.agentId, storePath: parent.storePath, projection: "list" },
      { sessionId, includeAllWindows: true },
    );
    assertCurrent();
    if (window?.sessionKey !== parent.sessionKey) {
      return false;
    }
    if (sessionId === expectedId) {
      return true;
    }
    sessionId = window.entry.previousSessionId;
  }
  return false;
}

export async function readSessionCommunicationEndpoint(params: {
  config: OpenClawConfig;
  endpoint: Pick<CommunicationEndpoint, "agentId" | "sessionKey" | "storePath">;
  assertCurrent: () => void;
}): Promise<CommunicationEndpoint> {
  const source = captureSessionActorStorageOwner(params.endpoint, {
    assertCurrent: params.assertCurrent,
    authorize() {},
  });
  if (source) {
    return {
      agentId: source.agentId,
      sessionKey: params.endpoint.sessionKey,
      storePath: source.path,
      entry: readCapturedSessionActorEntry(source, params.endpoint.sessionKey),
    };
  }
  const loaded = await resolveGatewaySessionStoreTargetInWorker({
    cfg: params.config,
    key: params.endpoint.sessionKey,
    agentId: params.endpoint.agentId,
    assertActive: params.assertCurrent,
    projection: "full",
  });
  return {
    agentId: loaded.agentId,
    sessionKey: loaded.canonicalKey,
    storePath: loaded.readSource?.path ?? loaded.storePath,
    entry: loaded.store[loaded.canonicalKey],
  };
}
