import path from "node:path";
import { runSqliteReadSnapshotSync } from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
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
import type { SemanticQuery, SemanticVector } from "./semantic-search.js";
import {
  appendActivity,
  sessionActivity,
  returnedRecords,
  type ActivityInput,
} from "./session-activity.js";
import { StorageConversations } from "./storage-conversations.js";
import { scopeKey } from "./storage-types.js";
import { activeNow } from "./temporal.js";
import type { ScanResult } from "./vault-scan.js";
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
  private readonly vectors = new Map<string, SemanticVector>();
  private embeddingIdentity?: string;
  private semanticPass?: {
    snapshot: ScanResult;
    records: Map<string, ReturnType<typeof eligible>[number]>;
    pending: string[];
    next: number;
    after: string;
  };
  async semanticDocuments(
    input: { identity: string; after: string; limit: number; updates: SemanticVector[] },
    access: VaultAccess,
  ) {
    if (access.scope.visibility !== "private") {
      throw new Error("Semantic indexing requires the private partition.");
    }
    return this.run(access, async (vault) => {
      const files = new PublicationFiles(this.config.root);
      const scope = scopeKey(access.scope);
      const cache = this.real.scanCache(path.join(files.root, scope));
      const binding = this.retrievalBinding(access);
      if (this.embeddingIdentity !== input.identity) {
        this.embeddingIdentity = input.identity;
        this.vectors.clear();
        this.semanticPass = undefined;
      }
      let pass = this.semanticPass;
      if (
        !pass ||
        !input.after ||
        pass.after !== input.after ||
        cache.published ||
        cache.entry?.data !== pass.snapshot
      ) {
        const snapshot = await vault.scan();
        access.assertCurrent();
        const eligibleRecords = this.store.withDatabase((db) =>
          eligible(snapshot, withdrawnIds(db, binding), false),
        );
        const records = new Map(eligibleRecords.map((record) => [record.id, record]));
        for (const [id, entry] of this.vectors) {
          const record = records.get(id);
          if (!record || entry.hash !== record.hash || entry.revision !== record.revision) {
            this.vectors.delete(id);
          }
        }
        const pending = [...records.keys()]
          .filter((id) => id > input.after && !this.vectors.has(id))
          .toSorted();
        pass = { snapshot, records, pending, next: 0, after: input.after };
      }
      // A record may have changed while its vector was being computed.
      const current = (id: string) => {
        const record = pass.records.get(id);
        if (
          !record ||
          !activeNow(record.metadata) ||
          files.read(`${scope}/${record.path}`) !== record.raw
        ) {
          return;
        }
        const withdrawn = this.store.withDatabase((db) =>
          db
            .prepare("SELECT 1 FROM keyword_withdrawals_v1 WHERE binding=? AND id=?")
            .get(binding, id),
        );
        return withdrawn ? undefined : record;
      };
      for (const { id, hash, revision, vector } of input.updates) {
        const record = current(id);
        if (record && record.hash === hash && record.revision === revision) {
          this.vectors.set(id, { id, hash, revision, vector });
        }
      }
      const batch = [];
      while (batch.length < input.limit && pass.next < pass.pending.length) {
        access.assertCurrent();
        const id = pass.pending[pass.next++]!;
        if (this.vectors.has(id)) {
          continue;
        }
        const record = current(id);
        if (record) {
          batch.push(record);
        }
      }
      pass.after = batch.at(-1)?.id ?? "";
      this.semanticPass = batch.length ? pass : undefined;
      return batch.map(({ id, revision, hash, title, metadata, body }) => ({
        id,
        revision,
        hash,
        text: truncateUtf16Safe(
          [...new Set([title, ...(metadata.aliases ?? []), body].filter(Boolean))].join("\n"),
          2048,
        ),
      }));
    });
  }
  async search(
    input: SearchInput,
    access: VaultAccess,
    minScore?: number,
    semantic?: SemanticQuery,
    includeMatchOffset = false,
  ) {
    const binding = this.retrievalBinding(access);
    return this.run(access, async (vault) => {
      const data = await vault.scan();
      access.assertCurrent();
      const result = this.store.withDatabase((db) =>
        keywordSearch(
          db,
          data,
          input,
          binding,
          this.config.vaultId,
          withdrawnIds(db, binding),
          minScore,
          access.scope.visibility === "private" && semantic?.vault === this.config.vaultId
            ? {
                ...semantic,
                entries:
                  this.embeddingIdentity === semantic.identity
                    ? this.vectors
                    : new Map<string, SemanticVector>(),
              }
            : undefined,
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
  async memoryCandidates(
    input: { kind: "trigger" | "project"; limit: number },
    access: VaultAccess,
  ) {
    return this.run(access, async (vault) => {
      const data = await vault.scan();
      const records = this.store
        .withDatabase((db) =>
          eligible(data, withdrawnIds(db, this.retrievalBinding(access)), false),
        )
        .filter((record) => record.lifecycle === "active")
        .flatMap((record) => {
          const recall = data.recall.get(record.id);
          if (
            !recall ||
            (input.kind === "trigger" ? !recall.triggers?.length : !recall.projects?.length)
          ) {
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
    const recent = this.recentIndex(input.asOf, access);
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
      return { text: buildMemoryIndex(records, input.asOf) };
    });
  }
  private recentIndex(asOf: number, access: VaultAccess): string | undefined {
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
            : readRecentIndex(db, files, access.scope, this.retrievalBinding(access), asOf);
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
