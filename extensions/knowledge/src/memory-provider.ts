import { randomUUID } from "node:crypto";
import { memoryPrincipal, pinPrincipal, type VaultAccess } from "./access.js";
import { RECORD_MAX_BYTES } from "./limits.js";
import type {
  MemoryCitation,
  MemoryProviderRuntime,
  MemoryReference,
  MemorySearchRequest,
  MemoryStoreFieldRequirement,
  MemoryStoreRequest,
  MemoryStoreResult,
} from "./memory-provider-types.js";
import type { LoadedRecord } from "./model.js";
import { REMEMBER_EXCERPT_MAX_BYTES } from "./remember-contract.js";
import { withinBudget } from "./response-budget.js";
import type { StoreRuntime } from "./store-runtime.js";
import type { Stores } from "./stores.js";
import { digest } from "./vault.js";

const KNOWLEDGE_CLAIM_KINDS = [
  "fact",
  "preference",
  "decision",
  "commitment",
  "event",
  "belief",
] as const;
const KNOWLEDGE_STORE_FIELDS: readonly MemoryStoreFieldRequirement[] = [
  {
    field: "excerpt",
    required: true,
    description: "Verbatim quote from the user's message or source supporting this memory.",
  },
  {
    field: "kind",
    required: true,
    description: "Knowledge claim kind.",
    values: KNOWLEDGE_CLAIM_KINDS,
  },
  {
    field: "subject",
    required: false,
    description: "Existing page title, alias, or ID this memory belongs to.",
  },
  {
    field: "attribution",
    required: false,
    description: "Who stated or observed this memory.",
  },
];
const revision = (r: Pick<LoadedRecord, "revision" | "hash">) => `${r.revision}:${r.hash}`;
const reference = (
  r: Pick<LoadedRecord, "id" | "revision" | "hash">,
  vaultId: string,
): MemoryReference => ({
  providerId: "knowledge",
  id: r.id,
  revision: `${revision(r)}@${vaultId}`,
});
const integer = (n: number | undefined, fallback: number, max: number) => {
  if (n === undefined) {
    return fallback;
  }
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new Error(`Expected an integer from 1 to ${max}.`);
  }
  return n;
};
const attribution = (origin?: string, who?: string) =>
  `Origin: ${origin || "not recorded"}; attribution: ${who || "not recorded"}.`;

export function createKnowledgeMemoryRuntime(stores: Stores): MemoryProviderRuntime {
  let retiring = false;
  const generations = new Map<string, number>();
  return {
    supportsMessageRecall: true,
    async open({ agentId, context, purpose }) {
      const incarnation = stores.incarnation;
      const resolvePrincipal = memoryPrincipal(
        context,
        agentId,
        stores.policy.operatorRead,
        purpose,
        stores.grantFor,
      );
      const releaseCode =
        context.authority.kind === "session" &&
        !context.authority.sandboxed &&
        context.authority.audience?.kind === "owner-private"
          ? stores.prepareStorageCode()
          : undefined;
      let pinned: ReturnType<typeof pinPrincipal<ReturnType<typeof resolvePrincipal>>>;
      try {
        await stores.ensure(context.signal);
        stores.assertLive(incarnation);
        pinned = pinPrincipal(resolvePrincipal);
      } catch (error) {
        await releaseCode?.();
        throw error;
      }
      const assertContentAccess = () => {
        if (pinned.principal.healthOnly) {
          throw new Error(
            "Knowledge access unavailable: trusted agent/session authority is required.",
          );
        }
      };
      const principal = () => {
        pinned.assertSame();
        return pinned.principal;
      };
      const openedGeneration = generations.get(agentId) ?? 0;
      let closed = false;
      const lease = () => {
        stores.assertLive(incarnation);
        if (closed || retiring || (generations.get(agentId) ?? 0) !== openedGeneration) {
          throw new Error("Knowledge memory lease is closed or retiring.");
        }
      };
      const resolveWritePrincipal = memoryPrincipal(
        context,
        agentId,
        stores.policy.operatorRead,
        purpose,
        stores.grantFor,
        true,
      );
      const writePrincipal = () => {
        if (!stores.policy.writesEnabled) {
          throw new Error("Knowledge writes are disabled.");
        }
        const resolved = resolveWritePrincipal();
        pinned.assertSame();
        return resolved;
      };
      const run = async <T>(
        provision: boolean,
        operation: (runtime: StoreRuntime, access: VaultAccess) => Promise<T>,
        whenEmpty?: () => NoInfer<T>,
        content = true,
        useLane = true,
        write = false,
      ): Promise<T> => {
        lease();
        if (content) {
          assertContentAccess();
        }
        const resolveActive = write ? writePrincipal : principal;
        const opened = await stores.open(
          resolveActive,
          { provision: provision && context.authority.kind === "session" },
          incarnation,
        );
        if (opened.kind !== "ready") {
          if (opened.kind === "unprovisioned" && whenEmpty) {
            return whenEmpty();
          }
          throw new Error(opened.message);
        }
        const guarded: VaultAccess = {
          ...opened.access,
          signal: context.signal,
          assertCurrent: () => {
            lease();
            if (write) {
              writePrincipal();
            }
            opened.access.assertCurrent();
          },
        };
        const execute = async () => {
          guarded.assertCurrent();
          const result = await operation(opened.runtime, guarded);
          guarded.assertCurrent();
          return result;
        };
        return useLane
          ? opened.runtime.enqueue(guarded.assertCurrent, execute, { signal: guarded.signal })
          : execute();
      };
      const excerptResolver =
        context.authority.kind === "session"
          ? context.authority.resolveUserMessageExcerpt
          : undefined;
      let canStore = false;
      if (
        stores.policy.writesEnabled &&
        !pinned.principal.healthOnly &&
        typeof excerptResolver === "function"
      ) {
        try {
          writePrincipal();
          canStore = true;
        } catch {
          canStore = false;
        }
      }
      const storeClaim = (request: MemoryStoreRequest): Promise<MemoryStoreResult> =>
        run(
          true,
          async ({ client: storage, vaultId }, guarded) => {
            const text = request.text.trim();
            if (text.length > 500) {
              return {
                status: "rejected" as const,
                reason: "Knowledge claims must be at most 500 characters.",
              };
            }
            const excerpt = request.excerpt?.trim() ?? "";
            if (!excerpt) {
              return {
                status: "rejected" as const,
                reason: "Knowledge requires a verbatim source quote in excerpt to store a memory.",
              };
            }
            if (Buffer.byteLength(excerpt) > REMEMBER_EXCERPT_MAX_BYTES) {
              return {
                status: "rejected" as const,
                reason: "Knowledge excerpt exceeds 16 KiB.",
              };
            }
            const rawKind = request.kind?.trim().toLowerCase() ?? "";
            const kind = KNOWLEDGE_CLAIM_KINDS.find((candidate) => candidate === rawKind);
            if (kind === undefined) {
              return {
                status: "rejected" as const,
                reason: `Knowledge requires kind to be one of: ${KNOWLEDGE_CLAIM_KINDS.join(", ")}.`,
              };
            }
            const subject = request.subject?.trim();
            if (subject && subject.length > 200) {
              return {
                status: "rejected" as const,
                reason: "Knowledge subject must be at most 200 characters.",
              };
            }
            const authoredExcerpt = excerptResolver?.(excerpt) ?? null;
            const who = request.attribution?.trim() || "user in session";
            let outcome;
            try {
              outcome = await storage.call("remember", guarded, {
                value: {
                  requestId: randomUUID(),
                  attribution: who,
                  excerpt,
                  expectedVaultId: vaultId,
                  items: [
                    {
                      text,
                      kind,
                      ...(subject ? { subject } : {}),
                    },
                  ],
                },
                authoredExcerpt,
                ownerPrivate:
                  context.authority.kind === "session" &&
                  context.authority.audience?.kind === "owner-private" &&
                  (!request.origin || request.origin === "tool"),
              });
            } catch (error) {
              if (error instanceof Error && error.message.startsWith("Nothing was saved.")) {
                return { status: "rejected" as const, reason: error.message };
              }
              throw error;
            }
            const item = outcome.items[0];
            if ((item?.status === "inserted" || item?.status === "duplicate") && item.id) {
              const receiptItem = outcome.receipt?.items?.find((entry) => entry.id === item.id);
              return {
                status: "stored" as const,
                reference:
                  receiptItem?.hash !== undefined
                    ? reference(
                        { id: item.id, revision: receiptItem.revision, hash: receiptItem.hash },
                        vaultId,
                      )
                    : { providerId: "knowledge", id: item.id },
              };
            }
            return {
              status: "rejected" as const,
              reason: outcome.message || "Knowledge did not store the claim.",
            };
          },
          undefined,
          true,
          true,
          true,
        );
      return {
        provider: {
          capabilities: {
            sources: ["memory"],
            pagination: true,
            candidates: ["trigger", "project"],
            projectFilter: false,
            ...(canStore ? { store: true, storeFields: KNOWLEDGE_STORE_FIELDS } : {}),
          },
          ...(canStore ? { store: storeClaim } : {}),
          search: (request: MemorySearchRequest) =>
            run(true, async ({ client: storage, vaultId }, guarded) => {
              if (request.sources && !request.sources.includes("memory")) {
                throw new Error(
                  "Knowledge does not search chat history; use conversation-history tools.",
                );
              }
              if (request.activeProjectKeys?.length) {
                throw new Error("Knowledge has no curated project-key selection capability.");
              }
              const limit = integer(request.maxResults, 20, 50);
              if (request.minScore !== undefined && !Number.isFinite(request.minScore)) {
                throw new Error("minScore must be finite.");
              }
              const binding = digest(
                JSON.stringify([
                  vaultId,
                  guarded.scope,
                  request.query,
                  request.minScore ?? null,
                  request.sources ?? null,
                ]),
              );
              let offset = 0,
                snapshot: string | undefined;
              if (request.cursor !== undefined) {
                if (request.cursor.length > 1000) {
                  throw new Error("Invalid Knowledge search cursor.");
                }
                let cursor;
                try {
                  cursor = JSON.parse(Buffer.from(request.cursor, "base64url").toString("utf8"));
                } catch {
                  throw new Error("Invalid Knowledge search cursor.");
                }
                if (
                  !cursor ||
                  cursor.binding !== binding ||
                  typeof cursor.snapshot !== "string" ||
                  !Number.isInteger(cursor.offset) ||
                  cursor.offset < 0 ||
                  cursor.offset > 500
                ) {
                  throw new Error("Invalid Knowledge search cursor.");
                }
                offset = cursor.offset;
                snapshot = cursor.snapshot;
              }
              const result = await storage.call("search", guarded, {
                query: request.query,
                offset,
                limit,
                ...(request.minScore === undefined ? {} : { minScore: request.minScore }),
              });
              if (result.index.state !== "ready" || result.index.lag || !result.index.snapshot) {
                throw new Error(result.index.message);
              }
              if (snapshot && snapshot !== result.index.snapshot) {
                throw new Error("Knowledge search snapshot changed; restart without a cursor.");
              }
              const nextCursor =
                result.nextOffset === null
                  ? undefined
                  : Buffer.from(
                      JSON.stringify({
                        binding,
                        snapshot: result.index.snapshot,
                        offset: result.nextOffset,
                      }),
                    ).toString("base64url");
              const omittedSessions = request.sources?.includes("sessions");
              const warnings = [result.coverage.message];
              if (result.queryMode === "any") {
                warnings.push(
                  "No record matched every search word; retried with any non-stopword.",
                );
              }
              if (omittedSessions) {
                warnings.push("Chat history was not searched.");
              }
              return {
                hits: result.hits.map((h) =>
                  Object.assign(
                    {
                      reference: reference(
                        { id: h.record.id, revision: h.citation.revision, hash: h.citation.hash },
                        vaultId,
                      ),
                      excerpt: `${h.record.title}\n${h.via ? `Replaces ${h.via.title} (${h.via.id} revision ${h.via.revision}), which matched the query.\n` : ""}${attribution(h.assertionOrigin, h.attribution)}\n${h.snippet.matchLocated === false ? "Opening excerpt (not the match location):\n" : ""}${h.snippet.text}`,
                    },
                    h.score === null ? {} : { score: h.score },
                    {
                      source: "memory" as const,
                      citations: [
                        {
                          label: `${h.record.title} (${h.citation.path})`,
                          reference: reference(h.citation, vaultId),
                        },
                      ],
                      automaticRecall: { eligible: false as const },
                    },
                  ),
                ),
                ...(nextCursor ? { nextCursor } : {}),
                coverage:
                  result.coverage.complete && !nextCursor && !omittedSessions
                    ? ("complete" as const)
                    : ("partial" as const),
                warning: warnings.join(" "),
              };
            }),
          get: (request) =>
            run(true, async ({ client: storage, vaultId }, guarded) => {
              if (
                request.reference.providerId !== "knowledge" ||
                !/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,95}$/.test(request.reference.id) ||
                request.reference.fragment !== undefined
              ) {
                throw new Error("Invalid Knowledge record reference.");
              }
              const [recordRevision, referenceStore] = request.reference.revision?.split("@") ?? [];
              if (request.reference.revision !== undefined && referenceStore !== vaultId) {
                throw new Error(
                  "This Knowledge reference belongs to a different store; search again.",
                );
              }
              const from = integer(request.from, 1, RECORD_MAX_BYTES + 3),
                count = integer(request.lines, 100, 200);
              const found = await storage.call("memoryGet", guarded, {
                id: request.reference.id,
                ...(recordRevision !== undefined ? { revision: recordRevision } : {}),
                from,
                count,
              });
              if (found.status !== "ok") {
                return { status: "not_found" as const };
              }
              const r = found.record,
                ref = reference(r, vaultId),
                nextFrom = from + found.lines;
              const citations: MemoryCitation[] = [
                { label: `${r.title} (${r.path})`, reference: ref },
                ...found.evidence.map((e) => ({
                  label: `${e.path} sha256:${e.sha256}${e.start_line ? ` lines ${e.start_line}–${e.end_line ?? e.start_line}` : ""}`,
                })),
              ];
              return {
                status: "ok" as const,
                reference: ref,
                text: found.text,
                citations,
                from,
                lines: found.lines,
                truncated: nextFrom <= found.total,
                ...(nextFrom <= found.total ? { nextFrom } : {}),
              };
            }),
          candidates: (request) =>
            run(
              false,
              async (runtime, guarded) => {
                if (guarded.scope.visibility === "conversation") {
                  return {
                    hits: [],
                    coverage: "complete" as const,
                    warning: "Automatic recall uses only owner-approved private records.",
                  };
                }
                if (!pinned.principal.sessionPrivate) {
                  throw new Error(
                    "Automatic recall requires an owner-private memory audience or an owner read grant.",
                  );
                }
                if (request.kind !== "trigger" && request.kind !== "project") {
                  throw new Error("Knowledge candidates kind must be trigger or project.");
                }
                if (request.activeProjectKeys?.length) {
                  throw new Error("Knowledge relies on the host to apply project-key filtering.");
                }
                if (request.message !== undefined) {
                  if (
                    request.kind !== "trigger" ||
                    context.authority.kind !== "session" ||
                    context.authority.audience?.kind !== "owner-private"
                  ) {
                    return { hits: [] };
                  }
                  const records = await runtime.client.call("messageCandidates", guarded, {
                    query: request.message,
                    limit: integer(request.limit, 10, 10),
                  });
                  return {
                    hits: records.map((r) => ({
                      reference: reference(r, runtime.vaultId),
                      excerpt: r.excerpt,
                      automaticRecall: { eligible: true },
                    })),
                  };
                }
                const limit = integer(request.limit, 48, 200);
                const candidates = await stores.recallRead(
                  runtime.vaultId,
                  "memoryCandidates",
                  guarded,
                  {
                    kind: request.kind,
                    limit,
                  },
                );
                const result = {
                  hits: candidates.records.map((record) => ({
                    reference: reference(record, runtime.vaultId),
                    excerpt: record.recall.summary,
                    source: "memory",
                    citations: [
                      {
                        label: `knowledge:${record.id}`,
                        reference: reference(record, runtime.vaultId),
                      },
                    ],
                    automaticRecall: {
                      eligible: true,
                      ...(record.recall.triggers?.length
                        ? { triggers: record.recall.triggers.join("\n") }
                        : {}),
                      ...(record.recall.importance !== undefined
                        ? { importance: record.recall.importance }
                        : {}),
                      ...(record.recall.projects?.length
                        ? { projectKeys: record.recall.projects }
                        : {}),
                    },
                  })),
                  coverage: candidates.complete ? ("complete" as const) : ("partial" as const),
                  warning:
                    "Approved private candidates only; partial coverage means validation issues, the requested limit or the response budget omitted candidates.",
                };
                while (!withinBudget(result) && result.hits.length) {
                  result.hits.pop();
                  result.coverage = "partial";
                }
                return result;
              },
              () => ({
                hits: [],
                coverage: "complete" as const,
                warning: "No approved private candidates in this unprovisioned store.",
              }),
              true,
              request.message !== undefined,
            ),
          health: async () => {
            const healthOnly = pinned.principal.healthOnly;
            try {
              return await run(
                false,
                async ({ client: storage }, guarded) => {
                  const facts = await storage.call("memoryHealth", guarded);
                  const status = !facts.ontology
                    ? ("unavailable" as const)
                    : facts.issues
                      ? ("degraded" as const)
                      : ("ready" as const);
                  if (healthOnly) {
                    return { status, message: "Knowledge vault readiness check." };
                  }
                  return {
                    status,
                    message:
                      "Scoped vault validation; keyword index readiness is checked on search.",
                    details: {
                      records: facts.records,
                      issues: facts.issues,
                      retrieval: "keyword",
                      index: "checked-on-search",
                      scope: guarded.scope.visibility,
                    },
                  };
                },
                () =>
                  healthOnly
                    ? { status: "ready" as const, message: "Knowledge vault readiness check." }
                    : {
                        status: "ready" as const,
                        message: "This agent's store is created on first authorized use.",
                        details: {
                          records: 0,
                          issues: 0,
                          retrieval: "keyword",
                          index: "checked-on-search",
                          scope: "private" as const,
                        },
                      },
                false,
              );
            } catch (error) {
              if (!healthOnly) {
                throw error;
              }
              lease();
              principal();
              return {
                status: "unavailable" as const,
                message: "Knowledge vault readiness unavailable.",
              };
            }
          },
          async close() {
            closed = true;
            await releaseCode?.();
          },
        },
      };
    },
    prepareReload({ retireRuntime }) {
      if (retireRuntime) {
        retiring = true;
      }
      return {
        drain: () => stores.drainAll(),
        resume() {
          if (retireRuntime) {
            retiring = false;
          }
        },
      };
    },
    async closeMemorySearchManager({ agentId }) {
      generations.set(agentId, (generations.get(agentId) ?? 0) + 1);
      const vaultId = stores.vaultFor(agentId);
      await (vaultId ? stores.running(vaultId)?.drain() : undefined);
    },
    async closeAllMemorySearchManagers() {
      for (const agentId of new Set([...generations.keys(), ...stores.agents()])) {
        generations.set(agentId, (generations.get(agentId) ?? 0) + 1);
      }
      await stores.drainAll();
    },
  };
}
