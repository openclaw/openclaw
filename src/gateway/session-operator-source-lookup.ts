import {
  readSessionEntryReadOnlyInWorker,
  readSessionEntrySummariesInWorker,
} from "../config/sessions/session-entry-read-runtime.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import type { OperatorRunRecoverySnapshot } from "./operator-run-recovery-source.codec.js";

async function readProfileSource(
  agentId: string,
  sessionKey: string,
  profileId: string,
): Promise<OperatorRunRecoverySnapshot | undefined> {
  const entry = await readSessionEntryReadOnlyInWorker({ agentId, sessionKey }).catch(
    () => undefined,
  );
  const snapshot = entry?.operatorSources?.[profileId];
  return snapshot?.profileId === profileId ? snapshot : undefined;
}

/**
 * The access a person last signed in with on this agent, as recorded by their own authenticated
 * chat turns. The named sessions are checked first, then the agent's most recently updated.
 */
export async function findRecordedProfileSource(params: {
  agentId: string;
  profileId: string;
  sessionKeys: readonly (string | undefined)[];
}): Promise<OperatorRunRecoverySnapshot | undefined> {
  const checked = new Set<string>();
  for (const sessionKey of params.sessionKeys) {
    if (!sessionKey || checked.has(sessionKey)) {
      continue;
    }
    checked.add(sessionKey);
    const source = await readProfileSource(params.agentId, sessionKey, params.profileId);
    if (source) {
      return source;
    }
  }
  const recent = (
    await readSessionEntrySummariesInWorker({
      agentId: params.agentId,
      storePath: resolveOpenClawAgentSqlitePath({ agentId: params.agentId }),
    })
  )
    .filter(({ sessionKey }) => !checked.has(sessionKey))
    .toSorted((a, b) => (b.entry.updatedAt ?? 0) - (a.entry.updatedAt ?? 0));
  for (const { sessionKey } of recent) {
    const source = await readProfileSource(params.agentId, sessionKey, params.profileId);
    if (source) {
      return source;
    }
  }
  return undefined;
}
