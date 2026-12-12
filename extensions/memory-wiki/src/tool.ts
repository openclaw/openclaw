import path from "node:path";
import { optionalFiniteNumberSchema } from "openclaw/plugin-sdk/channel-actions";
import type { MemoryCallerContext } from "openclaw/plugin-sdk/memory-host-search";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { asNonArrayRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import { textResult } from "openclaw/plugin-sdk/tool-results";
import { Type, type Static } from "typebox";
import type { AnyAgentTool, OpenClawConfig } from "../api.js";
import { applyMemoryWikiMutation, normalizeMemoryWikiMutationInput } from "./apply.js";
import {
  WIKI_SEARCH_BACKENDS,
  WIKI_SEARCH_CORPORA,
  type ResolvedMemoryWikiConfig,
} from "./config.js";
import { lintMemoryWikiVault } from "./lint.js";
import { renderWikiMutationSummary, renderWikiSearchResults } from "./presentation.js";
import { WIKI_SEARCH_MODES } from "./query-scoring.js";
import { getMemoryWikiPage, searchMemoryWiki } from "./query.js";
import { syncMemoryWikiImportedSources } from "./source-sync.js";
import { renderMemoryWikiStatus, resolveMemoryWikiStatus } from "./status.js";

const WIKI_SEARCH_TIMEOUT_MS = 30_000;

function formatWikiToolReportPath(config: ResolvedMemoryWikiConfig, reportPath: string): string {
  const vaultRoot = path.resolve(config.vault.path);
  const resolvedReportPath = path.resolve(reportPath);
  const relativeReportPath = path.relative(vaultRoot, resolvedReportPath);
  if (
    !relativeReportPath ||
    relativeReportPath.startsWith("..") ||
    path.isAbsolute(relativeReportPath)
  ) {
    return reportPath;
  }
  return relativeReportPath.replace(/\\/g, "/");
}

const WikiStatusSchema = Type.Object({}, { additionalProperties: false });
const WikiSearchBackendSchema = Type.Union(
  WIKI_SEARCH_BACKENDS.map((value) => Type.Literal(value)),
);
const WikiSearchCorpusSchema = Type.Union(WIKI_SEARCH_CORPORA.map((value) => Type.Literal(value)));
const WikiSearchModeSchema = Type.Union(WIKI_SEARCH_MODES.map((value) => Type.Literal(value)));
const WikiSearchSchema = Type.Object(
  {
    query: Type.String({ minLength: 1 }),
    maxResults: Type.Optional(Type.Integer({ minimum: 1 })),
    backend: Type.Optional(WikiSearchBackendSchema),
    corpus: Type.Optional(WikiSearchCorpusSchema),
    mode: Type.Optional(WikiSearchModeSchema),
  },
  { additionalProperties: false },
);
const WikiGetSchema = Type.Object(
  {
    lookup: Type.String({ minLength: 1 }),
    fromLine: Type.Optional(Type.Integer({ minimum: 1 })),
    lineCount: Type.Optional(Type.Integer({ minimum: 1 })),
    backend: Type.Optional(WikiSearchBackendSchema),
    corpus: Type.Optional(WikiSearchCorpusSchema),
  },
  { additionalProperties: false },
);
const WikiClaimEvidenceSchema = Type.Object(
  {
    kind: Type.Optional(Type.String({ minLength: 1 })),
    sourceId: Type.Optional(Type.String({ minLength: 1 })),
    path: Type.Optional(Type.String({ minLength: 1 })),
    lines: Type.Optional(Type.String({ minLength: 1 })),
    weight: optionalFiniteNumberSchema({ minimum: 0 }),
    note: Type.Optional(Type.String({ minLength: 1 })),
    confidence: optionalFiniteNumberSchema({ minimum: 0, maximum: 1 }),
    privacyTier: Type.Optional(Type.String({ minLength: 1 })),
    updatedAt: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);
const WikiClaimSchema = Type.Object(
  {
    id: Type.Optional(Type.String({ minLength: 1 })),
    text: Type.String({ minLength: 1 }),
    status: Type.Optional(Type.String({ minLength: 1 })),
    confidence: optionalFiniteNumberSchema({ minimum: 0, maximum: 1 }),
    evidence: Type.Optional(Type.Array(WikiClaimEvidenceSchema)),
    updatedAt: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);
const WikiRelationshipSchema = Type.Object(
  {
    targetId: Type.Optional(Type.String({ minLength: 1 })),
    targetPath: Type.Optional(Type.String({ minLength: 1 })),
    targetTitle: Type.Optional(Type.String({ minLength: 1 })),
    kind: Type.Optional(Type.String({ minLength: 1 })),
    weight: optionalFiniteNumberSchema({ minimum: 0 }),
    confidence: optionalFiniteNumberSchema({ minimum: 0, maximum: 1 }),
    evidenceKind: Type.Optional(Type.String({ minLength: 1 })),
    privacyTier: Type.Optional(Type.String({ minLength: 1 })),
    note: Type.Optional(Type.String({ minLength: 1 })),
    updatedAt: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);
const WikiPersonCardSchema = Type.Object(
  {
    canonicalId: Type.Optional(Type.String({ minLength: 1 })),
    handles: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    socials: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    emails: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    timezone: Type.Optional(Type.String({ minLength: 1 })),
    lane: Type.Optional(Type.String({ minLength: 1 })),
    askFor: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    avoidAskingFor: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    bestUsedFor: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    notEnoughFor: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    confidence: optionalFiniteNumberSchema({ minimum: 0, maximum: 1 }),
    privacyTier: Type.Optional(Type.String({ minLength: 1 })),
    lastRefreshedAt: Type.Optional(Type.String({ minLength: 1 })),
  },
  {
    additionalProperties: false,
    description: "For upsert_entity, omit this object to preserve the existing person card.",
  },
);
const WikiApplySchema = Type.Object(
  {
    op: Type.Union([
      Type.Literal("create_synthesis"),
      Type.Literal("upsert_entity"),
      Type.Literal("update_metadata"),
      Type.Literal("synthesis"),
      Type.Literal("entity"),
      Type.Literal("metadata"),
    ]),
    title: Type.Optional(Type.String({ minLength: 1 })),
    body: Type.Optional(Type.String({ minLength: 1 })),
    lookup: Type.Optional(Type.String({ minLength: 1 })),
    entityType: Type.Optional(Type.String({ minLength: 1 })),
    canonicalId: Type.Optional(Type.String({ minLength: 1 })),
    aliases: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        description:
          "For upsert_entity, supply the complete replacement list, not additions. Omit to preserve existing values; [] clears the list.",
      }),
    ),
    privacyTier: Type.Optional(Type.String({ minLength: 1 })),
    bestUsedFor: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        description:
          "For upsert_entity, supply the complete replacement list, not additions. Omit to preserve existing values; [] clears the list.",
      }),
    ),
    notEnoughFor: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        description:
          "For upsert_entity, supply the complete replacement list, not additions. Omit to preserve existing values; [] clears the list.",
      }),
    ),
    relationships: Type.Optional(
      Type.Array(WikiRelationshipSchema, {
        description:
          "For upsert_entity, supply the complete replacement list, not additions. Omit to preserve existing values; [] clears the list.",
      }),
    ),
    personCard: Type.Optional(WikiPersonCardSchema),
    lastRefreshedAt: Type.Optional(Type.String({ minLength: 1 })),
    sourceIds: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        description:
          "For update_metadata and upsert_entity, supply the complete replacement list, not additions. Omit to preserve existing values; [] clears the list.",
      }),
    ),
    claims: Type.Optional(
      Type.Array(WikiClaimSchema, {
        description:
          "For update_metadata and upsert_entity, supply the complete replacement list, not additions. Omit to preserve existing values; [] clears the list.",
      }),
    ),
    contradictions: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        description:
          "For update_metadata and upsert_entity, supply the complete replacement list, not additions. Omit to preserve existing values; [] clears the list.",
      }),
    ),
    questions: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        description:
          "For update_metadata and upsert_entity, supply the complete replacement list, not additions. Omit to preserve existing values; [] clears the list.",
      }),
    ),
    confidence: Type.Optional(Type.Union([Type.Number({ minimum: 0, maximum: 1 }), Type.Null()])),
    status: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);

type WikiToolMemoryContext = {
  agentId?: string;
  agentSessionKey?: string;
  sandboxed?: boolean;
  conversationRecall?: OpenClawPluginToolContext["conversationRecall"];
  signal?: AbortSignal;
  memoryContext?: MemoryCallerContext;
  /** Present while the service runs; it owns import and compile after the search. */
  refreshSources?: () => void;
};

export function createWikiStatusTool(
  config: ResolvedMemoryWikiConfig,
  appConfig?: OpenClawConfig,
  memoryContext: WikiToolMemoryContext = {},
): AnyAgentTool {
  return {
    name: "wiki_status",
    label: "Wiki Status",
    description:
      "Inspect the current memory wiki vault mode, health, and Obsidian CLI availability.",
    parameters: WikiStatusSchema,
    execute: async () => {
      await syncMemoryWikiImportedSources({ config, appConfig, signal: memoryContext.signal });
      const status = await resolveMemoryWikiStatus(config, {
        appConfig,
        callerAgentId: memoryContext.agentId,
      });
      return textResult(renderMemoryWikiStatus(status), status);
    },
  };
}

export function createWikiSearchTool(
  config: ResolvedMemoryWikiConfig,
  appConfig?: OpenClawConfig,
  memoryContext: WikiToolMemoryContext = {},
): AnyAgentTool {
  return {
    name: "wiki_search",
    label: "Wiki Search",
    description:
      "Search wiki pages and, when shared search is enabled, the active memory corpus by title, path, id, or body text.",
    parameters: WikiSearchSchema,
    execute: async (_toolCallId, rawParams, callerSignal) => {
      const params = rawParams as Static<typeof WikiSearchSchema>;
      const deadline = new AbortController();
      const timer = setTimeout(
        () =>
          deadline.abort(
            new Error(`wiki_search timed out after ${WIKI_SEARCH_TIMEOUT_MS / 1000}s`),
          ),
        WIKI_SEARCH_TIMEOUT_MS,
      );
      timer.unref?.();
      const signal = AbortSignal.any(
        [callerSignal, memoryContext.signal, deadline.signal].filter(
          (candidate): candidate is AbortSignal => candidate !== undefined,
        ),
      );
      try {
        return await racePromiseWithAbortSignal(
          async () => {
            if (!memoryContext.refreshSources) {
              // One-shot callers have no service to own background work.
              await syncMemoryWikiImportedSources({
                config,
                appConfig,
                signal: memoryContext.signal ?? signal,
              });
            }
            signal.throwIfAborted();
            // Refresh after the search: a cold read owner activates through the vault queue.
            const results = await searchMemoryWiki({
              config,
              appConfig,
              ...memoryContext,
              signal,
              ...(memoryContext.memoryContext
                ? { memoryContext: { ...memoryContext.memoryContext, signal } }
                : {}),
              query: params.query,
              maxResults: params.maxResults,
              ...(params.backend ? { searchBackend: params.backend } : {}),
              ...(params.corpus ? { searchCorpus: params.corpus } : {}),
              ...(params.mode ? { mode: params.mode } : {}),
            }).finally(() => memoryContext.refreshSources?.());
            signal.throwIfAborted();
            return textResult(renderWikiSearchResults(results), { results });
          },
          signal,
          (abortedSignal) =>
            abortedSignal.reason instanceof Error
              ? abortedSignal.reason
              : new Error("wiki_search aborted"),
        );
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export function createWikiLintTool(
  config: ResolvedMemoryWikiConfig,
  appConfig?: OpenClawConfig,
  { signal }: WikiToolMemoryContext = {},
): AnyAgentTool {
  return {
    name: "wiki_lint",
    label: "Wiki Lint",
    description:
      "Lint the wiki vault and surface structural issues, provenance gaps, contradictions, and open questions.",
    parameters: WikiStatusSchema,
    execute: async () => {
      await syncMemoryWikiImportedSources({ config, appConfig, signal, deferIndexRefresh: true });
      const result = await lintMemoryWikiVault(config, signal ? { signal } : undefined);
      const contradictions = result.issuesByCategory.contradictions.length;
      const openQuestions = result.issuesByCategory["open-questions"].length;
      const provenance = result.issuesByCategory.provenance.length;
      const errors = result.issues.filter((issue) => issue.severity === "error").length;
      const warnings = result.issues.filter((issue) => issue.severity === "warning").length;
      const reportPath = formatWikiToolReportPath(config, result.reportPath);
      const summary =
        result.issueCount === 0
          ? "No wiki lint issues."
          : [
              `Issues: ${result.issueCount} total (${errors} errors, ${warnings} warnings)`,
              `Contradictions: ${contradictions}`,
              `Open questions: ${openQuestions}`,
              `Provenance gaps: ${provenance}`,
              `Report: ${reportPath}`,
            ].join("\n");
      return textResult(summary, {
        issueCount: result.issueCount,
        issues: result.issues,
        issuesByCategory: result.issuesByCategory,
        reportPath,
      });
    },
  };
}

export function createWikiApplyTool(
  config: ResolvedMemoryWikiConfig,
  appConfig?: OpenClawConfig,
  { signal }: WikiToolMemoryContext = {},
): AnyAgentTool {
  return {
    name: "wiki_apply",
    label: "Wiki Apply",
    description:
      "Apply narrow wiki mutations for entities, syntheses, and page metadata without freeform markdown surgery.",
    parameters: WikiApplySchema,
    execute: async (_toolCallId, rawParams) => {
      const mutation = normalizeMemoryWikiMutationInput(rawParams);
      await syncMemoryWikiImportedSources({ config, appConfig, signal });
      const result = await applyMemoryWikiMutation({
        config,
        mutation,
        ...(signal ? { signal } : {}),
      });
      return textResult(renderWikiMutationSummary(result), result);
    },
  };
}

export function createWikiGetTool(
  config: ResolvedMemoryWikiConfig,
  appConfig?: OpenClawConfig,
  memoryContext: WikiToolMemoryContext = {},
): AnyAgentTool {
  return {
    name: "wiki_get",
    label: "Wiki Get",
    description:
      "Read a wiki page by id or relative path, or fall back to the active memory corpus when shared search is enabled.",
    parameters: WikiGetSchema,
    execute: async (_toolCallId, rawParams) => {
      const params = asNonArrayRecord(rawParams) as Partial<Static<typeof WikiGetSchema>>;
      const lookup = typeof params.lookup === "string" ? params.lookup.trim() : "";
      if (!lookup) {
        return textResult("wiki_get requires a non-empty `lookup` path or id.", { found: false });
      }
      await syncMemoryWikiImportedSources({ config, appConfig, signal: memoryContext.signal });
      const result = await getMemoryWikiPage({
        config,
        appConfig,
        ...memoryContext,
        lookup,
        fromLine: params.fromLine,
        lineCount: params.lineCount,
        ...(params.backend ? { searchBackend: params.backend } : {}),
        ...(params.corpus ? { searchCorpus: params.corpus } : {}),
      });
      if (!result) {
        return textResult(`Wiki page not found: ${lookup}`, { found: false });
      }
      return textResult(result.content, { found: true, ...result });
    },
  };
}
