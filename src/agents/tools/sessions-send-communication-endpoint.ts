import {
  captureSessionActorStorageOwner,
  readCapturedSessionActorEntry,
} from "../../config/sessions/session-actor-storage-binding.js";
import { listSessionTranscriptInstancesInWorker } from "../../config/sessions/session-history.js";
import { resolvePersistedSessionStoreOwnerForKey } from "../../config/sessions/session-store-owner.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveScheduledPrincipal } from "../../cron/execution-context.js";
import type { CronServiceContract } from "../../cron/service-contract.js";
import { resolveGatewaySessionStoreTargetInWorker } from "../../gateway/session-utils-store-worker.js";
import {
  isCronSessionKey,
  isIncognitoSessionKey,
  parseAgentSessionKey,
} from "../../routing/session-key.js";
import type { CommunicationEndpoint } from "../../sessions/communication-admission.js";
import {
  resolveSessionCommunicationPolicy,
  type SessionCommunicationMode,
} from "../../sessions/communication-policy.js";
import { parseCronRunScopeSuffix } from "../../sessions/session-key-utils.js";

export async function readSessionCommunicationLineage(
  endpoint: CommunicationEndpoint,
  read: (endpoint: CommunicationEndpoint) => Promise<CommunicationEndpoint>,
  assertCurrent: () => void,
  options: {
    config: OpenClawConfig;
    includeScheduled: boolean;
    cron?: Pick<CronServiceContract, "readJob">;
  },
): Promise<CommunicationEndpoint[]> {
  const root: CommunicationEndpoint = { ...endpoint, policyDefaults: undefined };
  const currentDefaults = resolveSessionCommunicationPolicy({ config: options.config });
  const explicitOnlyDefaults = { send: "always", receive: "always" } as const;
  const chain = [root];
  const visited = new Set([endpoint.sessionKey]);
  let child = root;
  let policyChild = root;
  let automationPolicy = false;
  const createdLimits: Array<{
    direction: "send" | "receive";
    mode: SessionCommunicationMode;
    setBy: string;
    creator: CommunicationEndpoint;
  }> = [];
  while (true) {
    if (options.includeScheduled && isCronSessionKey(child.sessionKey)) {
      automationPolicy = true;
      child.policyDefaults ??= currentDefaults;
    }
    const policy = child.entry?.cronRunContinuation?.scheduledToolPolicy;
    const spawner = child.entry?.spawnedBy
      ? { sessionKey: child.entry.spawnedBy, sessionId: child.entry.parentSessionId }
      : child.entry?.$creatorSession;
    let requiresParent = Boolean(spawner || child.entry?.scheduledMemoryParent);
    let linkedAgentId: string | undefined;
    let link =
      spawner ??
      (options.includeScheduled
        ? (child.entry?.scheduledMemoryParent ??
          (policy?.mode === "account"
            ? { sessionKey: policy.ownerSessionKey, sessionId: undefined }
            : undefined))
        : undefined);
    const scope = parseCronRunScopeSuffix(child.sessionKey);
    const jobId = /^cron:([^:]+)$/.exec(parseAgentSessionKey(child.sessionKey)?.rest ?? "")?.[1];
    if (options.includeScheduled && !link && jobId && options.cron) {
      const job = await options.cron.readJob(jobId);
      assertCurrent();
      const principal =
        job && resolveScheduledPrincipal(job, { trigger: "cron", agentId: child.agentId });
      if (principal && "parent" in principal && principal.parent.sessionKey !== child.sessionKey) {
        link = { sessionKey: principal.parent.sessionKey, sessionId: undefined };
        linkedAgentId = principal.parent.agentId;
        requiresParent = principal.kind === "parent";
      }
    }
    const key = link?.sessionKey;
    let base: CommunicationEndpoint | undefined;
    if (
      options.includeScheduled &&
      scope.runId &&
      scope.baseSessionKey &&
      scope.baseSessionKey !== key
    ) {
      base = chain.find(
        (item) => item.agentId === child.agentId && item.sessionKey === scope.baseSessionKey,
      );
      if (!base) {
        base = await read({
          agentId: child.agentId,
          sessionKey: scope.baseSessionKey,
          storePath: "",
          entry: undefined,
        });
        base.policyDefaults = explicitOnlyDefaults;
        chain.push(base);
      }
      child.policyDefaults = {
        send: base.entry?.communication?.send ? "always" : currentDefaults.send,
        receive: base.entry?.communication?.receive ? "always" : currentDefaults.receive,
      };
    }
    if (!key) {
      if (base) {
        child = base;
        continue;
      }
      break;
    }
    if (visited.size >= 32 || visited.has(key)) {
      throw new Error("Session communication ancestry is invalid.");
    }
    visited.add(key);
    const owner = resolvePersistedSessionStoreOwnerForKey(options.config, key);
    const agentId =
      parseAgentSessionKey(key)?.agentId ??
      (owner.kind === "none" ? (linkedAgentId ?? child.agentId) : owner.agentId);
    const parent =
      chain.find((item) => item.agentId === agentId && item.sessionKey === key) ??
      (await read({
        agentId,
        sessionKey: key,
        storePath: "",
        entry: undefined,
      }));
    if (!parent.entry && !requiresParent) {
      break;
    }
    if (!(await matchesSessionCommunicationParent(parent, link?.sessionId, assertCurrent))) {
      throw new Error(
        `Session ${endpoint.sessionKey} cannot exchange messages: a session it was created from was deleted or replaced. Sessions created from this one have the same limit. To continue, the user can start a new session, or create one from a session that can still exchange messages.`,
      );
    }
    if (options.includeScheduled && (policyChild !== child || scope.runId || !spawner)) {
      policyChild.policyDefaults = explicitOnlyDefaults;
    }
    if (child.entry?.$creatorSession && !child.entry.spawnedBy) {
      child.policyDefaults = explicitOnlyDefaults;
      const { communication: own, $creatorSession: creator } = child.entry;
      for (const direction of ["send", "receive"] as const) {
        const mode = own?.[direction] ? undefined : creator.communication?.[direction];
        if (mode) {
          const setBy = creator.communicationSetBy?.[direction] ?? creator.sessionKey;
          createdLimits.push({ direction, mode, setBy, creator: parent });
        }
      }
    }
    if (automationPolicy) {
      parent.policyDefaults = currentDefaults;
    }
    if (
      !chain.some(
        (item) => item.agentId === parent.agentId && item.sessionKey === parent.sessionKey,
      )
    ) {
      chain.push(parent);
    }
    child = parent;
    policyChild = parent;
  }
  for (const { direction, mode, setBy, creator } of createdLimits) {
    const holder = chain.find((item) => item.sessionKey === setBy) ?? creator;
    const known = holder.createdPolicy?.[direction];
    if (known !== "never" && (known !== "ask" || mode === "never")) {
      holder.createdPolicy = { ...holder.createdPolicy, [direction]: mode };
    }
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
