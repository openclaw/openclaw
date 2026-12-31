import {
  resolveAgentConfig,
  resolveDefaultAgentId as resolveConfiguredDefaultAgentId,
} from "openclaw/plugin-sdk/agent-scope-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { enqueueKeyedTask } from "openclaw/plugin-sdk/keyed-async-queue";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { readFiniteNumberParam, readPositiveIntegerParam } from "openclaw/plugin-sdk/param-readers";
import { resolveLivePluginConfigObject } from "openclaw/plugin-sdk/plugin-config-runtime";
import {
  definePluginEntry,
  type AnyAgentTool,
  type OpenClawPluginApi,
  type OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { isIncognitoSessionKey, normalizeAgentId } from "openclaw/plugin-sdk/routing";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { textResult } from "openclaw/plugin-sdk/tool-results";
import { Type } from "typebox";
import {
  type MemoryConfig,
  memoryConfigSchema,
  resolveMemoryDbPath,
  vectorDimsForModel,
} from "./config.js";
import {
  buildMemoryRecallUnavailableResult,
  createEmbeddings,
  isMemoryRecallTimeoutError,
  MemoryRecallEmbeddingError,
} from "./embeddings.js";
import { isStoredReplyRetry } from "./lancedb-schema.js";
import { MemoryDB, type MemoryEntry } from "./lancedb-store.js";
import { dropMediaNoteLines, sanitizeForMemoryCapture } from "./memory-capture-sanitization.js";
import { registerMemoryCli } from "./memory-cli.js";
import { MEMORY_CATEGORIES } from "./memory-policy-data.js";
import {
  type AutoCaptureMessageProgress,
  captureFingerprint,
  cleanMemorySearchResults,
  detectCategory,
  extractUserTextContent,
  findCleanDuplicateMemory,
  formatRecalledMemoryForModel,
  formatRelevantMemoriesContext,
  isRecallableMemoryText,
  isSameMemoryText,
  looksLikePromptInjection,
  normalizeRecallQuery,
  prepareAutoCaptureMessages,
  projectMemorySearchResult,
  shouldCapture,
} from "./memory-policy.js";
import {
  createEmbeddingHealthTracker,
  createLanceDbMemoryProviderRuntime,
} from "./provider-runtime.js";
import { startMemoryRecall } from "./recall-service.js";

const loadMemoryHostCoreModule = createLazyRuntimeModule(
  () => import("openclaw/plugin-sdk/memory-host-core"),
);

const DEFAULT_TOOL_RECALL_TIMEOUT_MS = 15_000;
const AUTO_RECALL_TIMEOUT_MS = 15_000;
const AUTO_RECALL_OVERFETCH_LIMIT = 10;
const AUTO_RECALL_RESULT_CAP = 3;
const DEFAULT_RECALL_COOLDOWN_MS = 60_000;
const DEFAULT_TOOL_RECALL_OVERFETCH_EXTRA = 10;
const MAX_AUTO_CAPTURE_TEXTS_PER_TURN = 3;
const MAX_RECENT_AUTO_CAPTURE_TEXTS = 20 * MAX_AUTO_CAPTURE_TEXTS_PER_TURN;

const memoryRecallSchema = Type.Object({
  query: Type.String({ description: "Search query" }),
  limit: Type.Optional(
    Type.Integer({
      description: "Max results (default: 5)",
      minimum: 1,
    }),
  ),
});

const memoryStoreSchema = Type.Object({
  text: Type.String({ description: "Information to remember" }),
  importance: Type.Optional(
    Type.Number({
      description: "Importance 0-1 (default: 0.7)",
      minimum: 0,
      maximum: 1,
    }),
  ),
  category: Type.Optional(Type.Enum(MEMORY_CATEGORIES, { type: "string" })),
});

const memoryReplaceSchema = Type.Object({
  memoryId: Type.String({ description: "ID of the memory to replace, from memory_recall" }),
  text: Type.String({ description: "New text of the memory" }),
  importance: Type.Optional(
    Type.Number({ description: "Importance 0-1 (default: unchanged)", minimum: 0, maximum: 1 }),
  ),
  category: Type.Optional(
    Type.Enum(MEMORY_CATEGORIES, { type: "string", description: "Default: unchanged" }),
  ),
});

const memoryForgetSchema = Type.Object({
  query: Type.Optional(Type.String({ description: "Search to find memory" })),
  memoryId: Type.Optional(Type.String({ description: "Specific memory ID" })),
});

type AutoCaptureSession = {
  messages: AutoCaptureMessageProgress[];
  completedTexts: Set<string>;
};

function memoryDeleteFailureResult(id: string) {
  const error = `Memory ${id} was not deleted because it was not found.`;
  return textResult(error, { action: "not_found", status: "error", error, id });
}

function memoryReplaceFailureResult(
  id: string,
  action: "not_found" | "conflict" | "invalid_input",
  reason: string,
  existingId?: string,
) {
  const error = `Memory ${id} was not replaced because ${reason}`;
  return textResult(error, {
    action,
    status: "error",
    error,
    id,
    ...(existingId ? { existingId } : {}),
  });
}

function memoryStoreTooLongResult(maxChars: number) {
  const text = `Memory was not stored because it exceeds the configured ${maxChars}-character limit. Shorten it and retry.`;
  return textResult(text, {
    action: "rejected",
    maxChars,
    reason: "text_too_long",
    status: "blocked",
  });
}

function readMemoryInput(params: unknown) {
  return params as {
    memoryId?: string;
    text: string;
    importance?: unknown;
    category?: MemoryEntry["category"];
  };
}

function rejectMemoryText(sessionKey: string | undefined, text: string, maxChars: number) {
  if (isIncognitoSessionKey(sessionKey)) {
    return textResult("Memory was not stored because this is an incognito session.", {
      action: "rejected",
      reason: "incognito_session",
      status: "blocked",
    });
  }
  if (text.length > maxChars) {
    return memoryStoreTooLongResult(maxChars);
  }
  if (looksLikePromptInjection(text)) {
    return textResult(
      "Memory was not stored because it looks like prompt instructions rather than a durable user fact, preference, or decision.",
      {
        action: "rejected",
        reason: "prompt_injection_detected",
        status: "blocked",
      },
    );
  }
  return undefined;
}

export default definePluginEntry({
  id: "memory-lancedb",
  name: "Memory (LanceDB)",
  description: "LanceDB-backed long-term memory with auto-recall/capture",
  kind: "memory" as const,
  configSchema: memoryConfigSchema,

  register(api: OpenClawPluginApi) {
    let cfg: MemoryConfig;
    try {
      cfg = memoryConfigSchema.parse(api.pluginConfig);
    } catch (error) {
      api.registerService({
        id: "memory-lancedb",
        start: () => {
          const message = error instanceof Error ? error.message : String(error);
          api.logger.warn(`memory-lancedb: disabled until configured (${message})`);
        },
      });
      return;
    }
    const resolvedDbPath = resolveMemoryDbPath(cfg.dbPath, api.resolvePath);
    const { model, dimensions } = cfg.embedding;
    const disabledHookCfg = { ...cfg, autoCapture: false, autoRecall: false };

    const vectorDim = dimensions ?? vectorDimsForModel(model);
    const db = new MemoryDB(resolvedDbPath, vectorDim, cfg.storageOptions);
    const autoCaptureSessions = new Map<string, AutoCaptureSession>();
    const autoCaptureTasks = new Map<string, Promise<void>>();
    let captureStopped = false;
    const memoryRecallCooldowns = new Map<string, { until: number; error: string }>();
    const resolveRuntimeConfig = (): OpenClawConfig =>
      api.runtime.config.current() as OpenClawConfig;
    const resolveEnabledAgentId = (
      rawAgentId: string | undefined,
      runtimeConfig = resolveRuntimeConfig(),
    ): string | undefined => {
      if (!rawAgentId?.trim()) {
        return undefined;
      }
      const agentId = normalizeAgentId(rawAgentId);
      const overrides = resolveAgentConfig(runtimeConfig, agentId)?.memory?.search;
      const enabled = overrides?.enabled ?? runtimeConfig.memory?.search?.enabled ?? true;
      return enabled ? agentId : undefined;
    };
    const assertRetainedToolEnabled = (
      agentId: string,
      getRuntimeConfig: (() => OpenClawConfig | undefined) | undefined,
    ): void => {
      if (!getRuntimeConfig) {
        return;
      }
      const runtimeConfig = getRuntimeConfig();
      if (!runtimeConfig || !resolveEnabledAgentId(agentId, runtimeConfig)) {
        throw new Error(
          "Memory is disabled for this agent. Enable memory search for this agent, then retry.",
        );
      }
    };
    const resolveCliAgentId = (rawAgentId: unknown): string => {
      if (typeof rawAgentId === "string" && rawAgentId.trim()) {
        return normalizeAgentId(rawAgentId);
      }
      return resolveConfiguredDefaultAgentId(resolveRuntimeConfig());
    };
    const resolveCurrentHookConfig = () => {
      const runtimePluginConfig = resolveLivePluginConfigObject(
        () => api.runtime.config.current() as OpenClawConfig,
        "memory-lancedb",
        api.pluginConfig as Record<string, unknown>,
      );
      if (!runtimePluginConfig) {
        return disabledHookCfg;
      }
      const currentCfg = memoryConfigSchema.parse({
        embedding: { ...cfg.embedding, baseUrl: cfg.embedding.baseUrl || undefined },
        dbPath: cfg.dbPath,
        autoCapture: cfg.autoCapture,
        autoRecall: cfg.autoRecall,
        captureMaxChars: cfg.captureMaxChars,
        recallMaxChars: cfg.recallMaxChars,
        storageOptions: cfg.storageOptions,
        ...asOptionalRecord(runtimePluginConfig),
      });
      const { apiKey, baseUrl } = currentCfg.embedding;
      return { ...currentCfg, embedding: { ...cfg.embedding, apiKey, baseUrl } };
    };
    const embeddingHealth = createEmbeddingHealthTracker(createEmbeddings(api));
    const embeddings = embeddingHealth.embeddings;
    const readMemoryRecallCooldown = (agentId: string): { error: string } | undefined => {
      const memoryRecallCooldown = memoryRecallCooldowns.get(agentId);
      if (!memoryRecallCooldown) {
        return undefined;
      }
      if (memoryRecallCooldown.until <= Date.now()) {
        memoryRecallCooldowns.delete(agentId);
        return undefined;
      }
      return { error: memoryRecallCooldown.error };
    };
    const recordMemoryRecallCooldown = (agentId: string, error: string): void => {
      memoryRecallCooldowns.set(agentId, {
        until: Date.now() + DEFAULT_RECALL_COOLDOWN_MS,
        error,
      });
    };

    api.logger.info(`memory-lancedb: plugin registered (db: ${resolvedDbPath}, lazy init)`);
    api.registerMemoryCapability({
      publicArtifacts: {
        async listArtifacts(params) {
          const { listMemoryHostPublicArtifacts } = await loadMemoryHostCoreModule();
          return await listMemoryHostPublicArtifacts(params);
        },
      },
      providerRuntime: createLanceDbMemoryProviderRuntime({
        providerId: "memory-lancedb",
        db,
        embeddings,
        resolveCurrentConfig: resolveCurrentHookConfig,
        resolveEnabledAgentId,
        countMemories: async (agentId) => {
          const { readMemoryStats } = await import("./memory-stats.js");
          return await readMemoryStats(
            { dbPath: resolvedDbPath, storageOptions: cfg.storageOptions },
            agentId,
          );
        },
        lastEmbeddingFailure: embeddingHealth.lastFailure,
        readRecallCooldown: readMemoryRecallCooldown,
        recordRecallCooldown: recordMemoryRecallCooldown,
        isRecallTimeoutError: isMemoryRecallTimeoutError,
        logger: api.logger,
      }),
    });

    const registerMemoryTool = (
      name: string,
      create: (ctx: OpenClawPluginToolContext, agentId: string) => Omit<AnyAgentTool, "name">,
    ) => {
      api.registerTool(
        (ctx) => {
          const agentId = resolveEnabledAgentId(
            ctx.agentId,
            ctx.getRuntimeConfig?.() ?? ctx.runtimeConfig ?? ctx.config ?? resolveRuntimeConfig(),
          );
          return agentId ? { name, ...create(ctx, agentId) } : null;
        },
        { name },
      );
    };

    registerMemoryTool("memory_recall", (ctx, agentId) => ({
      label: "Memory Recall",
      description:
        "Search through long-term memories. Use when you need context about user preferences, past decisions, or previously discussed topics.",
      parameters: memoryRecallSchema,
      async execute(_toolCallId, params) {
        assertRetainedToolEnabled(agentId, ctx.getRuntimeConfig);
        const rawParams = params as Record<string, unknown>;
        const query = rawParams.query as string;
        const limit = readPositiveIntegerParam(rawParams, "limit") ?? 5;

        const currentCfg = resolveCurrentHookConfig();
        const recallMaxChars = currentCfg.recallMaxChars;
        const cooldown = readMemoryRecallCooldown(agentId);
        if (cooldown) {
          return buildMemoryRecallUnavailableResult(cooldown.error);
        }
        const recallOperation = startMemoryRecall({
          timeoutMs: DEFAULT_TOOL_RECALL_TIMEOUT_MS,
          embed: (timeoutMs) =>
            embeddings.embed(
              agentId,
              normalizeRecallQuery(query, recallMaxChars),
              currentCfg.embedding,
              timeoutMs(),
            ),
          search: (vector, timeoutMs) =>
            db.search(agentId, vector, limit + DEFAULT_TOOL_RECALL_OVERFETCH_EXTRA, 0.1, {
              timeoutMs,
              omitReplyRetries: true,
            }),
        });
        let recall: Awaited<typeof recallOperation.result>;
        try {
          recall = await recallOperation.result;
        } catch (error) {
          if (!(error instanceof MemoryRecallEmbeddingError)) {
            throw error;
          }
          const message = formatErrorMessage(error.originalError);
          if (isMemoryRecallTimeoutError(error.originalError)) {
            recordMemoryRecallCooldown(agentId, message);
          }
          api.logger.warn?.(
            `memory-lancedb: memory_recall failed: ${message}; returning unavailable memory result`,
          );
          return buildMemoryRecallUnavailableResult(message);
        }
        if (recall.status === "timeout") {
          const message = `memory_recall timed out after ${Math.round(DEFAULT_TOOL_RECALL_TIMEOUT_MS / 1000)}s`;
          if (recallOperation.phase === "embedding") {
            recordMemoryRecallCooldown(agentId, message);
          }
          api.logger.warn?.(
            `memory-lancedb: memory_recall timed out after ${DEFAULT_TOOL_RECALL_TIMEOUT_MS}ms; returning unavailable memory result`,
          );
          return buildMemoryRecallUnavailableResult(message);
        }
        const results = cleanMemorySearchResults(recall.value).slice(0, limit);

        if (results.length === 0) {
          return textResult("No relevant memories found.", { count: 0 });
        }

        const text = results
          .map(({ entry, score }, i) => {
            const visibleText = formatRecalledMemoryForModel(entry.text, recallMaxChars);
            return `${i + 1}. [${entry.category}] ${visibleText} (${(score * 100).toFixed(0)}%, id ${entry.id})`;
          })
          .join("\n");

        return textResult(
          `Found ${results.length} memories, recalled as they were saved from earlier conversations:\n${text}`,
          { count: results.length, memories: results.map(projectMemorySearchResult) },
        );
      },
    }));

    registerMemoryTool("memory_store", (ctx, agentId) => ({
      label: "Memory Store",
      description:
        "Save important information in long-term memory. Text over the configured capture limit is rejected. Success means the exact text already exists or the database commit completed; it does not guarantee semantic recall.",
      parameters: memoryStoreSchema,
      async execute(_toolCallId, params) {
        assertRetainedToolEnabled(agentId, ctx.getRuntimeConfig);
        const currentCfg = resolveCurrentHookConfig();
        const input = readMemoryInput(params);
        const { text, category = "other" } = input;
        const rejected = rejectMemoryText(ctx.sessionKey, text, currentCfg.captureMaxChars);
        if (rejected) {
          return rejected;
        }
        const importance = readFiniteNumberParam(input, "importance", { min: 0, max: 1 }) ?? 0.7;

        const vector = await embeddings.embed(agentId, text, currentCfg.embedding);

        const existing = await findCleanDuplicateMemory(db, agentId, vector, text);
        if (existing) {
          return textResult(`Already stored: "${existing.entry.text}"`, {
            action: "already_present",
            existingId: existing.entry.id,
            existingText: existing.entry.text,
          });
        }

        const entry = await db.store(agentId, {
          text,
          vector,
          importance,
          category,
        });

        return textResult(`Stored: "${truncateUtf16Safe(text, 100)}..."`, {
          action: "created",
          id: entry.id,
        });
      },
    }));

    if (cfg.allowReplace) {
      const replaceTails = new Map<string, Promise<void>>();
      registerMemoryTool("memory_replace", (ctx, agentId) => ({
        label: "Memory Replace",
        description:
          "Correct or update one stored memory in place. The old text stays unless the new text is saved.",
        parameters: memoryReplaceSchema,
        async execute(_toolCallId, params) {
          assertRetainedToolEnabled(agentId, ctx.getRuntimeConfig);
          const currentCfg = resolveCurrentHookConfig();
          const input = readMemoryInput(params);
          const { memoryId = "", text, category } = input;
          if (
            typeof text !== "string" ||
            !isRecallableMemoryText(text) ||
            (category !== undefined && !MEMORY_CATEGORIES.includes(category))
          ) {
            return memoryReplaceFailureResult(
              memoryId,
              "invalid_input",
              `it needs a plain text without message headers, and a category, if set, must be one of: ${MEMORY_CATEGORIES.join(", ")}.`,
            );
          }
          if (isStoredReplyRetry(text)) {
            return memoryReplaceFailureResult(
              memoryId,
              "invalid_input",
              "recall hides OpenClaw's own reply instructions.",
            );
          }
          const rejected = rejectMemoryText(ctx.sessionKey, text, currentCfg.captureMaxChars);
          if (rejected) {
            return rejected;
          }
          const importance = readFiniteNumberParam(input, "importance", { min: 0, max: 1 });
          const missing = () =>
            memoryReplaceFailureResult(
              memoryId,
              "not_found",
              "it was not found. Use memory_recall to get its current ID.",
            );
          if (!memoryId) {
            return missing();
          }
          const findTarget = async () => {
            const memories = await db.list(agentId);
            const previous = memories.find(({ id }) => id === memoryId);
            if (!previous) {
              return { failure: missing() };
            }
            const existing = memories.find(
              (memory) =>
                memory.id !== memoryId &&
                memory.text !== null &&
                isSameMemoryText(memory.text, text),
            );
            return existing
              ? {
                  failure: memoryReplaceFailureResult(
                    memoryId,
                    "conflict",
                    `memory ${existing.id} already has this text. Both were kept.`,
                    existing.id,
                  ),
                }
              : { previous };
          };
          const { failure } = await findTarget();
          if (failure) {
            return failure;
          }

          const vector = await embeddings.embed(agentId, text, currentCfg.embedding);
          return await enqueueKeyedTask({
            tails: replaceTails,
            key: agentId,
            task: async () => {
              const target = await findTarget();
              if (!target.previous) {
                return target.failure;
              }
              const {
                importance: oldImportance,
                category: oldCategory,
                createdAt,
              } = target.previous;
              const replaced = await db.replace(agentId, memoryId, {
                text,
                vector,
                importance: importance ?? oldImportance,
                category: category ?? oldCategory,
                createdAt,
              });
              return replaced
                ? textResult(`Replaced memory ${memoryId}: "${truncateUtf16Safe(text, 100)}..."`, {
                    action: "replaced",
                    id: memoryId,
                  })
                : missing();
            },
          });
        },
      }));
    }

    registerMemoryTool("memory_forget", (ctx, agentId) => ({
      label: "Memory Forget",
      description: "Delete specific memories. GDPR-compliant.",
      parameters: memoryForgetSchema,
      async execute(_toolCallId, params) {
        assertRetainedToolEnabled(agentId, ctx.getRuntimeConfig);
        const { query, memoryId } = params as { query?: string; memoryId?: string };

        if (memoryId) {
          const deleted = await db.delete(agentId, memoryId);
          if (!deleted) {
            return memoryDeleteFailureResult(memoryId);
          }
          return textResult(`Memory ${memoryId} forgotten.`, {
            action: "deleted",
            id: memoryId,
          });
        }

        if (query) {
          const currentCfg = resolveCurrentHookConfig();
          const recallMaxChars = currentCfg.recallMaxChars;
          const vector = await embeddings.embed(
            agentId,
            normalizeRecallQuery(query, recallMaxChars),
            currentCfg.embedding,
          );
          const results = await db.search(agentId, vector, 5, 0.7);

          if (results.length === 0) {
            return textResult("No matching memories found.", { found: 0 });
          }

          const singleResult = results.length === 1 ? results[0] : undefined;
          if (singleResult && singleResult.score > 0.9) {
            const deleted = await db.delete(agentId, singleResult.entry.id);
            if (!deleted) {
              return memoryDeleteFailureResult(singleResult.entry.id);
            }
            const text = formatRecalledMemoryForModel(singleResult.entry.text, recallMaxChars);
            return textResult(`Forgotten: "${text}"`, {
              action: "deleted",
              id: singleResult.entry.id,
            });
          }

          const list = results
            .map((r) => `- [${r.entry.id}] ${truncateUtf16Safe(r.entry.text, 60)}...`)
            .join("\n");

          const sanitizedCandidates = results.map((r) => ({
            id: r.entry.id,
            text: r.entry.text,
            category: r.entry.category,
            score: r.score,
          }));

          return textResult(`Found ${results.length} candidates. Specify memoryId:\n${list}`, {
            action: "candidates",
            candidates: sanitizedCandidates,
          });
        }

        return textResult("Provide query or memoryId.", { error: "missing_param" });
      },
    }));

    registerMemoryCli(api, db, embeddings, resolveCliAgentId, resolveCurrentHookConfig, {
      dbPath: resolvedDbPath,
      storageOptions: cfg.storageOptions,
    });

    api.on(
      "before_prompt_build",
      async (event, ctx) => {
        if (isIncognitoSessionKey(ctx.sessionKey)) {
          return undefined;
        }
        const currentCfg = resolveCurrentHookConfig();
        const recallMaxChars = currentCfg.recallMaxChars;
        if (!currentCfg.autoRecall) {
          return undefined;
        }
        const toolAuthority = ctx.toolAuthority;
        if (!toolAuthority) {
          api.logger.debug?.(
            "memory-lancedb: auto-recall skipped because this prompt has no turn tool authority",
          );
          return undefined;
        }
        toolAuthority.assertActive();
        if (!toolAuthority.allows("memory_recall")) {
          api.logger.debug?.("memory-lancedb: auto-recall skipped by turn tool policy");
          return undefined;
        }
        const agentId = resolveEnabledAgentId(ctx.agentId);
        if (!agentId || !event.prompt || event.prompt.length < 5) {
          return undefined;
        }
        const cooldown = readMemoryRecallCooldown(agentId);
        if (cooldown) {
          api.logger.debug?.(
            `memory-lancedb: auto-recall skipped during recall cooldown: ${cooldown.error}`,
          );
          return undefined;
        }

        try {
          const recallQuery = normalizeRecallQuery(
            dropMediaNoteLines(event.prompt),
            recallMaxChars,
          );
          if (!recallQuery) {
            return undefined;
          }
          toolAuthority.assertActive();
          const recallOperation = startMemoryRecall({
            timeoutMs: AUTO_RECALL_TIMEOUT_MS,
            embed: (timeoutMs) =>
              embeddings.embed(agentId, recallQuery, currentCfg.embedding, timeoutMs()),
            beforeSearch: () => toolAuthority.assertActive(),
            search: (vector, timeoutMs) =>
              db.search(agentId, vector, AUTO_RECALL_OVERFETCH_LIMIT, 0.3, {
                timeoutMs,
                omitReplyRetries: true,
              }),
          });
          const recall = await recallOperation.result;
          toolAuthority.assertActive();
          if (recall.status === "timeout") {
            if (recallOperation.phase === "embedding") {
              recordMemoryRecallCooldown(
                agentId,
                `auto-recall timed out after ${Math.round(AUTO_RECALL_TIMEOUT_MS / 1000)}s`,
              );
            }
            api.logger.warn?.(
              `memory-lancedb: auto-recall timed out after ${AUTO_RECALL_TIMEOUT_MS}ms; skipping memory injection to avoid stalling agent startup`,
            );
            return undefined;
          }

          const cleanResults = cleanMemorySearchResults(recall.value)
            .map(({ entry }) => entry)
            .slice(0, AUTO_RECALL_RESULT_CAP);
          if (cleanResults.length === 0) {
            return undefined;
          }
          api.logger.info?.(
            `memory-lancedb: injecting ${cleanResults.length} memories into context`,
          );
          const context = formatRelevantMemoriesContext(cleanResults, recallMaxChars);
          return context ? { prependContext: context } : undefined;
        } catch (err) {
          if (
            err instanceof MemoryRecallEmbeddingError &&
            isMemoryRecallTimeoutError(err.originalError)
          ) {
            recordMemoryRecallCooldown(agentId, formatErrorMessage(err.originalError));
          }
          api.logger.warn(`memory-lancedb: recall failed: ${String(err)}`);
          return undefined;
        }
      },
      { requiresToolAuthority: true },
    );

    api.on("agent_end", async (event, ctx) => {
      const captureAllowed = ctx.toolNames?.includes("memory_store") === true;
      if (
        captureStopped ||
        !ctx.agentId?.trim() ||
        (!event.success && captureAllowed) ||
        !event.messages?.length ||
        isIncognitoSessionKey(ctx.sessionKey)
      ) {
        return;
      }
      const agentId = normalizeAgentId(ctx.agentId);
      const rawCursorKey = ctx.sessionKey ?? ctx.sessionId;
      const cursorKey = rawCursorKey ? `${agentId}:${rawCursorKey}` : undefined;
      try {
        await enqueueKeyedTask({
          tails: autoCaptureTasks,
          key: cursorKey ?? agentId,
          task: async () => {
            const currentCfg = resolveCurrentHookConfig();
            if (captureStopped || !currentCfg.autoCapture) {
              return;
            }
            const session: AutoCaptureSession = (cursorKey
              ? autoCaptureSessions.get(cursorKey)
              : undefined) ?? {
              messages: [],
              completedTexts: new Set<string>(),
            };
            const progress = prepareAutoCaptureMessages(event.messages, session.messages);
            session.messages = progress.filter((entry) => entry !== undefined);
            const { completedTexts } = session;
            if (cursorKey) {
              autoCaptureSessions.set(cursorKey, session);
            }
            if (!captureAllowed) {
              for (const entry of session.messages) {
                entry.visited = true;
              }
              return;
            }
            if (!resolveEnabledAgentId(agentId)) {
              return;
            }
            let stored = 0;
            let capturableSeen = 0;
            for (const [index, message] of event.messages.entries()) {
              const entry = progress[index];
              if (!entry || entry.visited) {
                continue;
              }
              for (const text of extractUserTextContent(message)) {
                const sanitized = sanitizeForMemoryCapture(text);
                if (
                  !sanitized ||
                  !shouldCapture(sanitized, {
                    customTriggers: currentCfg.customTriggers,
                    maxChars: currentCfg.captureMaxChars,
                  })
                ) {
                  continue;
                }
                const textFingerprint = captureFingerprint(sanitized);
                if (!completedTexts.has(textFingerprint)) {
                  if (++capturableSeen > MAX_AUTO_CAPTURE_TEXTS_PER_TURN) {
                    continue;
                  }
                  if (captureStopped) {
                    return;
                  }
                  const vector = await embeddings.embed(agentId, sanitized, currentCfg.embedding);
                  if (captureStopped) {
                    return;
                  }
                  const existing = await findCleanDuplicateMemory(db, agentId, vector);
                  if (captureStopped) {
                    return;
                  }
                  if (!existing) {
                    await db.store(agentId, {
                      text: sanitized,
                      vector,
                      importance: 0.7,
                      category: detectCategory(sanitized),
                    });
                    stored++;
                  }
                }
                completedTexts.add(textFingerprint);
                if (completedTexts.size > MAX_RECENT_AUTO_CAPTURE_TEXTS) {
                  completedTexts.delete(completedTexts.values().next().value!);
                }
              }
              entry.visited = true;
            }

            if (stored > 0) {
              api.logger.info(`memory-lancedb: auto-captured ${stored} memories`);
            }
          },
        });
      } catch (err) {
        api.logger.warn(`memory-lancedb: capture failed: ${String(err)}`);
      }
    });

    api.on("session_end", async (event, ctx) => {
      if (event.reason === "compaction") {
        return;
      }
      const agentId = ctx.agentId ? normalizeAgentId(ctx.agentId) : undefined;
      const rawCursorKey = ctx.sessionKey ?? event.sessionKey ?? ctx.sessionId ?? event.sessionId;
      const nextCursorKey = event.nextSessionKey ?? event.nextSessionId;
      await Promise.all(
        [...new Set([rawCursorKey, nextCursorKey])].map(async (key) => {
          if (!agentId || !key) {
            return;
          }
          const cursorKey = `${agentId}:${key}`;
          await enqueueKeyedTask({
            tails: autoCaptureTasks,
            key: cursorKey,
            task: async () => {
              autoCaptureSessions.delete(cursorKey);
            },
          });
        }),
      );
    });

    api.registerService({
      id: "memory-lancedb",
      start: () => {
        db.start();
        embeddings.start();
        captureStopped = false;
        api.logger.info(
          `memory-lancedb: initialized (db: ${resolvedDbPath}, model: ${cfg.embedding.model})`,
        );
      },
      stop: async () => {
        captureStopped = true;
        try {
          await Promise.all(autoCaptureTasks.values());
          await embeddings.close?.();
        } finally {
          autoCaptureSessions.clear();
          await db.close();
          memoryRecallCooldowns.clear();
          api.logger.info("memory-lancedb: stopped");
        }
      },
    });
  },
});
