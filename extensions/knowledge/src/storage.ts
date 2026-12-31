import { runSqliteReadSnapshotSync } from "openclaw/plugin-sdk/sqlite-worker-runtime";
import type { Static } from "typebox";
import { Check } from "typebox/value";
import type { VaultAccess } from "./access.js";
import type { TimelineInput, DayInput, SinceInput, LastSeenInput } from "./chronicle-contract.js";
import {
  chronicle,
  chronicleDay,
  chronicleLastSeen,
  chronicleSince,
  type ChronicleSource,
} from "./chronicle.js";
import type { ConnectionsInput } from "./connections-contract.js";
import { connections } from "./connections.js";
import { EvidenceReadInput } from "./evidence-read-contract.js";
import { VerifyInput, type VerifyOutput } from "./ingestion-contract.js";
import { buildGateEntries, buildMemoryIndex } from "./memory-index.js";
import { PublicationFiles } from "./publication-files.js";
import { GateCandidatesInput } from "./recall-gate.js";
import { keywordCandidates } from "./recall-keyword.js";
import { recentActivity } from "./recent-activity.js";
import { readRecentIndex } from "./recent-index.js";
import type { RecentInput } from "./recent.js";
import { withinBudget } from "./response-budget.js";
import type { SearchInput, LookupInput } from "./retrieval-contract.js";
import {
  keywordSearch,
  verifyKeywordIndex,
  exactLookup,
  withdrawnIds,
  eligible,
} from "./retrieval.js";
import { ScribeCheckpointInput } from "./scribe-checkpoint-contract.js";
import { scribeCheckpoint } from "./scribe-checkpoints.worker.js";
import {
  appendActivity,
  sessionActivity,
  returnedRecords,
  type ActivityInput,
} from "./session-activity.js";
import { StorageConversations } from "./storage-conversations.js";
import { scopeKey } from "./storage-types.js";
import { verifyRecords } from "./verification.js";

const GATE_INDEX_MAX_ENTRIES = 2_000;

export class KnowledgeStorage extends StorageConversations {
  async trackRead<T>(
    access: VaultAccess,
    operation: string,
    read: () => T | Promise<T>,
  ): Promise<T> {
    const result = await read();
    if (
      access.activity &&
      [
        "search",
        "lookup",
        "records",
        "record",
        "evidenceRead",
        "connections",
        "timeline",
        "chronicleDay",
        "chronicleSince",
        "chronicleLastSeen",
      ].includes(operation)
    ) {
      const records = returnedRecords(result);
      access.assertCurrent();
      try {
        this.store.withDatabase((db) =>
          appendActivity(
            db,
            scopeKey(access.scope),
            access.agentId,
            access.activity!,
            "read",
            records,
          ),
        );
      } catch {}
    }
    access.assertCurrent();
    return result;
  }
  async sessionActivity(input: ActivityInput, access: VaultAccess) {
    return this.run(access, async (vault) => {
      const data = await vault.scan();
      access.assertCurrent();
      return this.store.withDatabase((db) =>
        sessionActivity(
          db,
          scopeKey(access.scope),
          access.agentId,
          eligible(data, withdrawnIds(db, this.retrievalBinding(access)), false),
          input,
        ),
      );
    });
  }
  async scribeCheckpoint(input: Static<typeof ScribeCheckpointInput>, access: VaultAccess) {
    if (!Check(ScribeCheckpointInput, input) || access.scope.visibility !== "private") {
      throw new Error("Scribe progress is kept only in the agent's private store.");
    }
    this.assertReadable();
    return this.run(access, async () => {
      access.assertCurrent();
      return this.store.withDatabase((db) =>
        scribeCheckpoint(db, { scope: scopeKey(access.scope), agentId: access.agentId }, input),
      );
    });
  }
  async evidenceRead(input: EvidenceReadInput, access: VaultAccess) {
    if (!Check(EvidenceReadInput, input)) {
      throw new Error("Invalid evidence passage input.");
    }
    return this.run(access, async (vault) => {
      await vault.scan();
      const withdrawn = this.store.withDatabase((db) =>
        withdrawnIds(db, this.retrievalBinding(access)),
      );
      return vault.evidenceRead(input, withdrawn);
    });
  }
  async search(
    input: SearchInput,
    access: VaultAccess,
    minScore?: number,
    includeMatchOffset = false,
  ) {
    return this.run(access, async (vault) => {
      const data = await vault.scan();
      access.assertCurrent();
      const result = this.store.withDatabase((db) =>
        keywordSearch(
          db,
          data,
          input,
          this.retrievalBinding(access),
          this.config.vaultId,
          withdrawnIds(db, this.retrievalBinding(access)),
          minScore,
          includeMatchOffset,
        ),
      );
      // Historical searches also include records outside their validity period.
      if ((input.lifecycle ?? "active") === "active" && result.hits.length && data.ontology) {
        result.writeFences = {
          expectedVaultId: this.config.vaultId,
          expectedOntologyFingerprint: data.ontology.fingerprint,
        };
      }
      return result;
    });
  }
  async verify(input: VerifyInput, access: VaultAccess): Promise<VerifyOutput> {
    if (!Check(VerifyInput, input)) {
      throw new Error("Invalid verification input.");
    }
    return this.run(access, async (vault) => {
      const data = await vault.scan();
      const result = this.store.withDatabase((db) => {
        const binding = this.retrievalBinding(access);
        const indexed = verifyKeywordIndex(
          db,
          data,
          binding,
          this.config.vaultId,
          withdrawnIds(db, binding),
        );
        return verifyRecords(data, input, indexed);
      });
      access.assertCurrent();
      return result;
    });
  }
  async lookup(input: LookupInput, access: VaultAccess) {
    return this.run(access, async (vault) => {
      const data = await vault.scan();
      access.assertCurrent();
      return this.store.withDatabase((db) =>
        exactLookup(data, input, withdrawnIds(db, this.retrievalBinding(access))),
      );
    });
  }
  async connections(input: Static<typeof ConnectionsInput>, access: VaultAccess) {
    return this.run(access, async (vault) => {
      const data = await vault.scan();
      access.assertCurrent();
      return this.store.withDatabase((db) =>
        connections(data, input, withdrawnIds(db, this.retrievalBinding(access))),
      );
    });
  }
  async memoryCandidates(input: { limit: number }, access: VaultAccess) {
    return this.run(access, async (vault) => {
      const data = await vault.scan();
      const records = this.store
        .withDatabase((db) =>
          eligible(data, withdrawnIds(db, this.retrievalBinding(access)), false),
        )
        .filter((record) => record.lifecycle === "active")
        .flatMap((record) => {
          const recall = data.recall.get(record.id);
          if (!recall?.triggers?.length) {
            return [];
          }
          return [
            {
              id: record.id,
              title: record.title,
              path: record.path,
              revision: record.revision,
              hash: record.hash,
              recall,
            },
          ];
        })
        .toSorted(
          (a, b) =>
            (b.recall.importance ?? 0) - (a.recall.importance ?? 0) ||
            (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        );
      const result = {
        records: records.slice(0, input.limit),
        complete: data.issues.length === 0 && records.length <= input.limit,
      };
      while (!withinBudget(result) && result.records.length) {
        result.records.pop();
        result.complete = false;
      }
      access.assertCurrent();
      return result;
    });
  }
  async memoryIndex(input: { asOf: number }, access: VaultAccess) {
    if (!Number.isFinite(input.asOf)) {
      throw new Error("Invalid memory index cutoff.");
    }
    access.assertCurrent();
    const omittedHistoricalIds = new Set<string>();
    const recent = this.recentIndex(input.asOf, access, omittedHistoricalIds);
    if (recent !== undefined) {
      access.assertCurrent();
      return { text: recent };
    }
    return this.run(access, async (vault) => {
      const data = await vault.scan();
      const records = this.store.withDatabase((db) =>
        eligible(data, withdrawnIds(db, this.retrievalBinding(access)), false),
      );
      access.assertCurrent();
      const visible = omittedHistoricalIds.size
        ? records.filter((record) => !omittedHistoricalIds.has(record.id))
        : records;
      return { text: buildMemoryIndex(visible, input.asOf) };
    });
  }
  private recentIndex(
    asOf: number,
    access: VaultAccess,
    omittedHistoricalIds: Set<string>,
  ): string | undefined {
    if (!this.config.writesEnabled) {
      return undefined;
    }
    try {
      return this.store.withDatabase((db) =>
        runSqliteReadSnapshotSync(db, () => {
          const files = new PublicationFiles(this.config.root);
          this.identity(db, files);
          return this.assertPublishedReadable(db)
            ? undefined
            : readRecentIndex(
                db,
                files,
                access.scope,
                this.retrievalBinding(access),
                asOf,
                omittedHistoricalIds,
              );
        }),
      );
    } catch {
      return undefined;
    }
  }
  async gateIndex(access: VaultAccess) {
    return this.run(access, async (vault) => {
      const data = await vault.scan();
      const records = this.store.withDatabase((db) =>
        eligible(data, withdrawnIds(db, this.retrievalBinding(access)), false),
      );
      access.assertCurrent();
      return { entries: buildGateEntries(records, Date.now()).slice(0, GATE_INDEX_MAX_ENTRIES) };
    });
  }
  async gateCandidates(input: GateCandidatesInput, access: VaultAccess) {
    if (!Check(GateCandidatesInput, input)) {
      throw new Error("Invalid recall gate candidate input.");
    }
    return this.run(access, async (vault) => {
      const data = await vault.scan();
      const records = this.store.withDatabase((db) =>
        eligible(data, withdrawnIds(db, this.retrievalBinding(access)), false),
      );
      const bodies = new Map(records.map((record) => [record.id, record.body]));
      const pages = buildGateEntries(records, Date.now()).map((entry) => ({
        entry,
        body: bodies.get(entry.id) ?? "",
      }));
      const { message, limit, ...excerpts } = input;
      const entries = keywordCandidates(message, pages, limit, excerpts);
      access.assertCurrent();
      return { offered: pages.length, entries };
    });
  }
  private withChronicle<O>(access: VaultAccess, query: (source: ChronicleSource) => O) {
    return this.run(access, async (vault) => {
      const data = await vault.scan();
      access.assertCurrent();
      const binding = this.retrievalBinding(access);
      const result = this.store.withDatabase((db) =>
        query({ db, data, binding, withdrawn: withdrawnIds(db, binding) }),
      );
      access.assertCurrent();
      return result;
    });
  }
  timeline(input: TimelineInput, access: VaultAccess) {
    return this.withChronicle(access, (source) => chronicle(input, source));
  }
  chronicleDay(input: DayInput, access: VaultAccess) {
    return this.withChronicle(access, (source) => chronicleDay(input, source));
  }
  chronicleSince(input: SinceInput, access: VaultAccess) {
    return this.withChronicle(access, (source) => chronicleSince(input, source));
  }
  chronicleLastSeen(input: LastSeenInput, access: VaultAccess) {
    return this.withChronicle(access, (source) => chronicleLastSeen(input, source));
  }

  async recent(input: Static<typeof RecentInput>, access: VaultAccess) {
    return this.run(access, async (vault) => {
      const data = await vault.scan();
      access.assertCurrent();
      return this.store.withDatabase((db) => {
        const result = recentActivity(
          db,
          scopeKey(access.scope),
          eligible(data, withdrawnIds(db, this.retrievalBinding(access)), false),
          input,
          data.records.filter((r) => r.metadata.record_class === "fixture").map((r) => r.id),
        );
        access.assertCurrent();
        return result;
      });
    });
  }
}
