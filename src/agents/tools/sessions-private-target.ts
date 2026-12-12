import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  isPrivateSessionHiddenFrom,
  type PrivateLineageEntry,
} from "../../config/sessions/private-session.js";
import {
  readSessionEntriesFromStoreInWorker,
  readSessionEntryReadOnlyInWorker,
} from "../../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";

export async function isPrivateSessionHiddenFromRequester(params: {
  cfg: OpenClawConfig;
  targetKey: string;
  requesterKey: string;
  fallbackAgentId?: string;
  targetEntry?: PrivateLineageEntry;
}): Promise<boolean> {
  const { cfg, targetKey, targetEntry, fallbackAgentId } = params;
  const reads = new Map<string, Promise<PrivateLineageEntry | undefined>>();
  const readEntry = (sessionKey: string) => {
    if (sessionKey === targetKey && targetEntry) {
      return Promise.resolve(targetEntry);
    }
    let read = reads.get(sessionKey);
    if (!read) {
      const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? fallbackAgentId;
      read = agentId
        ? readSessionEntryReadOnlyInWorker({
            agentId,
            sessionKey,
            storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId }),
          })
        : Promise.resolve(undefined);
      reads.set(sessionKey, read);
    }
    return read;
  };
  return await isPrivateSessionHiddenFrom({
    targetKey,
    requesterKey: params.requesterKey,
    readEntry,
  });
}

export async function readPrivateLineageEntries(
  cfg: OpenClawConfig,
  sessionKeys: readonly string[],
  fallbackAgentId: string,
): Promise<Map<string, PrivateLineageEntry>> {
  const keysByAgent = new Map<string, string[]>();
  for (const sessionKey of sessionKeys) {
    const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? fallbackAgentId;
    keysByAgent.set(agentId, [...(keysByAgent.get(agentId) ?? []), sessionKey]);
  }
  const entries = new Map<string, PrivateLineageEntry>();
  await Promise.all(
    [...keysByAgent].map(async ([agentId, keys]) => {
      const read = await readSessionEntriesFromStoreInWorker({
        agentId,
        storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId }),
        sessionKeys: keys,
        projection: "sharing",
        snapshotFields: [],
      });
      for (const { sessionKey, entry } of read.entries) {
        entries.set(sessionKey, entry);
      }
    }),
  );
  return entries;
}

export async function readSessionPrivateFact(
  cfg: OpenClawConfig,
  sessionKey: string | undefined,
  fallbackAgentId?: string,
): Promise<boolean> {
  const agentId = sessionKey
    ? (parseAgentSessionKey(sessionKey)?.agentId ?? fallbackAgentId)
    : undefined;
  if (!sessionKey || !agentId) {
    return false;
  }
  const entry = await readSessionEntryReadOnlyInWorker({
    agentId,
    sessionKey,
    storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId }),
  });
  return entry?.privateSession === true;
}
