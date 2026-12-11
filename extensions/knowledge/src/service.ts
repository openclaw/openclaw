import { randomUUID } from "node:crypto";
import type {
  FeatureHandlers,
  FeatureEventEmitter,
  FeatureInvocationContext,
} from "openclaw/plugin-sdk/feature-plugin";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { getResourceProfile } from "openclaw/plugin-sdk/resource-profile";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { Check } from "typebox/value";
import { featurePrincipal, toolGrant, type VaultAccess } from "./access.js";
import { attachWorkspaceFile } from "./attachment-file.js";
import { chronicle, chronicleDay, chronicleSince, chronicleLastSeen } from "./chronicle.js";
import { contract, type FullOutputContract } from "./contract.js";
import type { DiaryPosition } from "./diary-passage.js";
import { knowledgeLearnContribution } from "./learn-guidance.js";
import {
  RECORD_MAX_BYTES,
  BODY_INPUT_MAX_CHARS,
  TEXT_PAGE_MAX_CHARS,
  RECORD_RESPONSE_MAX_BYTES,
} from "./limits.js";
import { Maintenance } from "./maintenance.js";
import { buildKnowledgeMemoryFlushPlan } from "./memory-flush.js";
import { memoryImportWrite } from "./memory-import-progress-contract.js";
import {
  DiaryQuoteMismatch,
  assertMemoryImportPathsSelected,
  hasMemorySourceSelection,
  listDailyMemoryPaths,
  resolveMemoryImportFile,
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

type PendingDiaryAttempt = { reason: string; observation: string; about: string; locator: string };
type MemoryImportCheckpoint =
  | string
  | { sha256?: string; completed?: string; pending: Record<string, PendingDiaryAttempt> };
const retryWords = (text: string) => text.trim().replaceAll("’", "'").replaceAll(/\s+/gu, " ");

function diaryRetryNotice(pending: Record<string, PendingDiaryAttempt>) {
  const first = Object.entries(pending)[0];
  return (
    first &&
    `${first[1].reason} Retry ${JSON.stringify(first[1].observation)} with retryOf "${first[0]}". DREAMS.md is still pending.`
  );
}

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
        const observe = tool.toolBindings?.knowledge_memory_import_progress;
        const finishing = input.operation === "check" ? undefined : memoryImportWrite(input);
        const decision = finishing?.result;
        const checkpointHash = finishing?.checkpointHash;
        const learning = decision && "items" in decision ? decision : undefined;
        const reviewed = decision && !("items" in decision) ? decision : undefined;
        const check = input.operation === "check" ? input : undefined;
        let requestedFiles = check?.files;
        let dailyInventory: Promise<string[] | undefined> | undefined;
        const listDaily = () => (dailyInventory ??= listDailyMemoryPaths(tool, context.signal));
        assertMemoryImportPathsSelected(
          selection,
          finishing ? [finishing.file.path] : (requestedFiles ?? []).map((file) => file.path),
        );
        const result = await withStore(
          context,
          learning ? "write" : "progress",
          async (runtime, access) => {
            let workspaceCursor: string | undefined;
            if (check && requestedFiles === undefined) {
              const selected = await selectedMemoryFilePage(selection, check.cursor, listDaily);
              requestedFiles = selected.paths.map((path) => ({ path }));
              workspaceCursor = selected.nextCursor;
            }
            return await runtime.enqueue(access.assertCurrent, async () => {
              const progress = api.runtime.state.openKeyedStoreV2<MemoryImportCheckpoint>(
                { namespace: "memory-import-progress", retention: "retained" },
                { assertCurrent: access.assertCurrent },
              );
              const key = (path: string) =>
                JSON.stringify([runtime.vaultId, access.agentId, scopeKey(access.scope), path]);
              if (finishing) {
                const { path, sha256 } = finishing.file;
                const sourceKey = key(path);
                const previous = await progress.lookup(sourceKey);
                const partial = previous && typeof previous !== "string" ? previous : undefined;
                const previousHash = typeof previous === "string" ? previous : partial?.completed;
                if (!decision && sha256 && previousHash === sha256) {
                  return { completed: [path], unchanged: true as const };
                }
                if (!decision && hasMemorySourceSelection(selection)) {
                  throw new Error(
                    `Cannot complete ${path} without a source outcome. Use the result described by the file check.`,
                  );
                }
                const attempt = input.operation === "record_observation" ? input : undefined;
                const pending = { ...partial?.pending };
                const savePartial = (sourceHash?: string) =>
                  progress.register(sourceKey, {
                    ...(previousHash && { completed: previousHash }),
                    ...(sourceHash && { sha256: sourceHash }),
                    pending: { ...pending },
                  });
                const submitted = attempt && {
                  about: attempt.about.trim(),
                  observation: retryWords(attempt.observation),
                  locator: publicationRequestId(attempt.excerpt ?? attempt.observation),
                };
                const ownId = attempt
                  ? publicationRequestId(
                      canonical([
                        attempt.about,
                        attempt.observation,
                        attempt.excerpt ?? attempt.observation,
                        attempt.occurred_at,
                      ]),
                    )
                  : "";
                const id = attempt?.retryOf && pending[attempt.retryOf] ? attempt.retryOf : ownId;
                if (attempt?.retryOf && !pending[attempt.retryOf] && diaryRetryNotice(pending)) {
                  throw new Error(`That retry ID is not pending. ${diaryRetryNotice(pending)}`);
                }
                let verified = learning;
                let entry: DiaryPosition | undefined;
                if (decision) {
                  if (!hasMemorySourceSelection(selection)) {
                    throw new Error("Use the file-only import workflow for this source.");
                  }
                  const source = await verifyMemoryImportSource(
                    tool,
                    finishing.file,
                    learning?.excerpt,
                    context.signal,
                    attempt && { text: attempt.observation, about: attempt.about },
                  ).catch(async (error: unknown) => {
                    const failedHash = error instanceof DiaryQuoteMismatch ? error.sha256 : sha256;
                    if (
                      submitted &&
                      !(error instanceof DiaryQuoteMismatch && previousHash === error.sha256)
                    ) {
                      const reason =
                        error instanceof DiaryQuoteMismatch
                          ? error.message
                          : "The selected diary or quotation could not be verified.";
                      pending[id] ??= { ...submitted, reason };
                      await savePartial(failedHash ?? partial?.sha256);
                      throw new Error(
                        `${error instanceof Error ? error.message : reason} Retry that observation with retryOf "${id}".`,
                        { cause: error },
                      );
                    }
                    throw error;
                  });
                  entry = source.entry;
                  const original = pending[id];
                  if (entry && submitted && original && id !== ownId) {
                    const sameSubject = original.about === submitted.about;
                    const sameWords = original.observation === submitted.observation;
                    if (
                      !(sameSubject && original.observation.includes(submitted.observation)) &&
                      !(sameWords && (entry.uniqueQuote || original.locator === submitted.locator))
                    ) {
                      throw new Error(
                        "That retry ID belongs to a different observation. Save this finding separately and retry the original.",
                      );
                    }
                  }
                  if (
                    (sha256 && previousHash === sha256) ||
                    (entry && previousHash === entry.sha256)
                  ) {
                    return { completed: [path], unchanged: true as const };
                  }
                  if (learning && source.excerpt !== undefined) {
                    verified = { ...learning, excerpt: source.excerpt };
                  }
                }
                let counts;
                if (verified) {
                  const requestId = publicationRequestId(
                    canonical([
                      "memory-import",
                      sourceKey,
                      entry ? [entry.sha256, entry.start, entry.end] : sha256,
                      verified,
                    ]),
                  );
                  if (entry && submitted && !pending[id]) {
                    pending[id] = {
                      ...submitted,
                      reason: "A diary observation has not finished saving.",
                    };
                    await savePartial(entry.sha256);
                  }
                  const saved = await runtime.client
                    .call("remember", access, {
                      value: { ...verified, attribution: path, requestId },
                      diaryEntry: entry,
                    })
                    .catch((error: unknown) => {
                      if (entry && error instanceof Error) {
                        throw new Error(
                          `${error.message} Retry that observation with retryOf "${id}".`,
                          { cause: error },
                        );
                      }
                      throw error;
                    });
                  if (
                    saved.items.length !== verified.items.length ||
                    ((entry || saved.receipt) && saved.receipt?.state !== "published")
                  ) {
                    throw new Error(
                      `Knowledge has not confirmed every item for ${path}. Check request ${requestId} before retrying. Its checkpoint has not advanced.`,
                    );
                  }
                  const inserted = saved.items.filter((item) => item.status === "inserted").length;
                  counts = { saved: inserted, alreadyKnown: saved.items.length - inserted };
                  if (entry) {
                    delete pending[id];
                    const nextAction = diaryRetryNotice(pending);
                    if (nextAction || !checkpointHash) {
                      await savePartial(entry.sha256);
                      return { completed: [], ...counts, ...(nextAction && { nextAction }) };
                    }
                  }
                }
                if (!checkpointHash) {
                  return { completed: [], ...counts };
                }
                if (!verified && partial) {
                  const retry = diaryRetryNotice(pending);
                  if (retry) {
                    throw new Error(retry);
                  }
                  if (!partial.sha256 || partial.sha256 === checkpointHash) {
                    return {
                      completed: [],
                      nextAction:
                        "DREAMS.md already has a saved observation for this hash. Complete it with its final record_observation call.",
                    };
                  }
                }
                await progress.register(sourceKey, checkpointHash);
                return {
                  completed: [path],
                  ...counts,
                  ...reviewed,
                };
              }
              const files: Array<{ path: string; sha256?: string }> = [];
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
              let nextAction: string | undefined;
              for (const [index, file] of files.entries()) {
                const current = hashes[index]!;
                if (!current.ok) {
                  throw current.error;
                }
                const value = current.value;
                if (
                  file.sha256 !== undefined &&
                  (typeof value === "string" ? value : value?.completed) === file.sha256
                ) {
                  completed.push(file.path);
                } else if (value && typeof value !== "string") {
                  nextAction ??= diaryRetryNotice(value.pending);
                }
              }
              return {
                ...(workspaceCursor ? { nextCursor: workspaceCursor } : {}),
                ...(nextAction && { nextAction }),
                files,
                completed,
              };
            });
          },
          { requiredVisibility: "private" },
        );
        if (typeof observe === "function") {
          const nextAction: unknown = await observe(
            result,
            finishing && result.completed.some((path) => path === finishing.file.path)
              ? finishing.file
              : undefined,
            requestedFiles?.map((file) => file.path),
            listDaily,
            input.operation === "record_observation" && !checkpointHash && !result.nextAction
              ? input
              : undefined,
          );
          if (typeof nextAction === "string") {
            return {
              ...result,
              nextAction: result.nextAction ?? nextAction,
            };
          }
        }
        return result;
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
