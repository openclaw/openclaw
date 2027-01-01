import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type {
  FeatureHandlers,
  FeatureEventEmitter,
  FeatureInvocationContext,
} from "openclaw/plugin-sdk/feature-plugin";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { getResourceProfile } from "openclaw/plugin-sdk/resource-profile";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { Check } from "typebox/value";
import {
  assertCallerCurrent,
  attachmentWorkspace,
  canChangeAssignments,
  featurePrincipal,
  toolGrant,
  type VaultAccess,
} from "./access.js";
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
import { createSandboxMemoryDiscovery } from "./memory-import-sandbox.js";
import {
  assertMemoryImportPathsSelected,
  dailyNoteClaims,
  hasMemorySourceSelection,
  importLanceDbMemories,
  listMemoryImportPaths,
  memoryImportWorkspaceDir,
  memoryNoteExtraction,
  type PendingImportDates,
  reconcileImportDates,
  resolveMemoryImportFile,
  selectedMemoryFilePage,
  verifyMemoryImportSource,
} from "./memory-import-sources.js";
import { registerMemoryIndexHook } from "./memory-index-hook.js";
import { buildKnowledgeMemoryPrompt } from "./memory-prompt.js";
import { createKnowledgeMemoryRuntime } from "./memory-provider.js";
import { registerMemorySwitch } from "./memory-switch.js";
import { correctionRequest } from "./mutation-contract.js";
import { recordPageTarget } from "./page-location.js";
import { locatePluginFiles } from "./plugin-files.js";
import {
  deriveMemoryFlushRequestId,
  publicationRequestId,
  rememberRequest,
  toolRequestId,
} from "./publication-request-id.js";
import { queryFreshness } from "./query-freshness.js";
import { registerRecallGateHook } from "./recall-gate-hook.js";
import {
  ConversationInventory,
  type ConversationPlan,
  NOTHING_SAVED,
  REMEMBER_ATTRIBUTION_MAX_CHARS,
  RememberInput,
} from "./remember-contract.js";
import { assessSource } from "./scribe-assess.js";
import {
  CONNECTED_SCRIBE_TOOLS,
  previousMemorySources,
  scribeById,
  scribeSetup,
  setupPrompt,
} from "./scribes-catalog.js";
import type { StorageOperations } from "./storage-host.js";
import { canonical, scopeKey } from "./storage-types.js";
import { createStoreOperations } from "./store-assignments.js";
import type { StoreRuntime } from "./store-runtime.js";
import { parsePolicy } from "./stores-config.js";
import type { StoreState } from "./stores-contract.js";
import { Stores } from "./stores.js";
import { pluginCorrections } from "./tool-results.js";

type Handlers = FeatureHandlers<FullOutputContract>;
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
  | "scribe_destination"
  | "scribe_assess"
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

function recordIdentifiers(fields: [string, unknown][]) {
  return fields.flatMap(([name, field]) =>
    /^(?:id|key|url|uri|webUrl|permalink|attribution)$/iu.test(name) &&
    (typeof field === "string" || typeof field === "number")
      ? [String(field)]
      : [],
  );
}

function checkScribeSource(readings: Set<string>, source?: { text: string; attribution: string }) {
  if (!source || !readings.size) {
    throw new Error("Read the app record first, then provide source.text and source.attribution.");
  }
  let found = false;
  for (const reading of readings) {
    let value: unknown;
    try {
      value = JSON.parse(reading);
    } catch {
      for (const line of reading.split(/[\r\n]/u)) {
        if (line.trimStart().split(/\s+/u, 1)[0] !== source.attribution) {
          continue;
        }
        found = true;
        if (line.includes(source.text)) {
          return;
        }
      }
      continue;
    }
    const records: { item: unknown; cited: boolean }[] = [{ item: value, cited: false }];
    while (records.length) {
      const { item, cited } = records.pop()!;
      if (!item || typeof item !== "object") {
        continue;
      }
      const fields: [string, unknown][] = Object.entries(item);
      const identifiers = recordIdentifiers(fields);
      if (!identifiers.length) {
        for (const [name, field] of fields) {
          if ((name === "metadata" || name === "fields") && field && typeof field === "object") {
            identifiers.push(...recordIdentifiers(Object.entries(field)));
          }
        }
      }
      const matches = identifiers.length ? identifiers.includes(source.attribution) : cited;
      found ||= matches;
      for (const [, field] of fields) {
        if (matches && typeof field === "string" && field.includes(source.text)) {
          return;
        }
        if (field && typeof field === "object") {
          records.push({ item: field, cited: matches });
        }
      }
    }
  }
  throw new Error(
    found
      ? "The item was found but source.text did not match. Copy a shorter exact passage containing the changed fact from one field. For plain text quote one line starting with the item ID or URL."
      : "No item matched source.attribution. Copy the record’s URL or ID. For plain text, use the ID or URL at the start of the line.",
  );
}

export function createKnowledgeService(
  api: OpenClawPluginApi,
  events?: FeatureEventEmitter<typeof contract>,
): Handlers {
  if (api.runtimeSource) {
    locatePluginFiles(api.runtimeSource);
  }
  const instanceId = randomUUID(),
    startedAt = new Date().toISOString();
  const attempts = new Map<string, Map<string, number>>();
  const queues = new WeakMap<object, { scope: string; plan: ConversationPlan }>();
  const policy = parsePolicy(api.pluginConfig);
  const stores = new Stores(api, policy, () => {
    try {
      events?.emit("changed", {});
    } catch {}
  });
  if (typeof api.registerMemoryCapability === "function") {
    api.registerMemoryCapability({
      providerRuntime: createKnowledgeMemoryRuntime(stores),
      recallToolNames: ["knowledge_grep", "knowledge_lookup", "knowledge_record"],
      promptBuilder: (params) =>
        buildKnowledgeMemoryPrompt({
          ...params,
          availableTools:
            policy.writesEnabled &&
            !(params.agentSessionKey && stores.grantFor(params.agentSessionKey) === "read")
              ? params.availableTools
              : new Set([...params.availableTools].filter((t) => !WRITE_TOOLS.has(t))),
        }),
      providerFlushPlanResolver: () =>
        policy.writesEnabled ? buildKnowledgeMemoryFlushPlan() : null,
    });
  }
  if (policy.writesEnabled && typeof api.registerLearnContribution === "function") {
    api.registerLearnContribution(knowledgeLearnContribution);
  }
  if (typeof api.on === "function") {
    registerMemoryIndexHook(api, stores);
    if (policy.recallGate) {
      registerRecallGateHook(api, stores, policy.recallGate);
    }
  }
  const memorySwitch = registerMemorySwitch(api, stores);
  const maintenance = new Maintenance(stores, {
    info: (m) => api.logger?.info?.(m),
    warn: (m) => api.logger?.warn?.(m),
  });
  api.registerService?.({
    apiVersion: 2,
    id: "knowledge:live-state",
    async start(ctx) {
      stores.start();
      if (ctx?.scheduler) {
        const scheduler = ctx.scheduler;
        await memorySwitch?.start(ctx);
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
    stop() {
      return stores.stop(Promise.all([maintenance.stop(), memorySwitch?.stop()]));
    },
  });
  api.lifecycle?.onDispose?.(() => stores.dispose(maintenance.stop()));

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
        context.source === "tool"
          ? { provision: true, scribe: pluginCorrections(context.tool.toolBindings) }
          : { provision: false },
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
      save_page: (input, context) => {
        const run = context.source === "tool" && pluginCorrections(context.tool.toolBindings);
        if (run) {
          if (input.id !== undefined) {
            throw new Error("Create a new evidence page. Use knowledge_correct to replace a fact.");
          }
          checkScribeSource(run.readings, input.source);
        }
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
        const inventory = context.tool.toolBindings?.knowledge_conversation_inventory;
        const adaptive = context.tool.toolBindings?.knowledge_adaptive_read === true;
        const batch: unknown = typeof inventory === "function" ? inventory() : undefined;
        if (batch !== undefined) {
          if (!Check(ConversationInventory, batch)) {
            throw new Error("Invalid conversation inventory.");
          }
          return use(context, "read", async (runtime, access) => {
            const scope = JSON.stringify([runtime.vaultId, access.agentId, scopeKey(access.scope)]);
            const order = adaptive ? (attempts.get(scope) ?? new Map<string, number>()) : undefined;
            let queue = queues.get(batch.sources);
            if (queue?.scope !== scope) {
              if (batch.offset) {
                throw new Error("The conversation plan changed. Start a new run before refilling.");
              }
              const plan = await runtime.client.call("planConversations", access, batch);
              if (order) {
                const pending = new Set(plan.pending);
                for (const key of order.keys()) {
                  if (!pending.has(key)) {
                    order.delete(key);
                  }
                }
                plan.pending = plan.pending.toSorted(
                  (a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0),
                );
                if (pending.size) {
                  attempts.set(scope, order);
                } else {
                  attempts.delete(scope);
                }
              }
              queue = { scope, plan };
              queues.set(batch.sources, queue);
            }
            const { plan } = queue;
            const offset = batch.offset ?? 0;
            const pending = plan.pending.slice(offset, offset + batch.batchLimit);
            if (order) {
              const offeredAt = Date.now();
              for (const key of pending) {
                order.set(key, offeredAt);
              }
            }
            return {
              pending: [...(batch.outstanding ?? []), ...pending],
              covered: [],
              coveredCount: plan.covered.length,
              remaining: plan.pending.length - offset - pending.length,
              unavailable: batch.unavailable ?? 0,
              previousCursors: [
                ...(batch.previousCursors ?? []),
                ...(plan.previousCursors?.filter((row) => pending.includes(row.sessionKey)) ?? []),
              ],
            };
          }).then(async (plan) => {
            const confirm = context.tool.toolBindings?.knowledge_conversation_empty;
            const empty: unknown =
              typeof confirm === "function" ? await confirm(plan, context.signal) : undefined;
            return Array.isArray(empty) && empty.length
              ? { ...plan, pending: plan.pending.filter((key) => !empty.includes(key)) }
              : plan;
          });
        }
        const listed = context.tool.toolBindings?.knowledge_plan_conversations;
        const submitted =
          typeof listed === "function"
            ? input.sources.filter((row) => listed(row.sessionKey, row.updatedAt) === true)
            : input.sources;
        const carryover = context.tool.toolBindings?.knowledge_conversation_carryover;
        const rawCarryover: unknown = typeof carryover === "function" ? carryover() : undefined;
        const seen = new Set(submitted.map((row) => row.sessionKey));
        const extra: { sessionKey: string; updatedAt: number }[] = [];
        if (Array.isArray(rawCarryover)) {
          for (const row of rawCarryover) {
            if (
              typeof row === "object" &&
              row !== null &&
              "sessionKey" in row &&
              "updatedAt" in row &&
              typeof row.sessionKey === "string" &&
              row.sessionKey.length > 0 &&
              row.sessionKey.length <= 512 &&
              /^\S+$/.test(row.sessionKey) &&
              typeof row.updatedAt === "number" &&
              Number.isSafeInteger(row.updatedAt) &&
              row.updatedAt >= 0 &&
              !seen.has(row.sessionKey)
            ) {
              seen.add(row.sessionKey);
              extra.push({ sessionKey: row.sessionKey, updatedAt: row.updatedAt });
            }
          }
        }
        const remainingSlots = Math.max(0, 200 - submitted.length);
        const cappedExtra =
          remainingSlots > 0 && extra.length > 0
            ? extra
                .toSorted(
                  (a, b) => b.updatedAt - a.updatedAt || a.sessionKey.localeCompare(b.sessionKey),
                )
                .slice(0, remainingSlots)
            : [];
        const sources = cappedExtra.length ? [...submitted, ...cappedExtra] : submitted;
        const requiredAfterBinding =
          context.tool.toolBindings?.knowledge_conversation_required_after;
        const requiredAfter: unknown =
          typeof requiredAfterBinding === "function" ? requiredAfterBinding() : undefined;
        return call("planConversations")(
          {
            sources,
            ...(typeof requiredAfter === "number" && Number.isSafeInteger(requiredAfter)
              ? { requiredAfter }
              : {}),
          },
          context,
        );
      },
      finish_conversation: async (input, context) => {
        if (context.source !== "tool") {
          throw chatOnly();
        }
        const window = context.tool.toolBindings?.knowledge_finish_conversation;
        const observed: unknown =
          typeof window === "function"
            ? window(input.sessionKey, input.through, input.partial === true)
            : undefined;
        const observedObject =
          observed !== null && typeof observed === "object" ? observed : undefined;
        const listedAt =
          typeof observed === "number"
            ? observed
            : observedObject &&
                "listedAt" in observedObject &&
                typeof observedObject.listedAt === "number"
              ? observedObject.listedAt
              : undefined;
        const truncatedCount =
          observedObject &&
          "truncatedCount" in observedObject &&
          typeof observedObject.truncatedCount === "number"
            ? observedObject.truncatedCount
            : undefined;
        const partialBefore =
          observedObject &&
          "partialBefore" in observedObject &&
          typeof observedObject.partialBefore === "number"
            ? observedObject.partialBefore
            : undefined;
        const coveredFrom =
          observedObject &&
          "coveredFrom" in observedObject &&
          typeof observedObject.coveredFrom === "number"
            ? observedObject.coveredFrom
            : undefined;
        const through =
          observedObject &&
          "through" in observedObject &&
          typeof observedObject.through === "number"
            ? observedObject.through
            : input.through;
        return {
          ...(await agentChange("finishConversation")(
            {
              input: { ...input, through },
              ...(listedAt !== undefined ? { listedAt } : {}),
              ...(truncatedCount !== undefined ? { truncatedCount } : {}),
              ...(partialBefore !== undefined ? { partialBefore } : {}),
              ...(coveredFrom !== undefined ? { coveredFrom } : {}),
              recoverOnly:
                observed === "covered" ||
                (observedObject !== undefined &&
                  "recoverOnly" in observedObject &&
                  observedObject.recoverOnly === true),
            },
            context,
          )),
          sessionKey: input.sessionKey,
          through,
          ...(partialBefore !== undefined ? { partialBefore } : {}),
        };
      },
      memory_import_progress: async (input, context) => {
        if (context.source !== "tool") {
          throw chatOnly();
        }
        const tool = context.tool;
        const observe = tool.toolBindings?.knowledge_memory_import_progress;
        const workspace = memoryImportWorkspaceDir(tool);
        const sourceRoot = tool.sandbox
          ? createSandboxMemoryDiscovery(tool, tool.sandbox, context.signal, workspace).sourceRoot
          : !tool.sandboxed && workspace
            ? resolve(workspace)
            : undefined;
        const selection = tool.toolBindings?.knowledge_scribe;
        let savedMemories = tool.toolBindings?.knowledge_memory_import_expects_lancedb === true;
        if (input.operation === "import_lancedb") {
          if (!hasMemorySourceSelection(selection) || !selection.sources.includes("lancedb")) {
            throw new Error(
              "Saved memories weren’t selected. Start again and select this agent’s saved memories.",
            );
          }
          const result = await withStore(
            context,
            "write",
            (runtime, access) => importLanceDbMemories(tool, runtime, access, context.signal),
            { requiredVisibility: "private" },
          );
          const next = typeof observe === "function" ? await observe(result) : undefined;
          return typeof next === "string" ? { ...result, nextAction: next } : result;
        }
        const finishing =
          input.operation === "complete" || input.operation === "save" ? input : undefined;
        const decision = finishing?.result;
        const learning = decision && "items" in decision ? decision : undefined;
        const reviewReason =
          decision && "noDurableFacts" in decision ? decision.noDurableFacts.trim() : undefined;
        const check = input.operation === "check" ? input : undefined;
        let requestedFiles = check?.files;
        let inventory: Promise<string[] | undefined> | undefined;
        const listSources = () => (inventory ??= listMemoryImportPaths(tool, context.signal));
        const result = await withStore(
          context,
          learning ? "write" : "progress",
          async (runtime, access) => {
            const checkedSource: unknown =
              finishing && typeof observe === "function"
                ? await observe({ completed: [], requireSource: finishing.file })
                : undefined;
            const explicitFiles = finishing ? [finishing.file] : requestedFiles;
            const sources =
              checkedSource === true && finishing
                ? [finishing.file.path]
                : !hasMemorySourceSelection(selection) && explicitFiles !== undefined
                  ? undefined
                  : await listSources();
            assertMemoryImportPathsSelected(
              selection,
              finishing ? [finishing.file.path] : (requestedFiles ?? []).map((file) => file.path),
              sources,
            );
            if (finishing && typeof observe === "function" && checkedSource !== true) {
              if (finishing.operation === "complete") {
                return {
                  completed: [],
                  nextAction:
                    typeof checkedSource === "string"
                      ? checkedSource
                      : "Check the selected memory file before completing it.",
                };
              }
              throw new Error(
                typeof checkedSource === "string"
                  ? checkedSource
                  : "Check the selected memory file before saving its facts.",
              );
            }
            if (finishing && sources && !sources.includes(finishing.file.path)) {
              throw new Error(
                "The selected memory file is no longer available. Check the source files before continuing.",
              );
            }
            let workspaceCursor: string | undefined;
            if (check && requestedFiles === undefined) {
              const selected = await selectedMemoryFilePage(selection, check.cursor, listSources);
              requestedFiles = selected.paths.map((path) => ({ path }));
              workspaceCursor = selected.nextCursor;
            }
            let source: { sha256?: string; offset?: number } | undefined = finishing?.file;
            if (finishing && decision) {
              if (!hasMemorySourceSelection(selection)) {
                throw new Error("Use the file-only import for this source.");
              }
              source = await verifyMemoryImportSource(
                tool,
                finishing.file,
                learning?.excerpt,
                context.signal,
              );
            }
            return await runtime.enqueue(access.assertCurrent, async () => {
              const progress = api.runtime.state.openKeyedStoreV2<string | PendingImportDates>(
                { namespace: "memory-import-progress", retention: "retained" },
                { assertCurrent: access.assertCurrent },
              );
              const key = (path: string) =>
                JSON.stringify([runtime.vaultId, access.agentId, scopeKey(access.scope), path]);
              if (finishing) {
                const { path, sha256 } = finishing.file;
                const sourceKey = key(path);
                const checkpoint = await progress.lookup(sourceKey);
                if (sha256 && checkpoint === sha256) {
                  return { completed: [path], unchanged: true as const };
                }
                if (!learning && !reviewReason && hasMemorySourceSelection(selection)) {
                  throw new Error(
                    `Cannot complete ${path} without a source outcome. Pass result.excerpt and result.items to save its facts, including facts already known. For a source with no durable facts, give a specific result.noDurableFacts reason.`,
                  );
                }
                if (finishing.operation === "complete") {
                  const read: unknown =
                    typeof observe === "function" &&
                    (await observe({
                      completed: [],
                      requireRead: finishing.file,
                      completion: finishing,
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
                }
                const pendingKey = key(path + ":pending-dates");
                const prior = await progress.lookup(pendingKey);
                const sourceHash = source?.sha256;
                const current =
                  typeof prior === "object" &&
                  (!sourceHash || !prior.sourceHash || prior.sourceHash === sourceHash)
                    ? prior
                    : undefined;
                const pending = current?.pendingDates ?? [];
                const settled = new Set(current?.settledClaims);
                let counts;
                if (learning) {
                  const checked = dailyNoteClaims(path, learning);
                  let results;
                  if (checked.items.length) {
                    const publication = {
                      excerpt: checked.excerpt,
                      items: checked.items.map(
                        ({ sourceRelativeDates: _relative, ...item }) => item,
                      ),
                    };
                    const requestId = publicationRequestId(
                      canonical(["memory-import", sourceKey, sha256, publication]),
                    );
                    const saved = await runtime.client.call("remember", access, {
                      value: {
                        ...publication,
                        attribution: Check(RememberInput.properties.attribution, path)
                          ? path
                          : `${truncateUtf16Safe(path, REMEMBER_ATTRIBUTION_MAX_CHARS - 1)}…`,
                        requestId,
                      },
                    });
                    if (
                      saved.items.length !== checked.items.length ||
                      (saved.receipt && saved.receipt.state !== "published")
                    ) {
                      throw new Error(
                        `Knowledge has not confirmed every item for ${path}. Check request ${requestId} before retrying. Its checkpoint has not advanced.`,
                      );
                    }
                    results = saved.items;
                    const inserted = saved.items.filter(
                      (item) => item.status === "inserted" && !settled.has(item.id),
                    ).length;
                    counts = { saved: inserted, alreadyKnown: saved.items.length - inserted };
                  }
                  if (
                    pending.length ||
                    checked.items.length !== learning.items.length ||
                    finishing.operation === "save"
                  ) {
                    await reconcileImportDates(
                      pending,
                      learning,
                      checked.items,
                      results ?? [],
                      settled,
                      async (query) => {
                        const found = await runtime.client.call("lookup", access, {
                          query,
                          kind: "page",
                          limit: 10,
                        });
                        return found.outcome === "found" ? found.hits[0]!.record.id : query;
                      },
                      source?.offset,
                    );
                  }
                }
                if (pending.length || finishing.operation === "save") {
                  await progress.register(pendingKey, {
                    ...(sourceHash && { sourceHash }),
                    pendingDates: pending,
                    settledClaims: [...settled],
                  });
                } else if (prior) {
                  await progress.delete(pendingKey);
                }
                if (pending.length) {
                  return {
                    completed: [],
                    ...counts,
                    unresolvedDate: true as const,
                    nextAction: `Some dates in ${path} are still pending. Read the file again and resubmit each affected claim with its supporting statement as result.excerpt. For a relative date, resolve it against this note’s filename date and supply sourceRelativeDates for that date field. Its quote must be the verbatim phrase about this event, without surrounding calendar dates or other events, and contain the relative expression. Keep supported dates; omit only dates not stated or implied by the source.`,
                  };
                }
                if (finishing.operation === "save") {
                  return { completed: [], ...counts };
                }
                await progress.register(sourceKey, finishing.file.sha256);
                return {
                  completed: [path],
                  ...counts,
                  ...(reviewReason ? { noDurableFacts: reviewReason } : {}),
                };
              }
              if (!savedMemories && tool.toolBindings?.knowledge_memory_import_lancedb) {
                savedMemories = await runtime.client.call("memoryImportPending", access);
              }
              const files: Array<{ path: string; sha256?: string }> = [];
              if (requestedFiles) {
                for (const file of requestedFiles) {
                  if (sources && !sources.includes(file.path)) {
                    continue;
                  }
                  const resolved = await resolveMemoryImportFile(file, tool, context.signal);
                  if (resolved) {
                    files.push(resolved);
                  } else if (sources?.includes(file.path)) {
                    if (check?.files) {
                      throw new Error(
                        "A selected memory file disappeared while checking it. Restore the source before continuing.",
                      );
                    }
                    files.push({ path: file.path });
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
        if (typeof observe === "function") {
          const nextAction: unknown = await observe(
            {
              ...result,
              sourceRoot,
              expectsLanceDb: savedMemories,
              ...(check &&
                hasMemorySourceSelection(selection) && {
                  extraction: {
                    ...memoryNoteExtraction,
                    defaultPrompt: setupPrompt(
                      scribeSetup("memory", "once", {
                        sources: previousMemorySources(selection.sources),
                      }),
                    ),
                  },
                }),
            },
            input.operation === "complete" || "unresolvedDate" in result
              ? finishing?.file
              : undefined,
            requestedFiles?.map((file) => file.path),
            async () => (await listSources())?.filter((file) => file !== "MEMORY.md"),
          );
          if (typeof nextAction === "string" && !("nextAction" in result)) {
            return { ...result, nextAction };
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
      correct: (value, context) =>
        context.source !== "tool"
          ? Promise.reject(chatOnly())
          : use(context, "write", (runtime, access) =>
              runtime.client.call("correct", access, {
                value: correctionRequest({
                  ...value,
                  requestId:
                    value.requestId ?? toolRequestId("correct", context.tool, context.toolCallId),
                }),
                authoredExcerpt:
                  value.replacement?.userExcerpt && !context.tool.memoryFlush
                    ? context.tool.resolveUserMessageExcerpt?.(value.replacement.userExcerpt)
                    : undefined,
              }),
            ),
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
          {
            provision: false,
            scribe:
              context.source === "tool" ? pluginCorrections(context.tool.toolBindings) : undefined,
          },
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
    scribe_assess: async (source, context) => {
      if (context.source !== "session-action") {
        throw operatorOnly();
      }
      const { agentId, client } = context.action;
      if (
        !agentId ||
        !client?.scopes.includes("operator.admin") ||
        client.allowsAgent?.(agentId) === false ||
        !stores.agents().includes(agentId) ||
        !policy.writesEnabled
      ) {
        throw operatorOnly();
      }
      client.assertCurrent?.();
      return assessSource(api.runtime, agentId, source);
    },
    scribe_destination: async ({ agent, binding, vault }, context) => {
      if (
        !policy.writesEnabled ||
        !canChangeAssignments(context) ||
        !stores.agents().includes(agent)
      ) {
        throw operatorOnly();
      }
      const principal = featurePrincipal(
        context,
        policy.operatorRead,
        true,
        agent,
        stores.grantFor,
      );
      const opened = await stores.open(
        () => {
          assertCallerCurrent(context);
          return principal();
        },
        { provision: true, expectedBinding: binding, expectedVault: vault },
      );
      if (opened.kind !== "ready") {
        throw new Error(opened.message);
      }
      return opened.runtime.vaultId;
    },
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
      const required =
        input.scribe === "connected"
          ? { core: [], knowledge: CONNECTED_SCRIBE_TOOLS }
          : scribeById(input.scribe)?.requiredTools;
      if (!required) {
        throw new Error("Unknown Scribe preflight.");
      }
      const target = { agentId: input.agent };
      const reports = await Promise.all([
        required.core.length
          ? api.runtime.agent.explainToolAvailability({ ...target, toolNames: required.core })
          : { tools: [] },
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
