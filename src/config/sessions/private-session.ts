import { canonicalizeMainSessionAlias, resolveAgentMainSessionKey } from "./main-session.js";
import type { SessionEntry, SessionScope } from "./types.js";

export type PrivateLineageEntry = Pick<
  SessionEntry,
  "privateSession" | "spawnedBy" | "parentSessionKey" | "$creatorSession"
>;

const MAX_LINEAGE_HOPS = 16;

export function isPrivateOrIncognitoEntry(
  entry: Pick<SessionEntry, "incognito" | "privateSession"> | undefined,
): boolean {
  return entry?.incognito === true || entry?.privateSession === true;
}

export function markPrivateSessionEntry(entry: SessionEntry, sessionKey: string): SessionEntry {
  return { ...entry, privateSession: true, heartbeatIsolatedBaseSessionKey: sessionKey };
}

export function isIsolatedHeartbeatEntry(
  entry: Pick<SessionEntry, "heartbeatIsolatedBaseSessionKey" | "privateSession"> | undefined,
): boolean {
  return entry?.privateSession !== true && Boolean(entry?.heartbeatIsolatedBaseSessionKey?.trim());
}

function lineageParent(entry: PrivateLineageEntry | undefined): string | undefined {
  return entry?.parentSessionKey ?? entry?.spawnedBy ?? entry?.$creatorSession?.sessionKey;
}

function* lineageSteps(startKey: string, ancestorKey: string) {
  const seen = new Set([startKey]);
  let key = startKey;
  for (let hop = 0; hop < MAX_LINEAGE_HOPS; hop += 1) {
    const entry: PrivateLineageEntry | undefined = yield key;
    const parent = lineageParent(entry);
    if (!parent || seen.has(parent)) {
      return false;
    }
    if (parent === ancestorKey) {
      return true;
    }
    seen.add(parent);
    key = parent;
  }
  return false;
}

function inLineageSync(
  startKey: string,
  ancestorKey: string,
  readEntry: (key: string) => PrivateLineageEntry | undefined,
): boolean {
  const steps = lineageSteps(startKey, ancestorKey);
  let step = steps.next();
  while (!step.done) {
    step = steps.next(readEntry(step.value));
  }
  return step.value;
}

async function inLineage(
  startKey: string,
  ancestorKey: string,
  readEntry: (key: string) => Promise<PrivateLineageEntry | undefined>,
): Promise<boolean> {
  const steps = lineageSteps(startKey, ancestorKey);
  let step = steps.next();
  while (!step.done) {
    step = steps.next(await readEntry(step.value));
  }
  return step.value;
}

export function isPrivateSessionHiddenFromSync(params: {
  targetKey: string;
  requesterKey: string;
  readEntry: (key: string) => PrivateLineageEntry | undefined;
}): boolean {
  const { targetKey, requesterKey, readEntry } = params;
  if (targetKey === requesterKey || readEntry(targetKey)?.privateSession !== true) {
    return false;
  }
  return !(
    inLineageSync(targetKey, requesterKey, readEntry) ||
    inLineageSync(requesterKey, targetKey, readEntry)
  );
}

export async function isPrivateSessionHiddenFrom(params: {
  targetKey: string;
  requesterKey: string;
  readEntry: (key: string) => Promise<PrivateLineageEntry | undefined>;
}): Promise<boolean> {
  const { targetKey, requesterKey, readEntry } = params;
  if (targetKey === requesterKey || (await readEntry(targetKey))?.privateSession !== true) {
    return false;
  }
  return !(
    (await inLineage(targetKey, requesterKey, readEntry)) ||
    (await inLineage(requesterKey, targetKey, readEntry))
  );
}

export function isSharedMainDmSession(params: {
  cfg: { session?: { dmScope?: string; mainKey?: string; scope?: SessionScope } };
  agentId: string;
  sessionKey?: string;
}): boolean {
  const { cfg, agentId } = params;
  const sessionKey = params.sessionKey?.trim().toLowerCase();
  if (!sessionKey) {
    return cfg.session?.scope === "global" || (cfg.session?.dmScope ?? "main") === "main";
  }
  const canonicalKey = canonicalizeMainSessionAlias({ cfg, agentId, sessionKey });
  return canonicalKey === "global" || canonicalKey === resolveAgentMainSessionKey({ cfg, agentId });
}
