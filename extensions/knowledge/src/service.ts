import { createHash, randomUUID } from "node:crypto";
import type {
  FeatureHandlers,
  FeatureEventEmitter,
  FeatureInvocationContext,
} from "openclaw/plugin-sdk/feature-plugin";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { getResourceProfile } from "openclaw/plugin-sdk/resource-profile";
import {
  resolveToolResultBudget,
  toolResultFitsBudget,
  truncateUtf16Safe,
} from "openclaw/plugin-sdk/text-utility-runtime";
import { Check } from "typebox/value";
import { featurePrincipal, toolGrant, type VaultAccess } from "./access.js";
import { attachWorkspaceFile } from "./attachment-file.js";
import { chronicle, chronicleDay, chronicleSince, chronicleLastSeen } from "./chronicle.js";
import { contract, type FullOutputContract } from "./contract.js";
import { knowledgeLearnContribution } from "./learn-guidance.js";
import {
  RECORD_MAX_BYTES,
  BODY_INPUT_MAX_CHARS,
  TEXT_PAGE_MAX_CHARS,
  RECORD_RESPONSE_MAX_BYTES,
} from "./limits.js";
import { Maintenance } from "./maintenance.js";
import { buildKnowledgeMemoryFlushPlan } from "./memory-flush.js";
import {
  importClaimOccurrence,
  memoryImportDateCorrection,
  type CheckedMemorySource,
  type LanceDbMemorySource,
  type MemoryImportClaim,
  type MemoryImportItem,
} from "./memory-import-progress-contract.js";
import {
  assertMemoryImportPathsSelected,
  hasMemorySourceSelection,
  listDailyMemoryPaths,
  lanceDbImportAttribution,
  fitMemoryImportPassage,
  listLanceDbImportSources,
  memoryImportReader,
  resolveMemoryImportFile,
  resolveListedMemorySource,
  rejectMemoryImportInput,
  selectedMemoryFilePage,
  verifyMemoryImportSource,
} from "./memory-import-sources.js";
import { registerMemoryIndexHook } from "./memory-index-hook.js";
import { buildKnowledgeMemoryPrompt } from "./memory-prompt.js";
import { createKnowledgeMemoryRuntime } from "./memory-provider.js";
import { locatePluginFiles } from "./plugin-files.js";
import {
  deriveMemoryFlushRequestId,
  publicationRequestId,
  rememberRequest,
} from "./publication-request-id.js";
import { queryFreshness } from "./query-freshness.js";
import { registerRecallGateHook } from "./recall-gate-hook.js";
import { scribeById } from "./scribes-catalog.js";
import type { StorageOperations } from "./storage-host.js";
import { canonical, scopeKey } from "./storage-types.js";
import { createStoreOperations } from "./store-assignments.js";
import type { StoreRuntime } from "./store-runtime.js";
import { parsePolicy } from "./stores-config.js";
import type { StoreState } from "./stores-contract.js";
import { Stores } from "./stores.js";

type Handlers = FeatureHandlers<FullOutputContract>;
// StorageClient.call with its per-operation input tuple erased, for calls made with a generic Op.
type StorageCall<Op extends keyof StorageOperations> = (
  op: Op,
  access: VaultAccess,
  input?: unknown,
) => Promise<Awaited<ReturnType<StorageOperations[Op]>>>;
type StoreHandlers = Omit<
  Handlers,
  | "stores_snapshot"
  | "stores_change"
  | "stores_grant"
  | "stores_change_status"
  | "agent_query"
  | "agent_action"
  | "maintenance_status"
  | "scribe_preflight"
>;
const WRITE_TOOLS = new Set([
  "knowledge_remember",
  "knowledge_finish_conversation",
  "knowledge_memory_import_progress",
  "knowledge_scribe_checkpoint",
  "knowledge_relink",
  "knowledge_edit_body",
  "knowledge_extract_section",
  "knowledge_reconcile_evidence",
  "knowledge_save_page",
  "knowledge_correct",
  "knowledge_withdraw",
  "knowledge_supersede",
  "knowledge_merge",
  "knowledge_recall",
]);
const chatOnly = () =>
  new Error("Knowledge changes must be requested through chat and agent tools.");
const operatorOnly = () =>
  new Error(
    "Selecting an agent's store is an operator inspection; it is not available to agent tools.",
  );

const MAX_LITERAL_IMPORT_KEY_BYTES = 512;

export function createKnowledgeService(
  api: OpenClawPluginApi,
  events?: FeatureEventEmitter<typeof contract>,
): Handlers {
  // Metadata-only registration has no runtime entry and never starts storage.
  if (api.runtimeSource) {
    locatePluginFiles(api.runtimeSource);
  }
  const instanceId = randomUUID(),
    startedAt = new Date().toISOString();
  const policy = parsePolicy(api.pluginConfig);
  const stores = new Stores(api, policy, () => {
    try {
      events?.emit("changed", {});
    } catch {
      /* Reload/reconnect snapshots recover missed hints. */
    }
  });
  if (typeof api.registerMemoryCapability === "function") {
    api.registerMemoryCapability({
      providerRuntime: createKnowledgeMemoryRuntime(stores),
      recallToolNames: ["knowledge_grep", "knowledge_lookup", "knowledge_record"],
      // Every agent has an effective store, so every agent gets the guidance.
      // A read-only owner grant keeps save guidance out of that conversation's
      // prompt; its write tools still refuse. The session key only selects
      // guidance here, never access.
      promptBuilder: (params) =>
        buildKnowledgeMemoryPrompt({
          ...params,
          availableTools:
            policy.writesEnabled &&
            !(params.agentSessionKey && stores.grantFor(params.agentSessionKey) === "read")
              ? params.availableTools
              : new Set([...params.availableTools].filter((t) => !WRITE_TOOLS.has(t))),
        }),
      // The selected provider owns persistence through the host-completed resolver;
      // write-disabled installs suppress Memory Core's append-only file plan with an explicit null.
      providerFlushPlanResolver: () =>
        policy.writesEnabled ? buildKnowledgeMemoryFlushPlan() : null,
    });
  }
  // Write-disabled installs contribute no /learn guidance; Skill Workshop still can.
  if (policy.writesEnabled && typeof api.registerLearnContribution === "function") {
    api.registerLearnContribution(knowledgeLearnContribution);
  }
  if (typeof api.on === "function") {
    registerMemoryIndexHook(api, stores);
    if (policy.recallGate) {
      registerRecallGateHook(api, stores, policy.recallGate);
    }
  }
  const maintenance = new Maintenance(stores, {
    info: (m) => api.logger?.info?.(m),
    warn: (m) => api.logger?.warn?.(m),
  });
  // The host service scheduler owns maintenance timing for this service
  // lifetime; stop() retires its jobs. No cron job or conversation hook.
  api.registerService?.({
    apiVersion: 2,
    id: "knowledge:live-state",
    async start(ctx) {
      stores.start();
      if (ctx?.scheduler) {
        const scheduler = ctx.scheduler;
        if (getResourceProfile() === "lean") {
          stores.onFirstUse = () => {
            void maintenance
              .start(scheduler)
              .catch((error: unknown) => api.logger?.warn?.(String(error)));
          };
        } else {
          await maintenance.start(scheduler);
        }
      }
    },
    // Initialization and passes write through the registry, which closes only
    // after both have settled; the stores are fenced immediately.
    stop() {
      return stores.stop(maintenance.stop());
    },
  });
  // Instance disposal runs after the host drains admitted calls. Knowledge ends
  // for good and resolves only once its workers have exited and maintenance has
  // stopped, so a replacement generation never opens a store this one holds.
  api.lifecycle?.onDispose?.(() => stores.dispose(maintenance.stop()));

  /** Handlers bound to one operator viewing selection. Tools always resolve
   * their store from the host audience; `agent` only applies to operators. */
  const storeHandlers = (agent?: string): StoreHandlers => {
    const withStore = async <T>(
      context: FeatureInvocationContext,
      mode: "read" | "write" | "progress",
      work: (runtime: StoreRuntime, access: VaultAccess) => Promise<T>,
      options?: { whenEmpty?: () => T; requiredVisibility?: "private" },
    ): Promise<T> => {
      const write = mode !== "read";
      if (write && !policy.writesEnabled) {
        throw new Error("Knowledge writes are disabled.");
      }
      const opened = await stores.open(
        featurePrincipal(
          context,
          policy.operatorRead,
          write,
          agent ?? stores.defaultAgent(),
          stores.grantFor,
          options?.requiredVisibility,
        ),
        { provision: context.source === "tool" },
        stores.incarnation,
      );
      if (opened.kind !== "ready") {
        if (opened.kind === "unprovisioned" && options?.whenEmpty) {
          return options.whenEmpty();
        }
        throw new Error(opened.message);
      }
      const access = {
        ...opened.access,
        ...(context.source === "tool" &&
        context.tool.sessionKey &&
        context.tool.sessionId &&
        context.toolCallId
          ? {
              activity: {
                sessionKey: context.tool.sessionKey,
                sessionId: context.tool.sessionId,
                toolCallId: context.toolCallId,
                operation: "knowledge",
                at: new Date().toISOString(),
              },
            }
          : {}),
      };
      const result = await work(opened.runtime, access);
      if (mode === "write" && opened.access.scope.visibility === "private") {
        opened.runtime.client.invalidate();
      }
      return result;
    };
    const use: typeof withStore = (context, mode, work, options) =>
      withStore(
        context,
        mode,
        (runtime, access) => runtime.enqueue(access.assertCurrent, () => work(runtime, access)),
        options,
      );
    // A plain storage call: one worker operation in the resolved store.
    const call =
      <Op extends keyof StorageOperations, I = unknown>(
        op: Op,
        write = false,
        whenEmpty?: (input: I) => Awaited<ReturnType<StorageOperations[Op]>>,
      ) =>
      (input: I, context: FeatureInvocationContext) =>
        use(
          context,
          write ? "write" : "read",
          (runtime, access) =>
            // SAFETY: the host validated input against this operation's schema; erases the per-Op rest tuple.
            (runtime.client.call as StorageCall<Op>)(op, access, input),
          whenEmpty && { whenEmpty: () => whenEmpty(input) },
        );
    // Agent-only changes reject (never throw synchronously) for other callers.
    const agentChange =
      <Op extends keyof StorageOperations>(op: Op) =>
      (input: unknown, context: FeatureInvocationContext) =>
        context.source !== "tool" ? Promise.reject(chatOnly()) : call(op, true)(input, context);
    const authored =
      <Op extends "save" | "createClaim" | "createRelationship">(op: Op) =>
      (input: unknown, context: FeatureInvocationContext) =>
        use(context, "write", (runtime, access) =>
          // SAFETY: the host validated input against this operation's schema; erases the per-Op rest tuple.
          (runtime.client.call as StorageCall<Op>)(op, access, {
            value: input,
            actor: context.source === "tool" ? "agent" : "operator",
          }),
        );
    const now = () => new Date().toISOString();
    return {
      session_activity: (input, context) =>
        context.source !== "session-action"
          ? Promise.reject(operatorOnly())
          : call("sessionActivity", false, () => ({ upper: 0, nextBefore: null, items: [] }))(
              input,
              context,
            ),
      verify: call("verify"),
      source_check: call("sourceCheck"),
      publish_batch: agentChange("batch"),
      annotate: agentChange("annotate"),
      reconcile_evidence: agentChange("reconcileEvidence"),
      edit_body: agentChange("editBody"),
      extract_section: agentChange("extractSection"),
      timeline: call("timeline", false, chronicle),
      chronicle_day: call("chronicleDay", false, chronicleDay),
      chronicle_since: call("chronicleSince", false, chronicleSince),
      chronicle_last_seen: call("chronicleLastSeen", false, chronicleLastSeen),
      recent: call("recent", false, () => ({ items: [], upperSequence: 0, nextBefore: null })),
      attach: call("attach", true),
      attach_file: (input, context) =>
        use(context, "write", (runtime, access) =>
          attachWorkspaceFile(input, context, access.assertCurrent, (chunk) =>
            runtime.client.call("attach", access, chunk),
          ),
        ),
      attachment: call("attachment"),
      evidence_read: call("evidenceRead"),
      // Inside a host pre-compaction flush, a missing requestId is derived from
      // the flush and title so the flush's retries replay instead of duplicating.
      save_page: (input, context) => {
        const flushId = context.source === "tool" ? context.tool.memoryFlush?.flushId : undefined;
        if (input.requestId === undefined && !flushId) {
          return Promise.reject(
            new Error(
              "knowledge_save_page requires requestId outside a host pre-compaction memory flush.",
            ),
          );
        }
        return authored("save")(
          {
            ...input,
            requestId: input.requestId ?? deriveMemoryFlushRequestId(flushId!, input.title),
          },
          context,
        );
      },
      remember: async (input, context) => {
        if (context.source !== "tool") {
          throw chatOnly();
        }
        const request = rememberRequest(input, context);
        try {
          return await call("remember", true)(request, context);
        } catch (error) {
          if (
            input.requestId !== undefined ||
            !(error instanceof Error) ||
            context.signal?.aborted
          ) {
            throw error;
          }
          const recovery = request.legacyFlushRequestId
            ? "If acceptance is uncertain, the original host flush can redeliver the same input."
            : `This call used request ID ${request.value.requestId}. If acceptance is uncertain, check this ID with knowledge_mutation. Use knowledge_resume for an accepted receipt.`;
          throw new Error(`${error.message} ${recovery}`, {
            cause: error,
          });
        }
      },
      plan_conversations: (input, context) => {
        if (context.source !== "tool") {
          return Promise.reject(chatOnly());
        }
        const listed = context.tool.toolBindings?.knowledge_plan_conversations;
        const sources =
          typeof listed === "function"
            ? input.sources.filter((row) => listed(row.sessionKey, row.updatedAt) === true)
            : input.sources;
        return call("planConversations")({ sources }, context);
      },
      finish_conversation: async (input, context) => {
        if (context.source !== "tool") {
          throw chatOnly();
        }
        const window = context.tool.toolBindings?.knowledge_finish_conversation;
        const observed: unknown =
          typeof window === "function" ? window(input.sessionKey, input.through) : undefined;
        return {
          ...(await agentChange("finishConversation")(
            {
              input,
              ...(typeof observed === "number" ? { listedAt: observed } : {}),
              recoverOnly: observed === "covered",
            },
            context,
          )),
          sessionKey: input.sessionKey,
          through: input.through,
        };
      },
      memory_import_progress: async (input, context) => {
        if (context.source !== "tool") {
          throw chatOnly();
        }
        const tool = context.tool;
        const selection = tool.toolBindings?.knowledge_scribe;
        const check = input.operation === "check" ? input : undefined;
        const target = "file" in input ? input.file : undefined;
        const dbCheck =
          check && (target?.path === "lancedb" || target?.path.startsWith("lancedb:"));
        const idFilter =
          dbCheck && target?.path.startsWith("lancedb:")
            ? target.path.slice("lancedb:".length)
            : undefined;
        const reference = check ? undefined : target;
        const sourcePath = reference?.path;
        const fromRow = sourcePath?.startsWith("lancedb:");
        const decision = "result" in input ? input.result : undefined;
        const batch = decision && "items" in decision ? decision : undefined;
        const suppliedPassage = batch?.excerpt;
        const passage = fromRow && suppliedPassage ? Number(suppliedPassage.slice(1)) : 1;
        const outcomes: readonly MemoryImportItem[] | undefined = batch?.items;
        const dateCorrection = outcomes && memoryImportDateCorrection(outcomes);
        if (dateCorrection) {
          return rejectMemoryImportInput(tool, dateCorrection);
        }
        const claims = outcomes?.filter((item): item is MemoryImportClaim => item.kind !== "skip");
        const learning = claims?.length
          ? {
              items: fromRow ? claims : claims.map((claim) => importClaimOccurrence(claim)),
              excerpt: fromRow ? undefined : suppliedPassage,
            }
          : undefined;
        const reviewReason = (
          decision && "noDurableFacts" in decision && decision.noDurableFacts
            ? decision.noDurableFacts
            : claims?.length === 0
              ? batch?.items[0]?.text
              : undefined
        )?.trim();
        if (fromRow && !/^#[1-9][0-9]*$/.test(suppliedPassage ?? "")) {
          return rejectMemoryImportInput(
            tool,
            "Use the displayed passage number for this saved memory.",
          );
        }
        let finishedPassage: number | undefined;
        const observe = tool.toolBindings?.knowledge_memory_import_progress;
        let observedFile: CheckedMemorySource | undefined;
        let requestedFiles = check?.files;
        if (check && target && target.path !== "workspace") {
          requestedFiles = dbCheck ? undefined : [target];
        }
        let dailyInventory: Promise<string[] | undefined> | undefined;
        const listDaily = () => (dailyInventory ??= listDailyMemoryPaths(tool, context.signal));
        assertMemoryImportPathsSelected(
          selection,
          dbCheck
            ? ["lancedb:"]
            : sourcePath
              ? [sourcePath]
              : (requestedFiles ?? []).map((file) => file.path),
        );
        if (
          hasMemorySourceSelection(selection) &&
          (check
            ? decision
            : !decision ||
              sourcePath === "workspace" ||
              sourcePath === "lancedb" ||
              ("files" in input && input.files?.length) ||
              ("cursor" in input && input.cursor !== undefined))
        ) {
          return rejectMemoryImportInput(
            tool,
            "A check reads an inventory or file. A write cannot complete without a source outcome. Send save or complete with one displayed file, result.excerpt and result.items.",
          );
        }
        const result = await withStore(
          context,
          learning ? "write" : "progress",
          async (runtime, access) => {
            let workspaceCursor: string | undefined;
            if (check && !dbCheck && requestedFiles === undefined) {
              const selected = await selectedMemoryFilePage(selection, check.cursor, listDaily);
              requestedFiles = selected.paths.map((path) => ({ path }));
              workspaceCursor = selected.nextCursor;
            }
            const page = dbCheck
              ? await listLanceDbImportSources(tool, check.cursor, context.signal, idFilter)
              : undefined;
            if (page && !page.files.length) {
              return { ...page, completed: [] };
            }
            const listedSource =
              sourcePath && batch
                ? await resolveListedMemorySource(sourcePath, passage, observe)
                : undefined;
            if (batch && reference?.sha256 && reference.sha256 !== listedSource?.sha256) {
              return rejectMemoryImportInput(
                tool,
                "The supplied hash differs from the current listing. Check the source again and use its displayed reference.",
              );
            }
            if (fromRow && !listedSource) {
              throw new Error(
                "List this agent’s saved memories and use the indicated row and passage.",
              );
            }
            if (batch && input.operation === "complete" && !listedSource) {
              throw new Error("List this workspace source again before completing it.");
            }
            const sourceFile: CheckedMemorySource | undefined =
              listedSource ??
              (reference && { path: reference.path, sha256: reference.sha256 ?? undefined });
            observedFile = sourceFile;
            const checkpointHash = input.operation === "complete" ? sourceFile?.sha256 : undefined;
            let row: LanceDbMemorySource | undefined;
            if (sourceFile && decision) {
              if (
                !hasMemorySourceSelection(selection) ||
                (learning && sourceFile.path === "DREAMS.md")
              ) {
                throw new Error(
                  "Use the existing file-only or Dreaming diary workflow for this source.",
                );
              }
              const verified = await verifyMemoryImportSource(
                tool,
                sourceFile,
                learning?.excerpt ?? (fromRow ? undefined : suppliedPassage || undefined),
                context.signal,
              );
              observedFile = verified.file;
              row = verified.row;
            }
            const range = listedSource?.range;
            const excerpt = row && range ? row.text.slice(...range) : learning?.excerpt;
            if (row && range && checkpointHash && range[1] < row.text.length) {
              finishedPassage = passage;
            }
            const publication =
              learning && excerpt !== undefined ? { excerpt, items: learning.items } : undefined;
            return await runtime.enqueue(access.assertCurrent, async () => {
              const progress = api.runtime.state.openKeyedStoreV2<string>(
                { namespace: "memory-import-progress", retention: "retained" },
                { assertCurrent: access.assertCurrent },
              );
              const key = (path: string) => {
                const literal = JSON.stringify([
                  runtime.vaultId,
                  access.agentId,
                  scopeKey(access.scope),
                  path,
                ]);
                return path.startsWith("lancedb:") &&
                  Buffer.byteLength(literal) > MAX_LITERAL_IMPORT_KEY_BYTES
                  ? `sha256:${createHash("sha256").update(literal).digest("hex")}`
                  : literal;
              };
              if (sourceFile) {
                const { path, sha256 } = sourceFile;
                const sourceKey = key(path);
                if (sha256 && (await progress.lookup(sourceKey)) === sha256) {
                  return { completed: [path], unchanged: true as const };
                }
                if (fromRow && !range) {
                  throw new Error("Check this saved memory again before completing it.");
                }
                if (
                  !publication &&
                  !reviewReason &&
                  path !== "DREAMS.md" &&
                  hasMemorySourceSelection(selection)
                ) {
                  throw new Error(
                    `Cannot complete ${path} without a source outcome. Use the displayed passage to save its facts or supply a specific reason for finding none.`,
                  );
                }
                let counts;
                if (publication) {
                  const requestId = publicationRequestId(
                    canonical(["memory-import", sourceKey, sha256, publication]),
                  );
                  let { items } = publication;
                  let attribution = path;
                  if (row) {
                    const createdAt = new Date(row.createdAt).toISOString();
                    const { category } = row;
                    attribution = lanceDbImportAttribution(path, category, createdAt);
                    items = items.map((item) => ({
                      ...importClaimOccurrence(item, createdAt),
                      kind:
                        category === "fact" || category === "preference" || category === "decision"
                          ? category
                          : item.kind,
                    }));
                  }
                  const saved = await runtime.client.call("remember", access, {
                    value: { ...publication, items, attribution, requestId },
                  });
                  if (
                    saved.items.length !== items.length ||
                    (saved.receipt && saved.receipt.state !== "published")
                  ) {
                    throw new Error(
                      `Knowledge has not confirmed every item for ${path}. Check request ${requestId} before retrying. Its checkpoint has not advanced.`,
                    );
                  }
                  const inserted = saved.items.filter((item) => item.status === "inserted").length;
                  counts = { saved: inserted, alreadyKnown: saved.items.length - inserted };
                }
                if (!checkpointHash || finishedPassage) {
                  return {
                    completed: [],
                    ...counts,
                    ...(reviewReason ? { noDurableFacts: reviewReason } : {}),
                  };
                }
                await progress.register(sourceKey, checkpointHash);
                return {
                  completed: [path],
                  ...counts,
                  ...(reviewReason ? { noDurableFacts: reviewReason } : {}),
                };
              }
              const files: CheckedMemorySource[] = page?.files ?? [];
              if (requestedFiles) {
                for (const file of requestedFiles) {
                  const resolved = await resolveMemoryImportFile(file, tool, context.signal);
                  if (resolved) {
                    files.push(resolved);
                  }
                }
              }
              const hashes = await progress.lookupMany(files.map((file) => key(file.path)));
              const completed: string[] = [];
              for (const [index, file] of files.entries()) {
                const current = hashes[index]!;
                if (!current.ok) {
                  throw current.error;
                }
                if (file.sha256 !== undefined && current.value === file.sha256) {
                  completed.push(file.path);
                  delete file.text;
                }
              }
              return {
                ...page,
                ...(workspaceCursor ? { nextCursor: workspaceCursor } : {}),
                files,
                completed,
              };
            });
          },
          { requiredVisibility: "private" },
        );
        const reader = memoryImportReader(tool);
        const contextWindow = tool.toolBindings?.knowledge_memory_import_context_window;
        const budget = resolveToolResultBudget(
          typeof contextWindow === "number" ? contextWindow : undefined,
        );
        const output =
          dbCheck && "files" in result
            ? { ...result, files: result.files?.map(({ path }) => ({ path })) }
            : result;
        let source: { path: string; passage: string; text: string } | undefined;
        let nextAction: unknown;
        if (typeof observe === "function") {
          nextAction = await observe(
            dbCheck
              ? idFilter === undefined
                ? { ...result, lanceDbPageCursor: check.cursor ?? null }
                : { ...result, lanceDbLookup: true }
              : check
                ? {
                    ...result,
                    expectsLanceDb: tool.toolBindings?.knowledge_memory_import_expects_lancedb,
                  }
                : finishedPassage
                  ? { ...result, finishedPassage }
                  : result,
            observedFile,
            requestedFiles?.map((file) => file.path),
            listDaily,
            reader
              ? (path: string, nextPassage: number, remaining: string, action: string) => {
                  const shown = { path, passage: `#${nextPassage}` };
                  const text = fitMemoryImportPassage(remaining, budget, (excerpt) =>
                    JSON.stringify({
                      ...output,
                      nextAction: action,
                      source: { ...shown, text: excerpt },
                    }),
                  );
                  source = { ...shown, text };
                  return text.length;
                }
              : undefined,
          );
        }
        if (
          input.operation === "save" &&
          learning?.excerpt !== undefined &&
          observedFile?.sha256 &&
          "saved" in result &&
          !source
        ) {
          const next = {
            ...output,
            nextAction:
              "If this was the last batch, call knowledge_memory_import_progress with nextCall exactly as shown. Otherwise save the next batch.",
            nextCall: {
              operation: "complete" as const,
              file: { path: observedFile.path, sha256: observedFile.sha256 },
              result: { excerpt: learning.excerpt, items: learning.items },
            },
          };
          if (budget && toolResultFitsBudget(JSON.stringify(next), budget)) {
            return next;
          }
        }
        return typeof nextAction === "string"
          ? { ...output, nextAction, ...(source && { source }) }
          : output;
      },
      scribe_checkpoint: (input, context) =>
        context.source !== "tool"
          ? Promise.reject(chatOnly())
          : use(context, input.operation === "read" ? "read" : "progress", (runtime, access) =>
              runtime.client.call("scribeCheckpoint", access, input),
            ),
      relink: (input, context) =>
        input.dryRun
          ? context.source !== "tool"
            ? Promise.reject(chatOnly())
            : call("relink")(input, context)
          : agentChange("relink")(input, context),
      create_claim: authored("createClaim"),
      create_relationship: authored("createRelationship"),
      correct: agentChange("correct"),
      withdraw: agentChange("withdraw"),
      supersede: agentChange("supersede"),
      merge: agentChange("merge"),
      unmerge: agentChange("unmerge"),
      recall: async (input, context) => {
        if (context.source !== "tool") {
          throw new Error(
            "Automatic recall approval is available only through an agent tool call; browser and operator actions are not allowed.",
          );
        }
        // The owner's own conversations approve recall, and so do conversations
        // the owner let save to private knowledge; a read-only grant refuses
        // below like any other save. Grants load with the registry.
        await stores.ensure();
        if (
          context.tool.memoryAudience?.kind !== "owner-private" &&
          !toolGrant(context, stores.grantFor)
        ) {
          throw new Error(
            "Automatic recall approval requires the owner's private memory audience or an owner grant to read and save private knowledge.",
          );
        }
        return use(context, "write", (runtime, access) =>
          runtime.client.call("recall", access, input),
        );
      },
      connections_detail: call("connections"),
      resume: (input, context) =>
        use(context, "write", (runtime, access) =>
          runtime.client.call("resume", access, { requestId: input.requestId }),
        ),
      revision: call("revision"),
      mutation: call("mutation"),
      history: call("history", false, () => ({
        entries: [],
        mutations: [],
        nextOffset: null,
        git: { state: "idle" as const, pending: 0, message: "Nothing saved here yet." },
      })),
      status: async (_, context) => {
        const opened = await stores.open(
          featurePrincipal(
            context,
            policy.operatorRead,
            false,
            agent ?? stores.defaultAgent(),
            stores.grantFor,
          ),
          { provision: false },
          stores.incarnation,
        );
        const base = {
          service: "knowledge" as const,
          phase: policy.writesEnabled
            ? ("structured-writes" as const)
            : ("read-only-explorer" as const),
          backendRevision: "memory-provider-v2-2+stores-v1+capacity-v1",
          instanceId,
          startedAt,
          limits: {
            recordBytes: RECORD_MAX_BYTES,
            bodyInputChars: BODY_INPUT_MAX_CHARS,
            textPageChars: TEXT_PAGE_MAX_CHARS,
            recordResponseBytes: RECORD_RESPONSE_MAX_BYTES,
          },
        };
        // Whether this caller may write here: the plugin gate plus its own grant.
        const canWrite =
          policy.writesEnabled &&
          ((context.source === "tool" && toolGrant(context, stores.grantFor) !== "read") ||
            (context.source === "session-action" &&
              Boolean(
                context.action.client?.scopes.some(
                  (s: string) => s === "operator.write" || s === "operator.admin",
                ),
              )));
        const partition = opened.kind === "ready" ? opened.access.scope : opened.scope;
        const scope =
          partition.visibility === "conversation"
            ? `conversation:${partition.sessionId}`
            : "private";
        const notReady = (
          agentId: string,
          store: Exclude<StoreState, "ready">,
          message: string,
        ) => ({
          ...base,
          checkedAt: now(),
          vault: "",
          agent: agentId,
          store,
          scope,
          // A never-written store is created by the caller's first Knowledge tool
          // call, so it reports the access that call will have. Any other
          // non-ready store cannot take writes.
          writesEnabled: store === "unprovisioned" && canWrite,
          live: "stopped" as const,
          records: 0,
          validRecords: 0,
          definitions: 0,
          ontologyAvailable: false,
          ontologyFingerprint: "",
          issues: 0,
          message: truncateUtf16Safe(message, 300),
        });
        if (opened.kind !== "ready") {
          return notReady(opened.agentId, opened.kind, opened.message);
        }
        const { runtime, access } = opened;
        let catalog;
        try {
          catalog = await runtime.enqueue(access.assertCurrent, () =>
            runtime.client.call("catalog", access),
          );
        } catch (e) {
          // A provisioned store that fails its identity checks is reported, never replaced.
          // SAFETY: the store runtime and storage client reject only with Error objects.
          if (!(e as Error).message.includes("identity or storage is unavailable")) {
            throw e;
          }
          return notReady(
            access.agentId,
            "unavailable",
            // SAFETY: the store runtime and storage client reject only with Error objects.
            `This store couldn't be opened. ${(e as Error).message}`,
          );
        }
        return {
          ...base,
          checkedAt: catalog.checkedAt,
          vault: runtime.vaultId,
          agent: access.agentId,
          store: "ready" as const,
          scope,
          writesEnabled: canWrite,
          live: scope === "private" ? runtime.client.liveState : "stopped",
          snapshot: catalog.snapshot,
          records: catalog.records,
          validRecords: catalog.records,
          definitions: catalog.definitions,
          ontologyAvailable: catalog.ontologyAvailable,
          ontologyFingerprint: catalog.ontologyFingerprint,
          issues: catalog.issues,
        };
      },
      grep: call("search"),
      lookup: call("lookup"),
      records_detail: call("records", false, () => ({
        facets: { kinds: {}, origins: {} },
        records: [],
        total: 0,
        offset: 0,
        nextOffset: null,
        freshness: queryFreshness(now()),
      })),
      record_detail: call("record"),
      ontology: call("ontology"),
      diagnostics: call("diagnostics", false, () => ({
        issues: [],
        total: 0,
        truncated: false,
        checkedAt: now(),
      })),
    };
  };

  const defaults = storeHandlers();
  // Operator-only proxy: run one ordinary operation against a selected agent's
  // effective store. Validates the inner input and output with the operation's
  // own schemas, and never serves agent tools.
  const proxy =
    (kind: "query" | "action") =>
    async (
      input: { agent: string; operation: string; input: unknown },
      context: FeatureInvocationContext,
    ) => {
      if (context.source !== "session-action") {
        throw operatorOnly();
      }
      // SAFETY: an unknown name reads undefined, which the membership check below rejects.
      const operation = contract.operations[input.operation as keyof StoreHandlers];
      if (!operation || !(input.operation in defaults) || operation.kind !== kind) {
        throw new Error(`Unknown ${kind} operation: ${input.operation}.`);
      }
      await stores.ensure();
      if (!stores.agents().includes(input.agent)) {
        throw new Error("Unknown agent.");
      }
      const schema = "direct" in operation ? operation.direct : operation;
      if (!Check(schema.input, input.input)) {
        throw new Error(`Invalid input for ${input.operation}.`);
      }
      // SAFETY: input.operation is a StoreHandlers key (checked above); input.input passed its own schema.
      const handler = storeHandlers(input.agent)[input.operation as keyof StoreHandlers] as (
        input: unknown,
        context: FeatureInvocationContext,
      ) => Promise<unknown>;
      const output = await handler(input.input, context);
      if (!Check(schema.output, output)) {
        throw new Error(`Invalid output from ${input.operation}.`);
      }
      return output;
    };
  // Operator inspection of the plugin-wide maintenance schedule and last pass.
  const maintenance_status = async (_: unknown, context: FeatureInvocationContext) => {
    if (
      context.source !== "session-action" ||
      !policy.operatorRead ||
      !context.action.client?.connId ||
      !context.action.client.scopes.some(
        (s) => s === "operator.read" || s === "operator.write" || s === "operator.admin",
      )
    ) {
      throw new Error("Maintenance status is available to authorized operators only.");
    }
    await stores.ensure();
    return maintenance.status();
  };
  return {
    ...defaults,
    ...createStoreOperations(stores),
    agent_query: proxy("query"),
    agent_action: proxy("action"),
    maintenance_status,
    scribe_preflight: async (input, context) => {
      if (context.source !== "session-action") {
        throw operatorOnly();
      }
      if (
        !stores.agents().includes(input.agent) ||
        context.action.client?.allowsAgent?.(input.agent) === false
      ) {
        throw new Error("Scribe tool checks are unavailable for this agent.");
      }
      const required = scribeById(input.scribe)?.requiredTools;
      if (!required) {
        throw new Error("Unknown Scribe preflight.");
      }
      const target = { agentId: input.agent };
      const reports = await Promise.all([
        api.runtime.agent.explainToolAvailability({ ...target, toolNames: required.core }),
        api.runtime.agent.explainToolAvailability({
          ...target,
          toolNames: required.knowledge,
          pluginId: "knowledge",
        }),
      ]);
      return {
        missing: reports.flatMap((report) =>
          report.tools.filter((tool) => !tool.available).map((tool) => tool.name),
        ),
      };
    },
  };
}
