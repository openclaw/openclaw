import path from "node:path";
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
import { EvidenceInspector } from "./evidence-files.js";
import { EvidenceReadInput } from "./evidence-read-contract.js";
import { VerifyInput, type VerifyOutput } from "./ingestion-contract.js";
import { buildGateEntries, buildMemoryIndex, promptLabel } from "./memory-index.js";
import { MessageVectors, type SemanticQuery } from "./message-vectors.js";
import { verifiedMessageHash } from "./model.js";
import { GateCandidatesInput } from "./recall-gate.js";
import { keywordCandidates } from "./recall-keyword.js";
import { recentActivity } from "./recent-activity.js";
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
  readonly messageVectors = new MessageVectors();

  async messageCandidates(
    input: {
      query: string;
      limit: number;
      projectKeys: readonly string[];
      maxChars: number;
      semantic?: SemanticQuery;
    },
    access: VaultAccess,
  ) {
    return this.run(access, async (vault) => {
      const data = await vault.scan();
      const records = this.store
        .withDatabase((db) =>
          eligible(data, withdrawnIds(db, this.retrievalBinding(access)), false),
        )
        .filter(
          (r) =>
            r.kind === "claim" &&
            r.lifecycle === "active" &&
            r.writtenByAgentId === access.agentId &&
            r[verifiedMessageHash] === r.hash,
        );
      const byId = new Map(records.map((r) => [r.id, r]));
      const blocked = new Set<string>();
      const projects = new Map<string, Set<string>>();
      for (const record of data.records) {
        if (record.kind !== "claim") {
          continue;
        }
        for (const evidence of record.metadata.evidence ?? []) {
          if (!byId.has(record.id)) {
            blocked.add(evidence.path);
          }
          const keys = data.recall.get(record.id)?.projects;
          if (keys?.length) {
            projects.set(evidence.path, new Set([...(projects.get(evidence.path) ?? []), ...keys]));
          }
        }
      }
      const allowed = records.filter((r) => {
        const evidence = r.metadata.evidence?.[0];
        return (
          evidence &&
          !blocked.has(evidence.path) &&
          [...(projects.get(evidence.path) ?? [])].every((key) => input.projectKeys.includes(key))
        );
      });
      const inspector = new EvidenceInspector(path.join(this.config.root, scopeKey(access.scope)));
      const quoteFor = (record: (typeof allowed)[number]) => {
        const evidence = record.metadata.evidence?.[0];
        if (!evidence) {
          return undefined;
        }
        const quote = inspector.inspect(evidence, 700);
        if (
          quote.excerptTruncated ||
          !promptLabel(quote.excerpt, 700) ||
          quote.excerpt.length + record.id.length + 3 > input.maxChars
        ) {
          return undefined;
        }
        return {
          id: record.id,
          hash: record.hash,
          revision: record.revision,
          excerpt: quote.excerpt,
          projectKeys: [...(projects.get(evidence.path) ?? [])],
        };
      };
      const matches = keywordCandidates(
        input.query,
        allowed.map(({ id, body }) => ({ entry: { id, label: "", line: "" }, body })),
        input.limit,
        { excerpts: 1, excerptChars: 500, pageChars: 500 },
        2,
      );
      const pending: { hash: string; excerpt: string }[] = [];
      const ids = new Set(matches.map((r) => r.id));
      const semantic = input.semantic;
      if (semantic) {
        const byHash = new Map(allowed.map((r) => [r.hash, r]));
        const { ranked, missing } = this.messageVectors.rank(semantic, new Set(byHash.keys()));
        for (const match of ranked.slice(0, input.limit)) {
          ids.add(byHash.get(match.hash)!.id);
        }
        if (!semantic.updates) {
          for (const hash of missing) {
            if (pending.length >= semantic.batch) {
              break;
            }
            const quote = quoteFor(byHash.get(hash)!);
            if (quote) {
              pending.push({ hash, excerpt: quote.excerpt });
            }
          }
        }
      }
      const seen = new Set<string>();
      const hits = [...ids]
        .flatMap((id) => {
          const quote = quoteFor(byId.get(id)!);
          if (!quote || seen.has(quote.excerpt)) {
            return [];
          }
          seen.add(quote.excerpt);
          return [quote];
        })
        .slice(0, input.limit);
      access.assertCurrent();
      return { hits, pending };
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
    return this.run(access, async (vault) => {
      const data = await vault.scan();
      const records = this.store.withDatabase((db) =>
        eligible(data, withdrawnIds(db, this.retrievalBinding(access)), false),
      );
      access.assertCurrent();
      return { text: buildMemoryIndex(records, input.asOf) };
    });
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
