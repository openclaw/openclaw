import { AsyncLocalStorage } from "node:async_hooks";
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

const batchPhysicalSources = resolveGlobalSingleton(
  Symbol.for("openclaw.controlUiSessionPrSourceBatch"),
  () => new AsyncLocalStorage<Map<string, ActivePhysicalSource>>(),
);

export function withControlUiSessionPrSourceBatch<T>(operation: () => T): T {
  return batchPhysicalSources.run(new Map<string, ActivePhysicalSource>(), operation);
}

function retirePhysicalSource(
  batch: Map<string, ActivePhysicalSource> | undefined,
  lease: ActivePhysicalSource,
): void {
  lease.active = false;
  if (batch?.get(lease.key) === lease) {
    batch.delete(lease.key);
  }
}

function releasePhysicalSource(
  batch: Map<string, ActivePhysicalSource> | undefined,
  lease: ActivePhysicalSource,
): void {
  lease.refCount -= 1;
  if (lease.refCount > 0 || lease.released) {
    return;
  }
  lease.released = true;
  retirePhysicalSource(batch, lease);
  for (const release of lease.unregister.toReversed()) {
    release();
  }
}

function acquirePhysicalSource(
  batch: Map<string, ActivePhysicalSource> | undefined,
  target: { agentId: string; path: string },
): ActivePhysicalSource {
  const key = JSON.stringify([target.agentId, target.path]);
  const existing = batch?.get(key);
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
            retirePhysicalSource(batch, lease);
          },
          close: () => {
            retirePhysicalSource(batch, lease);
          },
        }),
      );
    }
  } catch (error) {
    releasePhysicalSource(batch, lease);
    throw error;
  }
  batch?.set(key, lease);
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
  const batch = batchPhysicalSources.getStore();
  const lease = acquirePhysicalSource(batch, target);
  let callerActive = true;
  try {
    const assertCurrent = () => {
      if (!callerActive || !lease.active) {
        throw changed();
      }
    };
    return await operation(assertCurrent, lease.sourceIdentity);
  } finally {
    callerActive = false;
    releasePhysicalSource(batch, lease);
  }
}
