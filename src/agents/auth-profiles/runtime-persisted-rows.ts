import {
  matchesAgentDatabaseReadCandidatePath,
  type AgentDatabaseReadCandidate,
} from "../../infra/agent-database-readers.js";
import { freezeJsonSnapshot } from "../../shared/immutable-data.js";
import { prepareAuthProfileAuthorizationRefresh } from "./authorization-observation.js";
import { getRuntimeAuthProfileStoreMutationRevisionAtDatabasePath } from "./mutation-lineage.js";
import { readAuthProfileRowsReceipt } from "./persisted-rows-receipt.js";
import { buildPersistedAuthProfileSecretsStore } from "./persisted.js";
import { buildPersistedAuthProfileState } from "./state.js";
import type { AuthProfileRowRead, AuthProfileStore } from "./types.js";

type RowsReader = {
  identity?: string;
  read: () => Promise<AuthProfileRowRead>;
  assertCurrent: () => void;
};

type Entry = {
  identity: string | undefined;
  receipt: object;
  revision: number;
  rows?: AuthProfileRowRead;
  canonical: boolean;
};
const entries = new Map<string, Entry>();
const hasCurrentSource = (databasePath: string, entry: Entry) =>
  getRuntimeAuthProfileStoreMutationRevisionAtDatabasePath(databasePath) === entry.revision &&
  readAuthProfileRowsReceipt(databasePath) === entry.receipt;
export const runtimeAuthProfileRowsCache = {
  hasSource(databasePath: string): boolean {
    const entry = entries.get(databasePath);
    return Boolean(entry && hasCurrentSource(databasePath, entry));
  },
  recordSource(databasePath: string, identity: string, store: AuthProfileStore | null) {
    const entry = entries.get(databasePath);
    if (
      store &&
      entry?.canonical &&
      entry.rows &&
      entry.identity === identity &&
      hasCurrentSource(databasePath, entry)
    ) {
      return;
    }
    const source = store && structuredClone(store);
    entries.set(databasePath, {
      identity,
      receipt: readAuthProfileRowsReceipt(databasePath),
      revision: getRuntimeAuthProfileStoreMutationRevisionAtDatabasePath(databasePath),
      canonical: false,
      rows: source
        ? freezeJsonSnapshot({
            store: { status: "readable", raw: buildPersistedAuthProfileSecretsStore(source) },
            state: { status: "readable", raw: buildPersistedAuthProfileState(source) },
            cacheable: true,
          } satisfies AuthProfileRowRead)
        : undefined,
    });
  },
  invalidateRows(databasePath?: string) {
    for (const [pathname, entry] of entries) {
      if (databasePath === undefined || pathname === databasePath) {
        entry.rows = undefined;
      }
    }
  },
  clear(databasePath?: string) {
    if (databasePath === undefined) {
      entries.clear();
    } else {
      entries.delete(databasePath);
    }
  },
  retire(candidates: readonly AgentDatabaseReadCandidate[], retainedPaths?: ReadonlySet<string>) {
    for (const databasePath of entries.keys()) {
      if (
        !retainedPaths?.has(databasePath) &&
        candidates.some((candidate) =>
          matchesAgentDatabaseReadCandidatePath(candidate, databasePath),
        )
      ) {
        entries.delete(databasePath);
      }
    }
  },
  publishSnapshots(databasePaths: ReadonlySet<string>) {
    for (const databasePath of entries.keys()) {
      if (!databasePaths.has(databasePath)) {
        entries.delete(databasePath);
      }
    }
  },
  rebase(databasePath: string) {
    const entry = entries.get(databasePath);
    if (entry && readAuthProfileRowsReceipt(databasePath) === entry.receipt) {
      entry.revision = getRuntimeAuthProfileStoreMutationRevisionAtDatabasePath(databasePath);
    }
  },
  prepare(
    databasePath: string,
    reader: RowsReader,
    source: "runtime" | "canonical" = "runtime",
  ): RowsReader {
    return {
      assertCurrent: reader.assertCurrent,
      async read() {
        reader.assertCurrent();
        const revision = getRuntimeAuthProfileStoreMutationRevisionAtDatabasePath(databasePath);
        const entry = entries.get(databasePath);
        const receipt = readAuthProfileRowsReceipt(databasePath);
        if (
          entry?.identity === reader.identity &&
          entry?.revision === revision &&
          entry.receipt === receipt &&
          entry.rows &&
          (source !== "canonical" || entry.canonical)
        ) {
          return entry.rows;
        }
        if (entry) {
          entry.rows = undefined;
        }
        const applyAuthorization = prepareAuthProfileAuthorizationRefresh(databasePath);
        const rows = await reader.read();
        if (rows.store.status !== "unreadable" && rows.state.status !== "unreadable") {
          freezeJsonSnapshot(rows);
          entries.set(databasePath, {
            identity: reader.identity,
            receipt,
            revision,
            rows,
            canonical: true,
          });
          if (
            applyAuthorization &&
            rows.store.status === "readable" &&
            getRuntimeAuthProfileStoreMutationRevisionAtDatabasePath(databasePath) === revision &&
            readAuthProfileRowsReceipt(databasePath) === receipt
          ) {
            applyAuthorization(rows.store.raw);
          }
        }
        return rows;
      },
    };
  },
};
