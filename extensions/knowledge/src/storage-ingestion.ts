import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { Check } from "typebox/value";
import type { VaultAccess } from "./access.js";
import type { AttachOutput } from "./attachment-contract.js";
import { AttachmentReplayMismatch, verifyRetainedChunk } from "./attachments.js";
import { isOccurrencePeriod, recordOccurrence } from "./claim-occurrence.js";
import { contradictsCitedPassage } from "./claim-polarity.js";
import { BatchInput, batchInputErrors } from "./ingestion-contract.js";
import { referenceIds } from "./merge.js";
import {
  SavePage,
  ClaimInput,
  RelationshipInput,
  type Receipt,
  type WriteInput,
  type WriteKind,
} from "./mutation-contract.js";
import { PublicationFiles } from "./publication-files.js";
import { memoryVersion, publicationRequestId } from "./publication-request-id.js";
import {
  RelinkInput,
  RELINK_EXAMPLES_MAX,
  type RelinkExample,
  type RelinkOutput,
} from "./relink-contract.js";
import { planRelink, relinkRequestId, unlinkedClaims } from "./relink.js";
import {
  RememberInput,
  REMEMBER_EXCERPT_MAX_BYTES,
  REMEMBER_ATTRIBUTION_MAX_CHARS,
  NOTHING_SAVED,
  UNVERIFIED_USER_EXCERPT,
  type RememberOutput,
} from "./remember-contract.js";
import {
  planRemember,
  claimPayload,
  legacyRememberRepeatKey,
  rememberOutput,
  type PlannedItem,
} from "./remember.js";
import { withdrawnIds, eligible } from "./retrieval.js";
import { StorageLifecycle } from "./storage-lifecycle.js";
import type { StorageTables } from "./storage-tables.js";
import {
  blocked,
  canonical,
  scopeKey,
  type DuplicateRememberPlan,
  type Plan,
  type Prepared,
} from "./storage-types.js";
import { digest } from "./vault.js";

const RELINK_BASIS = {
  page: "recorded source page",
  hint: "page named by the saver's subject hint",
  mention: "only entity named in the claim text",
} as const;
function legacyRememberBatchIntent(
  input: RememberInput,
  requestId: string,
  vaultId: string,
  receipt: Receipt,
  records: NonNullable<Plan["records"]>,
): string | undefined {
  const attribution = input.attribution;
  if (typeof attribution !== "string") {
    return undefined;
  }
  const items = (receipt.items ?? []).flatMap(({ key, id }) => {
    const item = /^i\d+$/.test(key) ? input.items[Number(key.slice(1))] : undefined,
      record = records.find((r) => r.id === id),
      evidence = record?.metadata.evidence?.[0];
    return item && record && evidence
      ? [
          {
            key,
            kind: "claim" as const,
            input: claimPayload(
              item,
              {
                subject: "none",
                subjectId: record.metadata.entities?.[0],
              },
              {
                ...evidence,
                sha256: digest(input.excerpt),
                end_line: input.excerpt.split(/\r?\n/).length,
              },
              attribution,
            ),
          },
        ]
      : [];
  });
  return digest(
    canonical({
      operation: "batch",
      input: {
        requestId,
        expectedVaultId: vaultId,
        expectedOntologyFingerprint: receipt.ontologyFingerprint,
        items,
      },
    }),
  );
}

function recordedRememberPlan(
  input: RememberInput,
  receipt: Receipt,
  records: NonNullable<Plan["records"]>,
): PlannedItem[] | undefined {
  const decisions: PlannedItem[] = [];
  const inserted = new Map<string, number>();
  for (const [n, item] of input.items.entries()) {
    const key = legacyRememberRepeatKey(item);
    const entry = receipt.items?.find((row) => row.key === `i${n}`);
    if (!entry) {
      const first = inserted.get(key);
      if (first === undefined) {
        return undefined;
      }
      decisions.push({ ...decisions[first]!, sameAs: first });
      continue;
    }
    const record = records.find((row) => row.id === entry.id);
    if (!record) {
      return undefined;
    }
    const subjectId = record.metadata.entities?.[0];
    const named = Boolean(item.subject?.trim());
    if (named && !subjectId) {
      return undefined;
    }
    decisions.push(
      subjectId ? { subject: named ? "attached" : "inferred", subjectId } : { subject: "none" },
    );
    inserted.set(key, n);
    if (!subjectId && item.infer_subject !== false) {
      inserted.set(legacyRememberRepeatKey({ ...item, infer_subject: false }), n);
    }
  }
  return decisions;
}

const CLAIM_GROUP_INPUT_MIB = 32;

type BatchPublication = { intent: string; conversationWindow?: Plan["conversationWindow"] };

function acceptedMemoryRows(plan: Plan, vault: string, agent: string): Plan["memoryImportRows"] {
  if (plan.actor !== "agent" || plan.agentId !== agent) {
    return undefined;
  }
  if (plan.memoryImportRows) {
    return plan.memoryImportRows;
  }
  if (!plan.records?.length || !plan.members) {
    return undefined;
  }
  const rows = [];
  for (const [index, record] of plan.records.entries()) {
    const { attribution, evidence, assertion_origin } = record.metadata;
    const original = evidence?.[0];
    const parts = /^(lancedb:.+) \((.*), saved ([^ ]+)\)$/su.exec(attribution ?? "");
    if (
      !parts ||
      assertion_origin !== "source" ||
      !original ||
      original.attribution !== attribution
    ) {
      return undefined;
    }
    const row = memoryVersion(
      vault,
      agent,
      parts[1]!,
      original.sha256,
      Date.parse(parts[3]!),
      parts[2]!,
    );
    if (
      original.path !== `artifacts/${row.requestId}/memory.txt` ||
      row.requestId !== plan.members[index]
    ) {
      return undefined;
    }
    rows.push(row);
  }
  return rows;
}

export class StorageIngestion extends StorageLifecycle {
  private acceptedImport(access: VaultAccess, requestId: string) {
    const scope = scopeKey(access.scope);
    return this.store.withDatabase((db) => {
      if (this.row(db, scope, requestId)?.state !== "bulk") {
        return undefined;
      }
      const plan = this.claimPlan(db, scope, this.claimOwner(db, scope, requestId));
      return acceptedMemoryRows(plan, this.config.vaultId, access.agentId);
    });
  }

  async memoryImportPending(access: VaultAccess) {
    access.assertCurrent();
    if (access.scope.visibility !== "private") {
      throw blocked();
    }
    await this.initialize(access);
    const [latest] = this.history(access, { limit: 1 }).mutations;
    if (latest?.state === "accepted" && this.acceptedImport(access, latest.requestId)) {
      return true;
    }
    const scope = scopeKey(access.scope);
    return this.store.withDatabase((db) => {
      const groups = getNodeSqliteKysely<StorageTables>(db)
        .selectFrom("claim_publications_v1")
        .select("plan")
        .where("scope", "=", scope)
        .where("ordinal", "=", 0);
      for (const { plan } of iterateSqliteQuerySync(db, groups)) {
        access.assertCurrent();
        if (plan === null) {
          throw blocked();
        }
        const group: Pick<Plan, "agentId" | "memoryImportRows"> = JSON.parse(plan);
        if (group.agentId !== access.agentId) {
          continue;
        }
        for (const row of group.memoryImportRows ?? []) {
          if (row.partial && this.row(db, scope, row.requestId)?.state !== "published") {
            return true;
          }
        }
      }
      return false;
    });
  }

  async resumeMemoryImport(access: VaultAccess) {
    access.assertCurrent();
    if (access.scope.visibility !== "private" || !this.config.writesEnabled) {
      throw blocked();
    }
    await this.initialize(access);
    const [latest] = this.history(access, { limit: 1 }).mutations;
    if (latest?.state !== "accepted") {
      return [];
    }
    const rows = this.acceptedImport(access, latest.requestId);
    if (!rows || this.resume(access, latest.requestId).state !== "published") {
      throw blocked();
    }
    return rows;
  }

  async createClaims(
    inputs: ClaimInput[],
    access: VaultAccess,
    actor: string,
    memoryImportRows?: Plan["memoryImportRows"],
  ): Promise<Receipt[]> {
    access.assertCurrent();
    if (!this.config.writesEnabled) {
      throw new Error("Knowledge writes are disabled.");
    }
    const scope = access.scope.visibility;
    if (scope !== "private") {
      throw new Error("Bulk claim imports require the agent's private Knowledge.");
    }
    if (!inputs.length) {
      return [];
    }
    const claims = new Map<string, { input: ClaimInput; intent: string; bytes: number }>();
    for (const input of inputs) {
      if (
        !Check(ClaimInput, input) ||
        (input.expectedVaultId && input.expectedVaultId !== this.config.vaultId)
      ) {
        throw new Error("Invalid claim or connected vault changed.");
      }
      const payload = canonical({ operation: "claim", input });
      const intent = digest(payload);
      const other = claims.get(input.requestId);
      if (other && other.intent !== intent) {
        throw new Error("Duplicate request ID with different claim payloads.");
      }
      claims.set(input.requestId, { input, intent, bytes: Buffer.byteLength(payload) });
    }
    await this.initialize(access);
    const read = (recover = false): Map<string, Receipt> => {
      let pending: string | undefined;
      const saved = this.store.withDatabase((db) => {
        const receipts = new Map<string, Receipt>();
        const query = db.prepare(
          "SELECT intent,receipt,state FROM mutations WHERE scope=? AND request=?",
        );
        for (const [request, { input, intent }] of claims) {
          const row = query.get(scope, request);
          if (!row) {
            continue;
          }
          const receipt =
            row.state === "published"
              ? this.sourceReceipt(db, scope, String(row.receipt))
              : undefined;
          if (row.intent !== intent) {
            const fingerprint = memoryImportRows && receipt?.ontologyFingerprint;
            if (
              !fingerprint ||
              row.intent !==
                digest(
                  canonical({
                    operation: "claim",
                    input: { ...input, expectedOntologyFingerprint: fingerprint },
                  }),
                )
            ) {
              throw new Error("Request ID already belongs to a different payload.");
            }
          }
          if (receipt) {
            receipts.set(request, receipt);
          } else {
            pending = request;
          }
        }
        if (!pending) {
          this.assertNoPendingPublication(db);
          this.identity(db, new PublicationFiles(this.config.root));
        }
        return receipts;
      });
      if (!pending) {
        return saved;
      }
      if (recover && this.resume(access, pending).state === "published") {
        return read();
      }
      throw blocked();
    };
    let saved = read(true);
    const fresh = [...claims.values()].filter(({ input }) => !saved.has(input.requestId));
    if (fresh.length) {
      if (
        fresh.reduce((total, claim) => total + claim.bytes, 0) >
        CLAIM_GROUP_INPUT_MIB * 1024 * 1024
      ) {
        throw new Error(
          `The new claims exceed ${CLAIM_GROUP_INPUT_MIB} MiB in one publication. Split them into smaller groups and keep their request IDs.`,
        );
      }
      const prepared = await this.prepareGroup(
        fresh.map(({ input }) => ({
          id: randomUUID(),
          key: input.requestId,
          input,
          kind: "claim",
        })),
        access,
        actor,
      );
      prepared.claims = fresh.map(({ input, intent }) => ({ request: input.requestId, intent }));
      prepared.memoryImportRows = memoryImportRows?.filter(
        ({ requestId, partial }) => partial || (claims.has(requestId) && !saved.has(requestId)),
      );
      const first = fresh[0]!;
      if (
        this.accept(first.input.requestId, first.intent, prepared, access, actor).state !==
        "published"
      ) {
        throw blocked();
      }
      saved = read();
    } else if (
      [...saved.values()].some((receipt) => receipt.git && receipt.git.state !== "committed")
    ) {
      this.flushGit(access);
      saved = read();
    }
    access.assertCurrent();
    return inputs.map((input) => saved.get(input.requestId)!);
  }
  async batch(
    input: BatchInput,
    access: VaultAccess,
    actor: string,
    publication?: BatchPublication,
  ): Promise<Receipt> {
    return (await this.publishBatch(input, access, actor, publication)).receipt;
  }

  private async publishBatch(
    input: BatchInput,
    access: VaultAccess,
    actor: string,
    publication?: BatchPublication,
    remember?: { plan: PlannedItem[]; excerpt?: { path: string; text: string } },
  ): Promise<{ receipt: Receipt; preparedRecordId?: string }> {
    if (!Check(BatchInput, input)) {
      throw new Error(`Invalid batch input: ${batchInputErrors(input).slice(0, 5).join("; ")}`);
    }
    if (Buffer.byteLength(canonical(input)) > 1024 * 1024) {
      throw new Error(
        "Batch exceeds 1 MiB. Use at most 25 records; retain originals with knowledge_attach.",
      );
    }
    access.assertCurrent();
    if (!this.config.writesEnabled || input.expectedVaultId !== this.config.vaultId) {
      throw new Error("Writes disabled or connected vault changed; no batch accepted.");
    }
    const scope = scopeKey(access.scope),
      intent = publication?.intent ?? digest(canonical({ operation: "batch", input }));
    await this.initialize(access);
    const prior = this.store.withDatabase((db) => this.row(db, scope, input.requestId));
    if (prior) {
      this.checkReplay(prior, intent);
      return { receipt: this.resume(access, input.requestId) };
    }
    if (input.source) {
      const existing = await this.sourceCheck(input.source, access);
      if (existing.state === "unchanged") {
        return { receipt: existing.receipt! };
      }
      if (existing.receipt?.requestId !== input.expectedPreviousRequestId) {
        throw new Error(
          "Source changed; reconcile the previous receipt and supply its requestId as expectedPreviousRequestId. No batch accepted.",
        );
      }
    } else if (input.expectedPreviousRequestId) {
      throw new Error("expectedPreviousRequestId requires source identity.");
    }
    this.assertReadable();
    const keys = new Map<string, string>();
    for (const item of input.items) {
      if (keys.has(item.key)) {
        throw new Error("Duplicate batch key.");
      }
      const id = item.kind === "page" ? item.input.id : undefined;
      if (id?.startsWith("@")) {
        throw new Error("Page edit id must be an existing stable ID.");
      }
      keys.set(item.key, id ?? randomUUID());
    }
    if (new Set(keys.values()).size !== keys.size) {
      throw new Error("A batch cannot edit the same record twice.");
    }
    const resolve = (value: unknown): unknown => {
      if (typeof value !== "string" || !value.startsWith("@")) {
        return value;
      }
      const id = keys.get(value.slice(1));
      if (!id) {
        throw new Error("Unknown local batch reference: " + value);
      }
      return id;
    };
    const drafts = input.items.map((item) => {
      const value: Record<string, unknown> = structuredClone(item.input);
      for (const field of ["source_page", "owner", "from", "to"]) {
        if (value[field] !== undefined) {
          value[field] = resolve(value[field]);
        }
      }
      for (const field of ["entities", "dependencies"]) {
        if (Array.isArray(value[field])) {
          value[field] = value[field].map(resolve);
        }
      }
      if (Array.isArray(value.continuity)) {
        value.continuity = value.continuity.map((c) => ({ ...c, id: resolve(c.id) }));
      }
      if (value.identity && typeof value.identity === "object") {
        // SAFETY: identity is a non-null object, checked above; Check validates the resolved payload.
        const identity = value.identity as { candidates?: { id: string }[] };
        if (identity.candidates) {
          identity.candidates = identity.candidates.map((c) =>
            // SAFETY: batch references resolve to record IDs, which are strings.
            Object.assign(c, { id: resolve(c.id) as string }),
          );
        }
      }
      if (typeof value.body === "string") {
        value.body = value.body.replace(
          /\[\[@([a-z][a-z0-9_-]{0,39})(\|[^\]\n]+)?\]\]/g,
          // SAFETY: batch references resolve to record IDs, which are strings.
          (_, key, label) => `[[${resolve("@" + key) as string}${label ?? ""}]]`,
        );
      }
      const payload = {
        ...value,
        requestId: input.requestId,
        expectedVaultId: input.expectedVaultId,
        expectedOntologyFingerprint: input.expectedOntologyFingerprint,
      };
      const schema =
        item.kind === "page" ? SavePage : item.kind === "claim" ? ClaimInput : RelationshipInput;
      if (!Check(schema, payload)) {
        throw new Error("Invalid resolved payload for batch item " + item.key);
      }
      // SAFETY: Check above validated the payload against this item's operation schema.
      const write = payload as SavePage & ClaimInput & RelationshipInput;
      if (
        Boolean(write.id) !== Boolean(write.expectedHash && write.expectedRevision) ||
        (!write.id && (write.expectedHash || write.expectedRevision))
      ) {
        throw new Error(
          "Page edits require id, expectedHash and expectedRevision; creates omit all three.",
        );
      }
      return { id: keys.get(item.key)!, key: item.key, input: write, kind: item.kind };
    });
    const prepared = await this.prepareGroup(drafts, access, actor, remember?.excerpt);
    const records = [prepared.record, ...(prepared.additional ?? []).map((part) => part.after)];
    if (
      input.source &&
      !records.some((r) => r.metadata.evidence?.some((e) => e.sha256 === input.source!.sha256))
    ) {
      throw new Error("Source hash must match retained evidence on a batch record.");
    }
    prepared.batch = {
      items: records.map((r, n) => ({
        key: input.items[n]!.key,
        id: r.id,
        path: r.path,
        revision: r.revision,
        hash: r.hash,
      })),
      source: input.source,
      conversationWindow: publication?.conversationWindow,
      rememberPlan: remember?.plan,
      expectedPreviousRequestId: input.expectedPreviousRequestId,
    };
    return {
      receipt: this.accept(input.requestId, intent, prepared, access, actor),
      preparedRecordId: prepared.record.id,
    };
  }
  private prepareGroup(
    drafts: { id: string; key: string; input: WriteInput; kind: WriteKind }[],
    access: VaultAccess,
    actor: string,
    excerpt?: { path: string; text: string },
  ): Promise<Prepared> {
    return this.real.run(access, async (vault) => {
      const snapshot = new PublicationFiles(this.config.root).snapshot(scopeKey(access.scope));
      const data = await vault.scan();
      const pathKey = (file: string) => file.normalize("NFKD").toUpperCase().normalize("NFD");
      const paths = new Set<string>();
      const parts: Prepared[] = [];
      const artifacts: Record<string, string> = {};
      const requiredDescriptors: Record<string, string> = {};
      for (const draft of drafts) {
        const part = await this.prepare(
          vault,
          draft.input,
          draft.kind,
          access,
          actor,
          undefined,
          undefined,
          {
            id: draft.id,
            snapshot,
            data,
            occupied: (candidate) => paths.has(pathKey(candidate)),
          },
        );
        paths.add(pathKey(part.record.path));
        parts.push(part);
        Object.assign(artifacts, part.artifacts);
        Object.assign(requiredDescriptors, part.requiredDescriptors);
      }
      if (excerpt) {
        artifacts[excerpt.path] = excerpt.text;
      }
      const records = parts.map((part) => part.record);
      if (new Set(records.map((record) => record.path)).size !== records.length) {
        throw new Error("Batch record path collision.");
      }
      const preview = await vault.scan({ records, artifacts });
      const active = this.store.withDatabase(
        (db) =>
          new Set(
            eligible(preview, withdrawnIds(db, this.retrievalBinding(access)), false).map(
              (r) => r.id,
            ),
          ),
      );
      for (const [i, record] of records.entries()) {
        if (!record.valid) {
          throw new Error(
            "Batch validation failed for " +
              drafts[i]!.key +
              ": " +
              preview.issues
                .filter((issue) => issue.path === record.path)
                .map((issue) => issue.code)
                .join(", "),
          );
        }
        if (referenceIds(record.metadata).some((id) => !active.has(id))) {
          throw new Error("Batch reference unavailable or inactive in this scope.");
        }
      }
      return {
        ...parts[0]!,
        artifacts,
        requiredDescriptors,
        additional: parts.slice(1).map((p) => ({ before: p.previous, after: p.record })),
      };
    });
  }
  noteImportPublications(
    access: VaultAccess,
    input: {
      path: string;
      sourceHash?: string;
      before?: number;
      original?: RememberInput;
    },
  ) {
    this.history(access, { limit: 1 });
    const scope = scopeKey(access.scope);
    const sourceKey = JSON.stringify([this.config.vaultId, access.agentId, scope, input.path]);
    const attribution = Check(RememberInput.properties.attribution, input.path)
      ? input.path
      : `${truncateUtf16Safe(input.path, REMEMBER_ATTRIBUTION_MAX_CHARS - 1)}…`;
    return this.store.withDatabase((db) => {
      let query = getNodeSqliteKysely<StorageTables>(db)
        .selectFrom("mutations")
        .select(["rowid", "request", "intent", "state", "plan", "receipt"])
        .where("scope", "=", scope)
        .where((eb) =>
          eb.or([
            eb(
              eb.fn<string | null>("json_extract", [
                eb.ref("plan"),
                eb.val("$.record.metadata.attribution"),
              ]),
              "=",
              attribution,
            ),
            eb(
              eb.fn<number | null>("json_extract", [eb.ref("plan"), eb.val("$.duplicateOnly")]),
              "=",
              1,
            ),
          ]),
        );
      if (input.before !== undefined) {
        query = query.where("rowid", "<", input.before);
      }
      if (input.original?.requestId) {
        query = query.where("request", "=", input.original.requestId);
      }
      const rows = executeSqliteQuerySync(db, query.orderBy("rowid", "desc").limit(20)).rows;
      const publications: {
        requestId: string;
        input?: RememberInput;
        activity?: Plan["activity"];
        duplicateOnly?: true;
        ids: string[];
      }[] = [];
      for (const row of rows) {
        const plan: Plan | DuplicateRememberPlan | { bulk: true } = JSON.parse(row.plan);
        if (
          "bulk" in plan ||
          !plan.rememberPlan ||
          plan.scope !== scope ||
          (!("duplicateOnly" in plan) &&
            (plan.actor !== "agent" || plan.agentId !== access.agentId || plan.conversationWindow))
        ) {
          continue;
        }
        const records = plan.records ?? ("record" in plan ? [plan.record] : []);
        const receipt: Receipt = JSON.parse(row.receipt);
        if (
          ("duplicateOnly" in plan
            ? row.state !== "published" ||
              receipt.id ||
              receipt.items?.length !== 0 ||
              records.length
            : !records.length) ||
          records.some(
            (record) =>
              record.metadata.kind !== "claim" || record.metadata.attribution !== attribution,
          )
        ) {
          continue;
        }
        const verified = (value: RememberInput) => {
          if (
            !Check(RememberInput, value) ||
            value.requestId !== row.request ||
            value.attribution !== attribution
          ) {
            return false;
          }
          const publication = { excerpt: value.excerpt, items: value.items };
          if (
            ![input.sourceHash, undefined].some(
              (hash) =>
                publicationRequestId(canonical(["memory-import", sourceKey, hash, publication])) ===
                row.request,
            )
          ) {
            return false;
          }
          const intent = digest(canonical({ operation: "remember", input: value }));
          return row.intent === intent || row.intent === "remember:" + intent;
        };
        let original = input.original;
        if (!original && !("duplicateOnly" in plan) && records.length) {
          const evidence = records[0]!.metadata.evidence?.find(
            (item) => item.path === `artifacts/${row.request}/excerpt.txt`,
          );
          if (evidence) {
            const sourcePath = `${scope}/${evidence.path}`;
            const excerpt =
              plan.changes.find((change) => change.path === sourcePath)?.after ??
              new PublicationFiles(this.config.root).read(sourcePath);
            if (
              excerpt !== null &&
              excerpt !== undefined &&
              Buffer.byteLength(excerpt) <= REMEMBER_EXCERPT_MAX_BYTES &&
              digest(excerpt) === evidence.sha256
            ) {
              const items = plan.rememberPlan.flatMap((decision, index) => {
                const id = receipt.items?.find((item) => item.key === `i${index}`)?.id;
                const record = records.find((candidate) => candidate.id === id);
                if (!record || decision.duplicateOf || decision.sameAs !== undefined) {
                  return [];
                }
                const metadata = record.metadata;
                return [
                  {
                    kind: metadata.claim_kind!,
                    text: record.body,
                    ...(metadata.subject_hint && { about: metadata.subject_hint }),
                    ...(metadata.assertion_origin !== "source" &&
                      metadata.assertion_origin && { origin: metadata.assertion_origin }),
                    ...(recordOccurrence(metadata) && { occurred_at: recordOccurrence(metadata) }),
                    ...(metadata.due_at && { due_at: metadata.due_at }),
                    ...(metadata.valid_from && { valid_from: metadata.valid_from }),
                    ...(metadata.expires_at && { expires_at: metadata.expires_at }),
                  },
                ];
              });
              const proposed = { requestId: row.request, attribution, excerpt, items };
              if (items.length === plan.rememberPlan.length && Check(RememberInput, proposed)) {
                original = proposed;
              }
            }
          }
        }
        publications.push({
          requestId: row.request,
          ...(original && verified(original) && { input: original }),
          ...("duplicateOnly" in plan
            ? { duplicateOnly: true as const }
            : plan.activity && { activity: plan.activity }),
          ids: [
            ...new Set([
              ...records.map((record) => record.id),
              ...plan.rememberPlan.flatMap((item) => (item.duplicateOf ? [item.duplicateOf] : [])),
            ]),
          ],
        });
      }
      access.assertCurrent();
      return {
        publications,
        nextBefore: rows.length === 20 && !input.original ? rows.at(-1)!.rowid : undefined,
      };
    });
  }
  async remember(
    input: RememberInput,
    access: VaultAccess,
    actor: string,
    legacyFlushRequestId?: string,
    authoredExcerpt?: string | null,
    workspace?: string,
  ): Promise<RememberOutput> {
    if (
      !Check(RememberInput, input) ||
      !input.requestId ||
      Buffer.byteLength(input.excerpt) > REMEMBER_EXCERPT_MAX_BYTES ||
      (typeof input.attribution === "string" && !input.attribution.trim()) ||
      input.items.some((i) => !i.text.trim())
    ) {
      throw new Error(
        "Invalid remember input: requestId, attribution, an excerpt of at most 16 KiB and 1–20 nonempty items are required.",
      );
    }
    access.assertCurrent();
    if (!this.config.writesEnabled) {
      throw new Error("Knowledge writes are disabled.");
    }
    if (input.expectedVaultId && input.expectedVaultId !== this.config.vaultId) {
      throw new Error(
        "Connected vault changed; nothing was remembered. Check expectedVaultId before making a new save.",
      );
    }
    await this.initialize(access);
    const requestId = input.requestId;
    const scope = scopeKey(access.scope);
    const intent = digest(canonical({ operation: "remember", input }));
    const prior = this.store.withDatabase(
      (db) =>
        this.row(db, scope, requestId) ??
        (legacyFlushRequestId ? this.row(db, scope, legacyFlushRequestId) : undefined),
    );
    if (prior) {
      const legacyFlush = prior.request !== requestId;
      const fullIntent = legacyFlush
        ? digest(
            canonical({ operation: "remember", input: { ...input, requestId: prior.request } }),
          )
        : intent;
      const prefixed = prior.intent.startsWith("remember:");
      const expected = prefixed ? "remember:" + fullIntent : fullIntent;
      const receipt: Receipt = JSON.parse(prior.receipt);
      const publication: Plan | DuplicateRememberPlan = JSON.parse(prior.plan);
      const records = publication.records ?? ("record" in publication ? [publication.record] : []);
      const fullMatch = prior.intent === expected;
      const partialDate = input.items.some((item) => isOccurrencePeriod(item.occurred_at));
      const batchMatch =
        !fullMatch &&
        !partialDate &&
        !prefixed &&
        !publication.rememberPlan &&
        Boolean(receipt.items?.length) &&
        prior.intent ===
          legacyRememberBatchIntent(input, prior.request, this.config.vaultId, receipt, records);
      if (!fullMatch && !batchMatch) {
        if (!legacyFlush) {
          this.checkReplay(prior, expected);
        }
      } else {
        if (batchMatch && prior.state === "accepted") {
          throw new Error(
            `Request ${prior.request} has an accepted batch. Its journal cannot verify the complete remember input. Inspect it with knowledge_mutation. To publish the original accepted batch, use knowledge_resume with this ID.`,
          );
        }
        if (
          batchMatch &&
          prior.state === "published" &&
          (legacyFlush || receipt.items?.length !== input.items.length)
        ) {
          throw new Error(
            `Older receipt ${prior.request} records only its published batch. It cannot verify the complete remember input. To recover that publication, use knowledge_resume with this ID. For a deliberate new save, supply a fresh requestId.`,
          );
        }
        const restored = this.resume(access, prior.request);
        if (restored.state !== "published" || publication.rememberPlan) {
          return rememberOutput(
            publication.rememberPlan ?? [],
            restored,
            "duplicateOnly" in publication,
          );
        }
        if (fullMatch && !partialDate) {
          const decisions = recordedRememberPlan(input, receipt, records);
          if (decisions) {
            return rememberOutput(decisions, restored);
          }
        }
        return {
          items: [],
          receipt: restored,
          message: `Recovered published receipt ${restored.requestId}. It lists the inserted records. Original per-claim decisions were not recorded. Inspect it with knowledge_mutation. Use a fresh requestId for a new save.`,
        };
      }
    }
    if (authoredExcerpt === null) {
      throw new Error(UNVERIFIED_USER_EXCERPT);
    }
    const sourceExcerpt =
      typeof input.attribution === "string" ? (authoredExcerpt ?? input.excerpt) : input.excerpt;
    if (
      sourceExcerpt !== input.excerpt &&
      Buffer.byteLength(sourceExcerpt) > REMEMBER_EXCERPT_MAX_BYTES
    ) {
      throw new Error("The source passage exceeds 16 KiB. Cite a shorter passage.");
    }
    if (typeof input.attribution === "string" && authoredExcerpt) {
      const index = input.items.findIndex((item) =>
        contradictsCitedPassage(item.text, authoredExcerpt),
      );
      if (index !== -1) {
        throw new Error(
          `${NOTHING_SAVED} Claim ${index + 1} reverses the cited passage. Resubmit the supported claims.`,
        );
      }
    }
    const { plan, fingerprint, documentEvidence, attribution } = await this.run(
      access,
      async (vault) => {
        let document;
        let sourceLabel: string;
        if (typeof input.attribution === "string") {
          sourceLabel = input.attribution;
        } else {
          const { retainRememberDocument } = await import("./attachment-file.js");
          document = await retainRememberDocument(
            input.attribution,
            input.excerpt,
            path.join(this.config.root, scope),
            workspace,
            access.assertCurrent,
            (chunk) => this.attach(chunk, access),
          );
          sourceLabel = document.evidence.attribution;
        }
        const data = await vault.scan(),
          withdrawn = this.store.withDatabase((db) =>
            withdrawnIds(db, this.retrievalBinding(access)),
          );
        return {
          attribution: sourceLabel,
          documentEvidence: document?.evidence,
          plan: planRemember(
            data,
            eligible(data, withdrawn, false),
            {
              items: input.items,
              attribution: sourceLabel,
              excerpt: document ? document.passage : sourceExcerpt,
            },
            withdrawn,
          ),
          fingerprint: data.ontology?.fingerprint,
        };
      },
    );
    const inserts = plan.flatMap((p, n) => (p.duplicateOf || p.sameAs !== undefined ? [] : [n]));
    const uploadId = this.store.withDatabase((db) => {
      const find = (id: string) =>
        executeSqliteQueryTakeFirstSync(
          db,
          getNodeSqliteKysely<StorageTables>(db)
            .selectFrom("attachment_uploads")
            .select("request")
            .where("scope", "=", scope)
            .where("request", "=", id),
        )?.request;
      return (
        find(requestId) ?? (!prior && legacyFlushRequestId ? find(legacyFlushRequestId) : undefined)
      );
    });
    const filename = "excerpt.txt";
    const mediaType = "text/plain";
    let recovered: AttachOutput | undefined;
    if (uploadId) {
      try {
        const upload = {
          requestId: uploadId,
          filename,
          mediaType,
          attribution,
          offset: 0,
          data: Buffer.from(sourceExcerpt).toString("base64"),
          final: true,
        };
        if (inserts.length) {
          recovered = await this.attach(upload, access);
        } else {
          this.store.withDatabase((db) => verifyRetainedChunk(db, scope, upload));
        }
      } catch (error) {
        if (uploadId === requestId || !(error instanceof AttachmentReplayMismatch)) {
          throw error;
        }
      }
    }
    if (inserts.length) {
      if (!fingerprint) {
        throw new Error("The ontology is unavailable; nothing was remembered.");
      }
      const bytes = Buffer.from(sourceExcerpt);
      const excerpt = bytes.toString("utf8");
      const evidence = documentEvidence ?? {
        ...(recovered?.evidence ?? {
          path: `artifacts/${requestId}/${filename}`,
          sha256: digest(excerpt),
          filename,
          mediaType,
          attribution,
          size: bytes.length,
        }),
        start_line: 1,
        end_line: excerpt.split(/\r?\n/).length,
      };
      const { receipt, preparedRecordId } = await this.publishBatch(
        {
          requestId,
          expectedVaultId: this.config.vaultId,
          expectedOntologyFingerprint: fingerprint,
          items: inserts.map((n) => ({
            key: `i${n}`,
            kind: "claim" as const,
            input: claimPayload(input.items[n]!, plan[n]!, evidence, attribution),
          })),
        },
        access,
        actor,
        { intent },
        {
          plan,
          excerpt:
            documentEvidence || recovered ? undefined : { path: evidence.path, text: excerpt },
        },
      );
      if (receipt.id === preparedRecordId) {
        return rememberOutput(plan, receipt);
      }
    } else {
      const observed: DuplicateRememberPlan = {
        duplicateOnly: true,
        scope,
        changes: [{ path: "vault.json" }],
        records: [],
        rememberPlan: plan,
      };
      const noChange: Receipt = {
        requestId,
        state: "published",
        id: "",
        path: "",
        revision: 0,
        hash: "",
        at: new Date().toISOString(),
        indexed: false,
        message: "All claims were already saved; no files changed.",
        items: [],
      };
      const inserted = this.store.withDatabase(
        (db) =>
          executeSqliteQuerySync(
            db,
            getNodeSqliteKysely<StorageTables>(db)
              .insertInto("mutations")
              .values({
                scope,
                request: requestId,
                intent,
                state: "published",
                plan: JSON.stringify(observed),
                receipt: JSON.stringify(noChange),
              })
              .onConflict((oc) => oc.columns(["scope", "request"]).doNothing()),
          ).numAffectedRows === 1n,
      );
      if (inserted) {
        return rememberOutput(plan, noChange, true);
      }
    }
    const row = this.store.withDatabase((db) => this.row(db, scope, requestId))!;
    this.checkReplay(row, intent);
    const accepted: Plan | DuplicateRememberPlan = JSON.parse(row.plan);
    return rememberOutput(
      accepted.rememberPlan ?? plan,
      row.state === "accepted" ? this.resume(access, requestId) : JSON.parse(row.receipt),
      "duplicateOnly" in accepted,
    );
  }
  partitions(): import("./access.js").Partition[] {
    const found: import("./access.js").Partition[] = existsSync(
      path.join(this.config.root, "private"),
    )
      ? [{ visibility: "private" }]
      : [];
    const conversations = path.join(this.config.root, "conversations");
    if (existsSync(conversations)) {
      for (const entry of readdirSync(conversations, { withFileTypes: true })) {
        if (entry.isDirectory() && /^[a-f0-9-]{36}$/.test(entry.name)) {
          found.push({ visibility: "conversation", sessionId: entry.name });
        }
      }
    }
    return found;
  }
  async relink(input: RelinkInput, access: VaultAccess, actor: string): Promise<RelinkOutput> {
    if (!Check(RelinkInput, input)) {
      throw new Error("Invalid relink input.");
    }
    access.assertCurrent();
    const dryRun = input.dryRun ?? false,
      limit = input.limit ?? 100,
      include = input.include ?? "remembered";
    if (include === "all" && !dryRun) {
      throw new Error('include: "all" lists claims for review and requires dryRun: true.');
    }
    if (!dryRun && !this.config.writesEnabled) {
      throw new Error("Knowledge writes are disabled.");
    }
    await this.initialize(access);
    const { plans, nextCursor } = await this.run(access, async (vault) => {
      const data = await vault.scan(),
        withdrawn = this.store.withDatabase((db) =>
          withdrawnIds(db, this.retrievalBinding(access)),
        );
      const active = eligible(data, withdrawn, false);
      const pending = unlinkedClaims(active, include).filter(
        (r) => input.cursor === undefined || r.id > input.cursor,
      );
      const batch = pending.slice(0, limit);
      return {
        plans: batch.map((r) => planRelink(data, active, withdrawn, r)),
        nextCursor: pending.length > limit ? batch[batch.length - 1]!.id : null,
      };
    });
    let failed = 0;
    const examples: RelinkExample[] = [],
      shown: Record<string, number> = {};
    for (const plan of plans) {
      let outcome: RelinkExample["outcome"] | "failed" = plan.outcome;
      if (plan.outcome === "linked" && !dryRun) {
        try {
          await this.annotate(
            {
              requestId: relinkRequestId(plan.record, plan.subject!.id),
              id: plan.record.id,
              expectedRevision: plan.record.revision,
              expectedHash: plan.record.hash,
              reason: `Relinked to ${plan.subject!.title} (${RELINK_BASIS[plan.tier!]}).`,
              annotations: {},
              entities: [plan.subject!.id],
            },
            access,
            actor,
          );
        } catch (e) {
          if (
            /authority|reloaded|assignment changed|disabled|identity or storage/i.test(
              // SAFETY: publication failures are Error instances.
              (e as Error).message,
            )
          ) {
            throw e;
          }
          failed++;
          outcome = "failed";
        }
      }
      if (outcome === "failed" || (shown[outcome] ?? 0) >= RELINK_EXAMPLES_MAX) {
        continue;
      }
      shown[outcome] = (shown[outcome] ?? 0) + 1;
      examples.push({
        id: plan.record.id,
        title: truncateUtf16Safe(plan.record.title, 200),
        outcome,
        ...(plan.tier ? { tier: plan.tier } : {}),
        ...(plan.subject
          ? { subject: { id: plan.subject.id, title: truncateUtf16Safe(plan.subject.title, 200) } }
          : {}),
        ...(plan.reason ? { reason: plan.reason } : {}),
      });
    }
    const count = (o: RelinkExample["outcome"]) => plans.filter((p) => p.outcome === o).length;
    const linked = count("linked") - failed,
      ambiguous = count("ambiguous"),
      noSubject = count("no_subject");
    const verb = dryRun ? "would link" : "linked";
    return {
      dryRun,
      scanned: plans.length,
      linked,
      ambiguous,
      noSubject,
      failed,
      examples,
      nextCursor,
      message: `${plans.length} unlinked remembered claims examined: ${linked} ${verb}, ${ambiguous} ambiguous, ${noSubject} with no entity page named${failed ? `, ${failed} not linked because the claim changed (retried next pass)` : ""}.${nextCursor ? " More remain; continue with nextCursor." : ""}`,
    };
  }
}
