import { resolveSessionKeyBySessionIdAsync } from "../../config/sessions/session-accessor.transcript-target.js";
import {
  captureSessionActorStorageOwner,
  readCapturedSessionActorEntry,
} from "../../config/sessions/session-actor-storage-binding.js";
import {
  sessionEntryMatchesScopedAccess,
  sessionEntryViewPrecondition,
} from "../../config/sessions/session-entry-view.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveGatewaySessionStoreTargetInWorker } from "../../gateway/session-utils-store-worker.js";
import type { GatewaySessionStoreTargetWithStore } from "../../gateway/session-utils-store.types.js";
import { isIncognitoSessionKey, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import {
  isCronSessionKey,
  isCronRunSessionKey,
  parseCronRunScopeSuffix,
} from "../../sessions/session-key-utils.js";
import { withSubagentSessionSource } from "../subagents/spawn/subagent-session-source.js";
import type { SessionsSendToolOptions } from "./sessions-send-tool.types.js";

export function withSessionsSendRequesterSource<T>(
  opts: SessionsSendToolOptions | undefined,
  consume: () => Promise<T>,
): Promise<T> {
  return opts?.agentSessionKey && isIncognitoSessionKey(opts.agentSessionKey)
    ? withSubagentSessionSource(
        {
          agentId: opts.agentId ?? resolveAgentIdFromSessionKey(opts.agentSessionKey),
          sessionKey: opts.agentSessionKey,
        },
        consume,
      )
    : consume();
}

export async function resolveCronTranscriptKey(
  target: GatewaySessionStoreTargetWithStore,
  requesterSessionKey: string | undefined,
) {
  const { agentId, canonicalKey, storePath } = target;
  const sessionId = target.store[canonicalKey]?.sessionId;
  if (!sessionId || !isCronSessionKey(canonicalKey) || isCronRunSessionKey(canonicalKey)) {
    return undefined;
  }
  const ownerKey = await resolveSessionKeyBySessionIdAsync({ agentId, storePath, sessionId });
  const { baseSessionKey, runId } = parseCronRunScopeSuffix(ownerKey);
  return runId && baseSessionKey === canonicalKey && ownerKey !== requesterSessionKey
    ? ownerKey
    : undefined;
}

/** Incognito requesters read the selected memory owner; durable targets use the worker. */
export function createSessionsSendSessionReaders(cfg: OpenClawConfig) {
  const readTarget = (key: string, agentId: string) =>
    resolveGatewaySessionStoreTargetInWorker({
      cfg,
      key,
      agentId,
      projection: "full",
    });
  return {
    readTarget,
    readRequester: async (
      sessionKey: string,
      agentId: string,
    ): Promise<GatewaySessionStoreTargetWithStore | undefined> => {
      const source = captureSessionActorStorageOwner(
        { agentId, sessionKey },
        { assertCurrent() {}, authorize() {} },
      );
      if (!source) {
        return readTarget(sessionKey, agentId);
      }
      const entry = readCapturedSessionActorEntry(source, sessionKey);
      if (!entry) {
        return undefined;
      }
      return {
        agentId,
        canonicalKey: sessionKey,
        storeKeys: [sessionKey],
        storePath: source.path,
        store: { [sessionKey]: entry },
      };
    },
  };
}

export function automationJobEndpoint(job: GatewaySessionStoreTargetWithStore) {
  return {
    agentId: job.agentId,
    sessionKey: job.canonicalKey,
    storePath: job.readSource?.path ?? job.storePath,
    entry: job.store[job.canonicalKey],
  };
}

export function matchesAutomationRun(
  run: GatewaySessionStoreTargetWithStore,
  runKey: string,
  job: ReturnType<typeof automationJobEndpoint>,
) {
  const entry = run.store[run.canonicalKey];
  return Boolean(
    entry &&
    job.entry?.sessionId &&
    job.entry.archivedAt === undefined &&
    run.agentId === job.agentId &&
    run.canonicalKey === runKey &&
    (run.readSource?.path ?? run.storePath) === job.storePath &&
    sessionEntryMatchesScopedAccess(
      { sessionId: entry.sessionId, archived: entry.archivedAt !== undefined },
      sessionEntryViewPrecondition(job.entry),
    ),
  );
}
