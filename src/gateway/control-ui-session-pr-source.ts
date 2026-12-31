import path from "node:path";
import {
  captureSessionActorStorageOwner,
  getSessionActorStorageBinding,
} from "../config/sessions/session-actor-storage-binding.js";
import { readDatabasePathIdentitySync } from "../infra/sqlite-worker-identity.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { registerOpenClawAgentDatabaseSyncResource } from "../state/openclaw-agent-db-resources.js";
import { isIncognitoOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";

type ActivePhysicalSource = {
  readonly key: string;
  readonly sourceIdentity: string;
  active: boolean;
  refCount: number;
  released: boolean;
  readonly unregister: Array<() => void>;
};

const activePhysicalSources = resolveGlobalSingleton(
  Symbol.for("openclaw.controlUiSessionPrActiveSources"),
  () => new Map<string, ActivePhysicalSource>(),
);

function retirePhysicalSource(lease: ActivePhysicalSource): void {
  lease.active = false;
  if (activePhysicalSources.get(lease.key) === lease) {
    activePhysicalSources.delete(lease.key);
  }
}

function releasePhysicalSource(lease: ActivePhysicalSource): void {
  lease.refCount -= 1;
  if (lease.refCount > 0 || lease.released) {
    return;
  }
  lease.released = true;
  retirePhysicalSource(lease);
  for (const release of lease.unregister.toReversed()) {
    release();
  }
}

function acquirePhysicalSource(target: { agentId: string; path: string }): ActivePhysicalSource {
  const key = JSON.stringify([target.agentId, target.path]);
  const existing = activePhysicalSources.get(key);
  if (existing?.active) {
    existing.refCount += 1;
    return existing;
  }
  const identity = readDatabasePathIdentitySync(target.path);
  if (!identity.key.startsWith("file:")) {
    throw new Error("Session PR source changed or closed. Retry the request.");
  }
  const lease: ActivePhysicalSource = {
    key,
    sourceIdentity: identity.key,
    active: true,
    refCount: 1,
    released: false,
    unregister: [],
  };
  const paths = [...new Set([target.path, identity.canonicalPath])];
  try {
    for (const pathname of paths) {
      lease.unregister.push(
        registerOpenClawAgentDatabaseSyncResource({
          agentId: target.agentId,
          path: pathname,
          revoke: () => {
            retirePhysicalSource(lease);
          },
          close: () => {
            retirePhysicalSource(lease);
          },
        }),
      );
    }
  } catch (error) {
    releasePhysicalSource(lease);
    throw error;
  }
  activePhysicalSources.set(key, lease);
  return lease;
}

export async function withControlUiSessionPrSource<T>(
  source: { agentId: string; path: string },
  operation: (assertCurrent: () => void, sourceIdentity: string) => Promise<T>,
): Promise<T> {
  const target = { agentId: normalizeAgentId(source.agentId), path: path.resolve(source.path) };
  const selected = getSessionActorStorageBinding({
    agentId: target.agentId,
    storePath: target.path,
  });
  if (selected) {
    const assertCurrent = () => {
      selected.authority.assertCurrent();
      selected.actor.assertReadable();
    };
    return operation(assertCurrent, JSON.stringify(selected.actor.target.database));
  }
  const changed = () => new Error("Session PR source changed or closed. Retry the request.");
  if (isIncognitoOpenClawAgentSqlitePath(target.path, target)) {
    let active = true;
    try {
      const assertActive = () => {
        if (!active) {
          throw changed();
        }
      };
      const captured = captureSessionActorStorageOwner(
        { agentId: target.agentId, storePath: target.path },
        { assertCurrent: assertActive, authorize: assertActive },
      );
      const owner = captured?.owner;
      if (!captured || !owner) {
        throw changed();
      }
      const assertCurrent = () => {
        captured.authority.assertCurrent();
        owner.assertCurrent();
      };
      assertCurrent();
      return await operation(assertCurrent, JSON.stringify(owner.identity));
    } finally {
      active = false;
    }
  }
  const lease = acquirePhysicalSource(target);
  try {
    const assertCurrent = () => {
      if (!lease.active) {
        throw changed();
      }
    };
    return await operation(assertCurrent, lease.sourceIdentity);
  } finally {
    releasePhysicalSource(lease);
  }
}
