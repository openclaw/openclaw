import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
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
import { attachmentWorkspace, featurePrincipal, toolGrant, type VaultAccess } from "./access.js";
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
  workspaceImportClaimDates,
  type CheckedMemorySource,
  type MemoryImportClaim,
  type MemoryImportItem,
} from "./memory-import-progress-contract.js";
import {
  assertMemoryImportPathsSelected,
  hasMemorySourceSelection,
  listDailyMemoryPaths,
  importLanceDbMemories,
  listLanceDbImportSources,
  resolveMemoryImportFile,
  resolveListedMemorySource,
  rejectMemoryImportInput,
  selectedMemoryFilePage,
  verifyMemoryImportSource,
} from "./memory-import-sources.js";
import { registerMemoryIndexHook } from "./memory-index-hook.js";
import { buildKnowledgeMemoryPrompt } from "./memory-prompt.js";
import { createKnowledgeMemoryRuntime } from "./memory-provider.js";
import { recordPageTarget } from "./page-location.js";
import { locatePluginFiles } from "./plugin-files.js";
import {
  deriveMemoryFlushRequestId,
  publicationRequestId,
  rememberRequest,
} from "./publication-request-id.js";
import { queryFreshness } from "./query-freshness.js";
import { registerRecallGateHook } from "./recall-gate-hook.js";
import { NOTHING_SAVED } from "./remember-contract.js";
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
        signal: context.source === "tool" ? context.signal : undefined,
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
        (runtime, access) =>
          runtime.enqueue(access.assertCurrent, () => work(runtime, access), {
            signal: access.signal,
          }),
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
        use(context, "write", async (runtime, access) => {
          const { attachWorkspaceFile } = await import("./attachment-file.js");
          return attachWorkspaceFile(input, context, access.assertCurrent, (chunk) =>
            runtime.client.call("attach", access, chunk),
          );
        }),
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
          return await use(context, "write", async (runtime, access) => {
            const authoredExcerpt =
              typeof input.attribution === "string" ||
              input.items.some((item) => item.origin === "user_belief")
                ? (context.tool.resolveUserMessageExcerpt?.(input.excerpt) ?? null)
                : undefined;
            return runtime.client.call("remember", access, {
              ...request,
              authoredExcerpt,
              workspace:
                typeof input.attribution !== "string" && "filePath" in input.attribution
                  ? attachmentWorkspace(context.tool)
                  : undefined,
            });
          });
        } catch (error) {
          if (
            input.requestId !== undefined ||
            !(error instanceof Error) ||
            error.message.startsWith(NOTHING_SAVED) ||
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
        const observe = tool.toolBindings?.knowledge_memory_import_progress;
        const workspace = tool.fsPolicy?.root ?? tool.workspaceDir;
        const sourceRoot =
          tool.sandbox?.workspaceDir ??
          (!tool.sandboxed && workspace ? resolve(workspace) : undefined);
        const selection = tool.toolBindings?.knowledge_scribe;
        const savedMemoryImport =
          tool.toolBindings?.knowledge_memory_import_expects_lancedb === true;
        const check = input.operation === "check" ? input : undefined;
        const target = "file" in input ? input.file : undefined;
        const dbCheck = check && target?.path === "lancedb";
        if (input.operation === "import") {
          if (
            !hasMemorySourceSelection(selection) ||
            !selection.sources.includes("memory-md") ||
            target?.path !== "lancedb" ||
            target.sha256 ||
            input.readReceipt !== undefined ||
            input.result ||
            input.files ||
            input.cursor !== undefined
          ) {
            return rejectMemoryImportInput(
              tool,
              "Import requires the selected saved memories and only the lancedb source.",
            );
          }
          const result = await withStore(
            context,
            "write",
            (runtime, access) => importLanceDbMemories(tool, runtime, access, context.signal),
            { requiredVisibility: "private" },
          );
          const nextAction = typeof observe === "function" ? await observe(result) : undefined;
          return typeof nextAction === "string" ? { ...result, nextAction } : result;
        }
        const reference = check ? undefined : target;
        const sourcePath = reference?.path;
        const decision = "result" in input ? input.result : undefined;
        const batch = decision && "items" in decision ? decision : undefined;
        const suppliedPassage = batch?.excerpt;
        const outcomes: readonly MemoryImportItem[] | undefined = batch?.items;
        const claims = outcomes?.filter((item): item is MemoryImportClaim => item.kind !== "skip");
        const learning = claims?.length
          ? await workspaceImportClaimDates(claims, suppliedPassage ?? "")
          : undefined;
        const reviewReason = (
          decision && "noDurableFacts" in decision && decision.noDurableFacts
            ? decision.noDurableFacts
            : claims?.length === 0
              ? batch?.items[0]?.text
              : undefined
        )?.trim();
        let observedFile: CheckedMemorySource | undefined;
        let requestedFiles = check?.files;
        if (check && target && target.path !== "workspace") {
          if (check.files?.length || check.cursor !== undefined) {
            return rejectMemoryImportInput(
              tool,
              "Use the workspace inventory for a list or cursor. To check one source, send only its path.",
            );
          }
          requestedFiles = dbCheck ? undefined : [{ path: target.path }];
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
          savedMemoryImport &&
          (check
            ? decision
            : (!decision && (input.operation !== "complete" || sourcePath !== "DREAMS.md")) ||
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
              ? await listLanceDbImportSources(tool, check.cursor, context.signal)
              : undefined;
            if (page) {
              return page.lanceDbStatus
                ? { lanceDbStatus: page.lanceDbStatus, completed: [] }
                : { completed: [] };
            }
            const needsListing = Boolean(batch) || savedMemoryImport;
            const listedSource =
              sourcePath && needsListing
                ? await resolveListedMemorySource(sourcePath, observe)
                : undefined;
            if (listedSource && reference?.sha256 && reference.sha256 !== listedSource.sha256) {
              return rejectMemoryImportInput(
                tool,
                "The supplied hash differs from the current listing. Check the source again and use its displayed reference.",
              );
            }
            if (needsListing && input.operation === "complete" && !listedSource) {
              throw new Error("List this workspace source again before completing it.");
            }
            const sourceFile: CheckedMemorySource | undefined =
              listedSource ??
              (reference && { path: reference.path, sha256: reference.sha256 ?? undefined });
            observedFile = sourceFile;
            const checkpointHash = input.operation === "complete" ? sourceFile?.sha256 : undefined;
            if (sourceFile && decision) {
              if (
                !hasMemorySourceSelection(selection) ||
                (learning && sourceFile.path === "DREAMS.md")
              ) {
                throw new Error(
                  "Use the existing file-only or Dreaming diary workflow for this source.",
                );
              }
              observedFile = await verifyMemoryImportSource(
                tool,
                sourceFile,
                suppliedPassage || undefined,
                context.signal,
              );
            }
            return await runtime.enqueue(access.assertCurrent, async () => {
              const progress = api.runtime.state.openKeyedStoreV2<string>(
                { namespace: "memory-import-progress", retention: "retained" },
                { assertCurrent: access.assertCurrent },
              );
              const key = (path: string) => {
                return JSON.stringify([
                  runtime.vaultId,
                  access.agentId,
                  scopeKey(access.scope),
                  path,
                ]);
              };
              if (sourceFile) {
                const { path, sha256 } = sourceFile;
                const sourceKey = key(path);
                if (sha256 && (await progress.lookup(sourceKey)) === sha256) {
                  return { completed: [path], unchanged: true as const };
                }
                if (
                  !learning &&
                  !reviewReason &&
                  path !== "DREAMS.md" &&
                  hasMemorySourceSelection(selection)
                ) {
                  throw new Error(
                    `Cannot complete ${path} without a source outcome. Pass result.excerpt and result.items to save its facts, including facts already known. For a source with no durable facts, give a specific result.noDurableFacts reason.`,
                  );
                }
                if (input.operation === "complete") {
                  const read: unknown =
                    typeof observe === "function" &&
                    (await observe({
                      completed: [],
                      requireRead: sourceFile,
                      completion: input,
                      sourceRoot,
                    }));
                  if (read !== true) {
                    return {
                      completed: [],
                      nextAction:
                        typeof read === "string"
                          ? read
                          : "The source read could not be confirmed. Leave this file pending and report the incomplete import.",
                    };
                  }
                  if (!decision && hasMemorySourceSelection(selection)) {
                    await verifyMemoryImportSource(tool, sourceFile, undefined, context.signal);
                  }
                }
                for (const [index, claim] of (learning ?? []).entries()) {
                  if (!claim.needsClause) {
                    continue;
                  }
                  if (claim.unsupportedTextDate) {
                    const { value, wording } = claim.unsupportedTextDate;
                    return {
                      completed: [],
                      nextAction: `Item ${index + 1} puts ${value} in its text without a supporting date for that event. Remove that date from this item's text and date fields. Use the undated source wording when supplied. Keep the other facts in separate items, with occurred_at and a verbatim date_clause for each dated event.`,
                      ...(wording && { excerpt: wording }),
                    };
                  }
                  return {
                    completed: [],
                    excerpt: suppliedPassage,
                    nextAction: `Retry item ${index + 1}. Copy date_clause word for word from the verified excerpt, including the event, its date and any deadline or validity wording. Keep this item's wording if it is supported. If the whole excerpt is its dated clause, copy it unchanged as date_clause. Keep other facts separate and omit dates that belong to another event.`,
                  };
                }
                let counts;
                if (learning && suppliedPassage !== undefined) {
                  let saved = 0;
                  let alreadyKnown = 0;
                  const groups = new Map<string, MemoryImportClaim[]>();
                  for (const {
                    clause,
                    item: { date_clause: _clause, ...item },
                  } of learning) {
                    const excerpt = clause ?? suppliedPassage;
                    const group = groups.get(excerpt);
                    if (group) {
                      group.push(item);
                    } else {
                      groups.set(excerpt, [item]);
                    }
                  }
                  for (const [excerpt, items] of groups) {
                    const publication = { excerpt, items };
                    const requestId = publicationRequestId(
                      canonical(["memory-import", sourceKey, sha256, publication]),
                    );
                    const write = await runtime.client.call("remember", access, {
                      value: { ...publication, attribution: path, requestId },
                    });
                    if (
                      write.items.length !== items.length ||
                      (write.receipt && write.receipt.state !== "published")
                    ) {
                      throw new Error(
                        `Knowledge has not confirmed every item for ${path}. Check request ${requestId} before retrying. Its checkpoint has not advanced.`,
                      );
                    }
                    const inserted = write.items.filter(
                      (item) => item.status === "inserted",
                    ).length;
                    saved += inserted;
                    alreadyKnown += items.length - inserted;
                  }
                  counts = { saved, alreadyKnown };
                }
                if (!checkpointHash) {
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
              const files: CheckedMemorySource[] = [];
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
                }
              }
              return {
                ...(workspaceCursor ? { nextCursor: workspaceCursor } : {}),
                files,
                completed,
              };
            });
          },
          { requiredVisibility: "private" },
        );
        const contextWindow = tool.toolBindings?.knowledge_memory_import_context_window;
        const budget = resolveToolResultBudget(
          typeof contextWindow === "number" ? contextWindow : undefined,
        );
        if ("nextAction" in result) {
          return budget && toolResultFitsBudget(JSON.stringify(result), budget)
            ? result
            : { completed: result.completed, nextAction: result.nextAction };
        }
        const output =
          savedMemoryImport && "files" in result && result.files
            ? { ...result, files: result.files.map(({ path }) => ({ path })) }
            : result;
        const nextAction =
          typeof observe === "function"
            ? await observe(
                dbCheck
                  ? { ...result, lanceDbPreview: true }
                  : check
                    ? {
                        ...result,
                        sourceRoot,
                        expectsLanceDb: savedMemoryImport,
                      }
                    : "saved" in result && learning?.some((claim) => claim.unresolvedDate)
                      ? { ...result, unresolvedDate: true }
                      : result,
                observedFile,
                requestedFiles?.map((file) => file.path),
                listDaily,
              )
            : undefined;
        if (
          input.operation === "save" &&
          learning &&
          suppliedPassage !== undefined &&
          observedFile?.sha256 &&
          "saved" in result &&
          savedMemoryImport
        ) {
          const next = {
            ...output,
            nextAction:
              "If this was the last batch, add the final page’s readReceipt to nextCall and call knowledge_memory_import_progress. Otherwise continue reading and saving.",
            nextCall: {
              operation: "complete" as const,
              file: { path: observedFile.path },
              result: { excerpt: suppliedPassage, items: learning.map(({ item }) => item) },
            },
          };
          if (budget && toolResultFitsBudget(JSON.stringify(next), budget)) {
            return next;
          }
        }
        return typeof nextAction === "string" ? { ...output, nextAction } : output;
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
          catalog = await runtime.enqueue(
            access.assertCurrent,
            () => runtime.client.call("catalog", access),
            { background: true },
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
      notify_record: async (input, context) => {
        if (context.source !== "session-action") {
          throw operatorOnly();
        }
        const page = await use(context, "read", async (runtime, access) => {
          const result = await runtime.client.call("record", access, {
            id: input.id,
            view: "summary",
            metadataView: "none",
          });
          if (!result.record) {
            throw new Error("This Knowledge page is unavailable.");
          }
          return recordPageTarget(access.agentId, runtime.vaultId, result.record.id);
        });
        return api.runtime.gateway.notifyPage({
          sessionKey: input.sessionKey,
          profileId: input.profileId,
          page,
          idempotencyKey: input.requestId,
        });
      },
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
