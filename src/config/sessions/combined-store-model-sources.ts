import { selectStoredSessionLineage } from "../../gateway/session-store-key.js";
import type { GatewaySessionModelSource } from "../../gateway/session-utils-contracts.js";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { readAgentDatabaseReadAdmissionRefusal } from "../../state/agent-database-admission.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { storeTargetKey } from "./combined-store-paths.js";
import type { SessionStoreTarget } from "./targets.js";
import type { SessionEntry } from "./types.js";

export type GatewayStoredSessionTarget = GatewaySessionModelSource & {
  agentId: string;
  storeKey?: string;
  storeTarget: SessionStoreTarget;
  resolveSourceKey: (key: string) => string;
};

export type GatewayStoredSessionTargets = ReadonlyMap<string, GatewayStoredSessionTarget>;

export type GatewaySessionLineageReader = {
  readStored: (agentId: string, key: string) => SessionEntry | undefined;
  readAlias: (key: string, agentId: string) => SessionEntry | undefined;
};

export function createSessionModelSources(
  cfg: OpenClawConfig,
  diagnostics: string[],
  preparedAgentIds: ReadonlySet<string> | undefined,
  readQualifiedParent: GatewaySessionLineageReader | undefined,
  isExcludedOwner: (agentId: string, storePath: string) => boolean,
) {
  const physicalStores = new Map<
    string,
    {
      entries: Record<string, SessionEntry>;
      readers: Map<
        string,
        Pick<GatewayStoredSessionTarget, "readSourceEntry" | "resolveSourceKey">
      >;
    }
  >();
  const logicalEntries = new Map<string, SessionEntry | undefined>();
  const logicalKey = (agentId: string, key: string) => `${normalizeAgentId(agentId)}\0${key}`;
  return {
    prepareStore(target: SessionStoreTarget) {
      const physicalKey = storeTargetKey(target);
      let physical = physicalStores.get(physicalKey);
      if (!physical) {
        physical = { entries: {}, readers: new Map() };
        physicalStores.set(physicalKey, physical);
      }
      const { entries: store, readers } = physical;
      return (logicalAgentId: string, storedKey: string, entry: SessionEntry) => {
        store[storedKey] = entry;
        const identity = logicalKey(logicalAgentId, storedKey);
        if (!logicalEntries.has(identity)) {
          logicalEntries.set(identity, entry);
        }
        const readerKey = logicalAgentId;
        let read = readers.get(readerKey);
        if (!read) {
          const selectedParents = new Map<
            string,
            { key: string; value: SessionEntry | undefined }
          >();
          const select = (parentKey: string) => {
            if (parentKey === "global" || parentKey === "unknown") {
              return { key: parentKey, value: store[parentKey] };
            }
            const parsed = parseAgentSessionKey(parentKey);
            const agentId = normalizeAgentId(parsed?.agentId ?? logicalAgentId);
            if (isExcludedOwner(agentId, target.storePath)) {
              return { key: parentKey, value: undefined };
            }
            const refusal = readAgentDatabaseReadAdmissionRefusal(agentId);
            if (refusal) {
              const message = `${refusal.reason}\n${refusal.repairHint}`;
              if (!diagnostics.includes(message)) {
                diagnostics.push(message);
              }
              return { key: parentKey, value: undefined };
            }
            const captured = selectedParents.get(parentKey);
            if (captured) {
              return captured;
            }
            const selected = selectStoredSessionLineage({
              cfg,
              agentId,
              sessionKey: parentKey,
              read(owner, key) {
                const parentIdentity = logicalKey(owner, key);
                if (
                  parsed &&
                  preparedAgentIds &&
                  !preparedAgentIds.has(owner) &&
                  !logicalEntries.has(parentIdentity)
                ) {
                  logicalEntries.set(parentIdentity, readQualifiedParent?.readStored(owner, key));
                }
                return logicalEntries.get(parentIdentity);
              },
              readAlias(owner, key) {
                return parsed && preparedAgentIds && !preparedAgentIds.has(owner)
                  ? readQualifiedParent?.readAlias(parentKey, logicalAgentId)
                  : logicalEntries.get(logicalKey(owner, key));
              },
            });
            selectedParents.set(parentKey, selected);
            return selected;
          };
          read = {
            readSourceEntry: (key) => select(key).value,
            resolveSourceKey: (key) => select(key).key,
          };
          readers.set(readerKey, read);
        }
        return read;
      };
    },
    remove(target: GatewayStoredSessionTarget, key: string) {
      const store = physicalStores.get(storeTargetKey(target.storeTarget));
      if (store) {
        delete store.entries[key];
      }
      logicalEntries.delete(logicalKey(target.agentId, key));
    },
  };
}
