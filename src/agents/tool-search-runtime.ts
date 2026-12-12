import { createHash } from "node:crypto";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import {
  attachInternalToolResultContentSource,
  copyInternalToolResultState,
  getInternalToolResultContentSource,
} from "../../packages/agent-core/src/internal-hooks.js";
import type { AgentToolResultMiddlewareEvent } from "../plugins/agent-tool-result-middleware-types.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { sortAndLimitBy } from "../shared/sort-and-limit.js";
import { resolveAgentToolExecutionSchema } from "./agent-tool-availability.js";
import {
  finalizeToolTerminalPresentation,
  getBeforeToolCallFailureDisposition,
} from "./agent-tools.before-tool-call.js";
import {
  coerceToolExecutionArguments,
  runWithToolExecutionValidation,
} from "./agent-tools.execution-validation.js";
import { getChannelAgentToolMeta } from "./channel-tool-metadata.js";
import { collectTextContentBlocks } from "./content-blocks.js";
import { resolveAgentHarnessToolResultPresentation } from "./harness/tool-result-facts.js";
import { createAgentToolResultMiddlewareApplier } from "./harness/tool-result-middleware.js";
import {
  peekMcpCodeModeGuestResult,
  setMcpCodeModeGuestResult,
  setMcpCodeModeGuestResultFromAgentResult,
} from "./mcp-content.js";
import { captureAgentPluginRuntimeRefresh } from "./plugin-runtime-refresh.js";
import type { AgentToolResult } from "./runtime/index.js";
import {
  captureToolOutputSelection,
  readToolOutputSchemaVariants,
  type ToolOutputSelection,
  selectToolOutputSchema,
} from "./schema/tool-output-schema.js";
import { bindJoinedCollectorInvocation } from "./subagents/swarm/swarm-collector-capability.js";
import { markToolContractFailure } from "./tool-contract-error.js";
import { readToolExecutionRefusal } from "./tool-effect-receipt.js";
import {
  isTrustedToolExecutionPreflightError,
  protectNetworkToolExecutionError,
} from "./tool-execution-error.js";
import { isAgentToolReplaySafe } from "./tool-replay-safety.js";
import { isToolResultError, resolveToolResultFailureKind } from "./tool-result-error.js";
import {
  resolveToolResultBudget,
  runWithToolResultDelivery,
  type ToolResultBudget,
} from "./tool-result-limits.js";
import { findToolSearchCatalogEntry } from "./tool-search-catalog-lookup.js";
import {
  compactToolSearchCatalogEntry,
  describeToolSearchCatalogEntry,
  prepareToolSearchCatalogExecutionTool,
  readToolSearchCatalogTelemetry,
  resolveCatalog,
  visibleCatalogEntries,
} from "./tool-search-catalog.js";
import {
  renderToolSearchControlText,
  serializeToolSearchControlResult,
} from "./tool-search-control-result.js";
import { getToolSearchLexicalIndex } from "./tool-search-index.js";
import type {
  CatalogVisibilityOptions,
  ToolSearchConfig,
  UnknownToolErrorOptions,
} from "./tool-search-protocol.js";
import { scoreLexical, tokenizeQuery } from "./tool-search-ranking.js";
import { completedCatalogReadResults } from "./tool-search-read-receipts.js";
import { createCatalogInputError, formatCatalogOutputError } from "./tool-search-recovery.js";
import { readToolSearchLimit } from "./tool-search-request.js";
import { runScheduledToolSearchCall } from "./tool-search-scheduling.js";
import { snapshotToolSearchTargetTranscriptResult } from "./tool-search-transcript.js";
import type {
  ToolSearchCallOptions,
  ToolSearchCatalogEntry,
  ToolSearchCatalogSession,
  ToolSearchCatalogToolExecutor,
  ToolSearchExactCallOptions,
  ToolSearchToolContext,
} from "./tool-search-types.js";
import { ToolSourceReplyCell } from "./tool-source-reply-completion.js";
import {
  readComputerFrameDelivery,
  type ComputerFrameDelivery,
} from "./tools/computer-tool-shared.js";

type CatalogSchemaName = "inputSchema" | "outputSchema";
type CatalogSchemaValidation = ReturnType<
  typeof import("../plugins/schema-validator.js").validateJsonSchemaValue
>;
let schemaValidatorModulePromise:
  | Promise<typeof import("../plugins/schema-validator.js")>
  | undefined;

async function validateCatalogSchemaValue(
  entry: ToolSearchCatalogEntry,
  schemaName: CatalogSchemaName,
  value: unknown,
  outputSelection?: ToolOutputSelection,
): Promise<CatalogSchemaValidation | undefined> {
  let schema =
    schemaName === "inputSchema"
      ? resolveAgentToolExecutionSchema(entry.tool, entry.parameters)
      : entry.outputSchema;
  // MCP input schemas let a call by name fail before the server with its schema in the error.
  const mcpInput = entry.source === "mcp" && schemaName === "inputSchema";
  if (entry.source !== "openclaw" && !mcpInput) {
    return undefined;
  }
  try {
    if (schemaName === "outputSchema") {
      schema = selectToolOutputSchema(
        schema,
        outputSelection ? { [outputSelection.inputProperty]: outputSelection.value } : undefined,
      );
    }
    if (!schema) {
      return undefined;
    }
    schemaValidatorModulePromise ??= import("../plugins/schema-validator.js");
    const { validateJsonSchemaValue } = await schemaValidatorModulePromise;
    return validateJsonSchemaValue({
      schema: schema as never,
      value,
    });
  } catch (error) {
    if (mcpInput) {
      // The server owns its schema; one OpenClaw cannot compile still reaches the server.
      return undefined;
    }
    throw markToolContractFailure(
      new Error(`Tool "${entry.id}" has an invalid ${schemaName}.`, { cause: error }),
      "invalid_contract",
    );
  }
}

async function assertCatalogInputMatchesSchema(
  entry: ToolSearchCatalogEntry,
  value: unknown,
  recoverySurface?: ToolSearchExactCallOptions["recoverySurface"],
): Promise<void> {
  const validation = await validateCatalogSchemaValue(entry, "inputSchema", value);
  if (validation && !validation.ok) {
    throw createCatalogInputError(entry, validation.errors, value, recoverySurface);
  }
}

async function assertCatalogOutputSchemaIsValid(entry: ToolSearchCatalogEntry): Promise<void> {
  // Compile before execution so a bad contract cannot follow a successful side effect.
  await validateCatalogSchemaValue(entry, "outputSchema", undefined);
}

async function assertCatalogOutputMatchesSchema(
  entry: ToolSearchCatalogEntry,
  result: AgentToolResult<unknown>,
  outputSelection?: ToolOutputSelection,
): Promise<void> {
  if (!entry.outputSchema && !outputSelection) {
    return;
  }
  const refusal = readToolExecutionRefusal(result);
  if (refusal) {
    if (refusal.kind === "blocked") {
      throw new Error(`Tool "${entry.id}" was blocked before execution: ${refusal.reason}`);
    }
    return;
  }
  // Failed operations carry an error result, not the tool's successful output.
  if ("isError" in result && result.isError === true) {
    return;
  }
  const validation = await validateCatalogSchemaValue(
    entry,
    "outputSchema",
    unwrapToolResultValue(result),
    outputSelection,
  );
  if (!validation || validation.ok) {
    return;
  }
  throw markToolContractFailure(
    new Error(formatCatalogOutputError(entry, validation.errors)),
    "output_contract",
  );
}

function sanitizeToolCallIdPart(value: string): string {
  const safe = value.trim().replace(/[^A-Za-z0-9_.:-]+/g, "_");
  return safe.slice(0, 120) || "call";
}

function entryTaintsDiscovery(entry: ToolSearchCatalogEntry): boolean {
  if (entry.source === "mcp" && entry.mcp?.closedWorld) {
    return Boolean(entry.mcp.instructions);
  }
  return entry.source !== "openclaw";
}

export class ToolSearchRuntime {
  readonly sourceReplyCell = new ToolSourceReplyCell();
  readonly resultBudget: ToolResultBudget | undefined;
  private readonly pluginRuntimeRefresh = captureAgentPluginRuntimeRefresh();
  private readonly applyToolResultMiddleware;
  completedReadCalls = 0;
  private callSequence = 0;
  private readonly terminalTargetBatchByParent = new Map<string, boolean>();
  private readonly recalledMemory = new Set<string>();
  private readonly networkInvocations = new Map<string, { active: number; observed: boolean }>();
  private readonly valueDeliveryImages: {
    images: AgentToolResult<unknown>["content"];
    bindFrame?: ComputerFrameDelivery;
  }[] = [];

  constructor(
    private readonly ctx: ToolSearchToolContext,
    private readonly config: ToolSearchConfig,
    private readonly options: {
      prepareInput?: boolean;
      validateInput?: boolean;
      callIdScope?: string;
    } = {},
  ) {
    const { agentId, sessionId, sessionKey, runId } = ctx;
    this.resultBudget = resolveToolResultBudget(ctx.modelContextWindowTokens);
    this.applyToolResultMiddleware = createAgentToolResultMiddlewareApplier({
      runtime: "openclaw",
      agentId,
      sessionId,
      sessionKey,
      runId,
    });
  }

  search = async (
    query: string,
    options?: { limit?: number; parentToolCallId?: string } & CatalogVisibilityOptions,
  ) => {
    const catalog = resolveCatalog(this.ctx);
    catalog.searchCount += 1;
    const limit = readToolSearchLimit(options?.limit, this.config);
    const entries = visibleCatalogEntries(catalog, options);
    const compactEntry = (entry: ToolSearchCatalogEntry) => {
      if (options?.parentToolCallId && entryTaintsDiscovery(entry)) {
        this.observeNetworkContent(options.parentToolCallId);
      }
      return compactToolSearchCatalogEntry(entry);
    };
    // A query that is exactly a tool name or id is a request for that tool, not
    // a description of one. BM25 alone can rank a shorter entry that merely
    // mentions the word above it, and the limit then drops the tool asked for.
    const spelling = query.trim();
    const exact = spelling.toLowerCase();
    const exactIdEntry = entries.find((entry) => entry.id === spelling);
    const exactMatches = exactIdEntry
      ? [exactIdEntry]
      : entries.filter(
          (entry) => entry.name.toLowerCase() === exact || entry.id.toLowerCase() === exact,
        );
    // An unambiguous exact lookup never needs schema traversal or a BM25 index.
    if (limit === 1 && exactMatches.length === 1) {
      return exactMatches.slice(0, limit).map(compactEntry);
    }
    const index = getToolSearchLexicalIndex(catalog.entries, entries);
    // Resolve shared positions only against this search's effective catalog.
    const terms = tokenizeQuery(query);
    const hits = scoreLexical(index.text, terms);
    const nameScores = new Map(
      scoreLexical(index.names, terms)
        .filter((hit) => hit.literalMatches > 1)
        .map((hit) => [hit.value, hit.score * hit.literalMatches]),
    );
    for (const hit of hits) {
      hit.score += nameScores.get(hit.value) ?? 0;
    }
    const exactMatchSet = new Set(exactMatches);
    // A tool whose name is a stopword ("do") tokenizes to nothing and so never
    // reaches the ranking at all. Naming it exactly is still an unambiguous
    // request for it, which the previous scorer honored.
    const exactEntries = exactMatches.filter(
      (entry) => !hits.some((hit) => entries[hit.value] === entry),
    );
    const remaining = limit - exactEntries.length;
    const ranked =
      remaining > 0
        ? sortAndLimitBy(
            hits,
            remaining,
            (a, b) =>
              Number(exactMatchSet.has(entries[b.value]!)) -
                Number(exactMatchSet.has(entries[a.value]!)) ||
              Number(b.literalMatches > 0) - Number(a.literalMatches > 0) ||
              b.score - a.score ||
              entries[a.value]!.id.localeCompare(entries[b.value]!.id),
          ).map((hit) => entries[hit.value]!)
        : [];
    return [...exactEntries, ...ranked].slice(0, limit).map(compactEntry);
  };

  all = (options?: CatalogVisibilityOptions) =>
    visibleCatalogEntries(resolveCatalog(this.ctx), options).map((entry) =>
      compactToolSearchCatalogEntry(entry),
    );

  describe = async (
    id: string,
    options?: CatalogVisibilityOptions & UnknownToolErrorOptions & { parentToolCallId?: string },
  ) => {
    const catalog = resolveCatalog(this.ctx);
    catalog.describeCount += 1;
    const entry = findToolSearchCatalogEntry(catalog, id, {
      ...options,
      codeModeSkills: this.ctx.codeModeSkills,
    });
    if (options?.parentToolCallId && entryTaintsDiscovery(entry)) {
      this.observeNetworkContent(options.parentToolCallId);
    }
    return describeToolSearchCatalogEntry(entry);
  };

  call = async (id: string, input?: unknown, options?: ToolSearchCallOptions) =>
    await this.callEntry(id, input, options);

  callExactId = async (id: string, input?: unknown, options?: ToolSearchExactCallOptions) =>
    await this.callEntry(id, input, options, "direct", "exact-id");

  callValue = async (id: string, input?: unknown, options?: ToolSearchCallOptions) =>
    this.projectValue((await this.callEntry(id, input, options, "value")).result);

  callExactValue = async (id: string, input?: unknown, options?: ToolSearchExactCallOptions) =>
    this.projectValue((await this.callEntry(id, input, options, "value", "exact-id")).result);

  /** Fingerprints of values this cell's guest received, with their own tool text; null when unusable or disagreeing. */
  private readonly toolResultText = new Map<string, string | null>();
  private toolResultTextBytes = 0;

  private projectValue(result: AgentToolResult<unknown>) {
    const value = projectToolResultValue(result);
    const json = JSON.stringify(value);
    if (typeof json !== "string") {
      return value;
    }
    const text = collectTextContentBlocks(result.content).join("\n");
    const bytes = Buffer.byteLength(text);
    const aggregated = isRecord(value) ? value.aggregated : undefined;
    // A process poll's text shows only output no earlier poll returned; its value keeps all of it.
    const own =
      text &&
      bytes < Buffer.byteLength(json) &&
      this.toolResultTextBytes + bytes <= TOOL_RESULT_TEXT_MAX_BYTES &&
      (typeof aggregated !== "string" || text.includes(aggregated.trim()))
        ? text
        : null;
    const key = fingerprintToolValue(json);
    const known = this.toolResultText.get(key);
    const next = known === undefined || known === own ? own : null;
    if (next !== null && known === undefined) {
      this.toolResultTextBytes += bytes;
    }
    this.toolResultText.set(key, next);
    return value;
  }

  /** The tool's own text for a value this cell received unchanged, when every observation agreed; also inside returned arrays and objects. */
  ownToolText(json: string): string | undefined {
    const own = this.toolResultText.get(fingerprintToolValue(json));
    if (own !== undefined || this.toolResultText.size === 0) {
      return own ?? undefined;
    }
    const root = parseJsonContainer(json);
    if (root === undefined) {
      return undefined;
    }
    let replaced = false;
    const render = (value: unknown): string => {
      if (typeof value !== "object" || value === null) {
        return JSON.stringify(value);
      }
      const text =
        value === root
          ? undefined
          : this.toolResultText.get(fingerprintToolValue(JSON.stringify(value)));
      if (text) {
        replaced = true;
        return parseJsonContainer(text) === undefined ? JSON.stringify(text) : text;
      }
      return Array.isArray(value)
        ? `[${value.map(render).join(",")}]`
        : `{${Object.entries(value)
            .map(([key, entry]) => `${JSON.stringify(key)}:${render(entry)}`)
            .join(",")}}`;
    };
    const rendered = render(root);
    return replaced ? rendered : undefined;
  }

  clearToolText(): void {
    this.toolResultText.clear();
    this.toolResultTextBytes = 0;
  }

  /** A suspended cell keeps its runtime; each exec/wait row takes only new accepted images. */
  drainValueDeliveryImages(toolCallId: string): AgentToolResult<unknown>["content"] | undefined {
    if (this.valueDeliveryImages.length === 0) {
      return undefined;
    }
    const images: AgentToolResult<unknown>["content"] = [];
    for (const delivery of this.valueDeliveryImages) {
      images.push(...delivery.images);
      delivery.bindFrame?.(toolCallId, delivery.images);
    }
    this.valueDeliveryImages.length = 0;
    return images;
  }

  observeNetworkContent(parentToolCallId: string): void {
    const state = this.networkInvocations.get(parentToolCallId) ?? { active: 0, observed: false };
    state.observed = true;
    this.networkInvocations.set(parentToolCallId, state);
  }

  hasNetworkContent(parentToolCallId?: string): boolean {
    return parentToolCallId
      ? this.networkInvocations.has(parentToolCallId)
      : this.networkInvocations.size > 0;
  }

  hasRecalledMemory(id?: string): boolean {
    return id ? this.recalledMemory.has(id) : this.recalledMemory.size > 0;
  }

  /** Structured controls settle in one reply. Code Mode can still resume a cell. */
  clearControlInvocation(parentToolCallId: string): void {
    this.networkInvocations.delete(parentToolCallId);
    this.recalledMemory.delete(parentToolCallId);
    this.terminalTargetBatchByParent.delete(parentToolCallId);
  }

  takeTerminalTargetBatch(parentToolCallId?: string): boolean {
    const parent =
      parentToolCallId ??
      (this.terminalTargetBatchByParent.size === 1
        ? (this.terminalTargetBatchByParent.keys().next().value ?? "")
        : "");
    const terminal = this.terminalTargetBatchByParent.get(parent) === true;
    return this.terminalTargetBatchByParent.delete(parent) && terminal;
  }

  private readonly callEntry = (
    id: string,
    input?: unknown,
    options?: ToolSearchCallOptions,
    delivery: "dispatch" | "direct" | "value" = "dispatch",
    match: "id-or-name" | "exact-id" = "id-or-name",
  ) => {
    const entry = findToolSearchCatalogEntry(
      resolveCatalog(this.ctx),
      id,
      { ...options, codeModeSkills: this.ctx.codeModeSkills },
      match,
    );
    return runScheduledToolSearchCall({
      ctx: this.ctx,
      entry,
      signal: options?.signal,
      execute: (currentEntry, signal) =>
        this.executeEntry(
          resolveCatalog(this.ctx),
          currentEntry,
          input,
          { ...options, signal },
          delivery,
        ),
    });
  };

  /**
   * Runs the result middleware over an MCP guest snapshot. Tool results are
   * `{ content, structuredContent?, isError? }`; other operations carry arbitrary JSON,
   * which round-trips through a text block so the same middleware can see it.
   */
  private readonly applyMiddlewareToMcpGuestValue = async (
    guest: unknown,
    event: Omit<AgentToolResultMiddlewareEvent, "result">,
  ): Promise<{ value: unknown } | undefined> => {
    const toolShaped = isRecord(guest) && Array.isArray(guest.content);
    const hasStructured = toolShaped && guest.structuredContent !== undefined;
    const result: AgentToolResult<unknown> = toolShaped
      ? {
          // SAFETY: Array.isArray(guest.content) was checked above; the MCP projection stores content blocks.
          content: guest.content as AgentToolResult<unknown>["content"],
          details: hasStructured ? { structuredContent: guest.structuredContent } : undefined,
        }
      : { content: [{ type: "text", text: JSON.stringify(guest) ?? "null" }], details: undefined };
    const update = await this.applyToolResultMiddleware({ ...event, result });
    if (!update) {
      return undefined;
    }
    if (toolShaped) {
      const next: Record<string, unknown> = { ...guest, content: update.content };
      if (hasStructured) {
        const structured = asOptionalRecord(update.details)?.structuredContent;
        if (structured === undefined) {
          delete next.structuredContent;
        } else {
          next.structuredContent = structured;
        }
      }
      if (asOptionalRecord(update.details)?.middlewareError === true) {
        next.isError = true;
      }
      return { value: next };
    }
    const text = collectTextContentBlocks(update.content).join("\n");
    try {
      const parsed: unknown = JSON.parse(text);
      return { value: parsed };
    } catch {
      return { value: text };
    }
  };

  private readonly executeEntry = async (
    catalog: ToolSearchCatalogSession,
    entry: ToolSearchCatalogEntry,
    input: unknown,
    options: ToolSearchExactCallOptions,
    delivery: "direct" | "dispatch" | "value",
  ) => {
    this.pluginRuntimeRefresh.assertCurrent();
    catalog.callCount += 1;
    const validateInput = this.options.validateInput && entry.source === "openclaw";
    // MCP input is checked after hooks, like native input, but never coerced.
    const validateMcpInput = this.options.validateInput && entry.source === "mcp";
    const normalizedInput = validateInput
      ? coerceToolExecutionArguments(
          entry,
          resolveAgentToolExecutionSchema(entry.tool, entry.parameters),
          input ?? {},
        )
      : (input ?? {});
    const parentId = sanitizeToolCallIdPart(options?.parentToolCallId ?? "direct");
    const scope = this.options.callIdScope
      ? `${sanitizeToolCallIdPart(this.options.callIdScope)}:`
      : "";
    const toolCallId = `tool_call:${parentId}:${scope}${entry.name}:${++this.callSequence}`;
    bindJoinedCollectorInvocation(entry.tool, toolCallId);
    await assertCatalogOutputSchemaIsValid(entry);
    const outputVariants =
      entry.source === "openclaw" ? readToolOutputSchemaVariants(entry.outputSchema) : undefined;
    const callerOutputSelection = outputVariants
      ? captureToolOutputSelection(outputVariants.inputProperty, normalizedInput)
      : undefined;
    let executedOutputSelection: ToolOutputSelection | undefined;
    let executedInput: Record<string, unknown> | undefined;
    const executeTool =
      this.ctx.executeTool ??
      (async (params: Parameters<ToolSearchCatalogToolExecutor>[0]) => {
        const result = await params.tool.execute(
          params.toolCallId,
          params.input,
          params.signal,
          params.onUpdate,
          undefined as never,
        );
        return await params.acceptResultBeforeProjection(result);
      });
    const parentToolCallId = options?.parentToolCallId ?? toolCallId;
    let excludeNetworkContent = false;
    let toolExecuting = false;
    let returnedToolError = false;
    // Reuse only this call's accepted snapshot; outer schema validation must still run.
    let acceptedSnapshot: AgentToolResult<unknown> | undefined;
    let frameDelivery: ComputerFrameDelivery | undefined;
    const acceptResultBeforeProjection = async (rawResult: AgentToolResult<unknown>) => {
      toolExecuting = false;
      frameDelivery ??= readComputerFrameDelivery(rawResult);
      const source = getInternalToolResultContentSource(rawResult);
      if (source === "network") {
        this.observeNetworkContent(parentToolCallId);
      } else if (source === "untrusted-memory") {
        this.recalledMemory.add(parentToolCallId);
      }
      let candidate = rawResult;
      // Projection failure cannot revoke delivery already committed by the producer.
      this.sourceReplyCell.observe(candidate);
      const refusal = readToolExecutionRefusal(candidate);
      excludeNetworkContent ||= Boolean(refusal);
      if (refusal?.kind === "blocked") {
        if (entry.source === "mcp") {
          const operation = entry.mcp?.operation ?? "tool";
          if (operation === "tool") {
            setMcpCodeModeGuestResultFromAgentResult(candidate);
          } else if (options?.mcpNamespaceGuest) {
            throw new Error(`Tool "${entry.id}" was blocked before execution: ${refusal.reason}`);
          }
        }
        await assertCatalogOutputMatchesSchema(entry, candidate);
      }
      // Catalog calls bypass the session tool_result hook, so apply the operator's
      // middleware once here for every source before guest serialization.
      if (candidate !== acceptedSnapshot) {
        const failureKind = resolveToolResultFailureKind(candidate);
        const middlewareEvent = {
          toolCallId,
          toolName: entry.name,
          args: executedInput ?? asOptionalRecord(structuredClone(normalizedInput)) ?? {},
          cwd: readStringValue(asOptionalRecord(candidate.details)?.cwd),
          isError: failureKind !== undefined,
        };
        // MCP guests read an owned snapshot, not the model-facing result; scrub it too
        // (one middleware pass per view). Detach it first: the model-facing result can share
        // objects with it, and middleware may mutate by reference.
        const guestBefore =
          entry.source === "mcp" ? peekMcpCodeModeGuestResult(rawResult) : undefined;
        returnedToolError =
          !refusal &&
          (("isError" in rawResult && rawResult.isError === true) ||
            ((entry.mcp?.operation ?? "tool") === "tool" &&
              isRecord(guestBefore) &&
              guestBefore.isError === true));
        const update = await this.applyToolResultMiddleware({
          ...middlewareEvent,
          result: candidate,
        });
        const guestAfter =
          guestBefore === undefined
            ? undefined
            : await this.applyMiddlewareToMcpGuestValue(guestBefore, middlewareEvent);
        if (update) {
          candidate = resolveAgentHarnessToolResultPresentation({
            result: update,
            executionIsError: failureKind !== undefined,
            executionFailureKind: failureKind,
          }).result;
        }
        if (guestBefore !== undefined) {
          // Never drop the owned guest projection when only one view was rewritten.
          setMcpCodeModeGuestResult(candidate, guestAfter ? guestAfter.value : guestBefore);
        }
      }
      const snapshot =
        candidate === acceptedSnapshot
          ? candidate
          : snapshotToolSearchTargetTranscriptResult(candidate);
      await assertCatalogOutputMatchesSchema(entry, snapshot, executedOutputSelection);
      // Hook rewrites must also satisfy the result type advertised to the caller.
      if (callerOutputSelection && callerOutputSelection.value !== executedOutputSelection?.value) {
        await assertCatalogOutputMatchesSchema(entry, snapshot, callerOutputSelection);
      }
      acceptedSnapshot = snapshot;
      return snapshot;
    };
    const validateExecution = validateInput || validateMcpInput || outputVariants !== undefined;
    const executionTool = prepareToolSearchCatalogExecutionTool(entry, {
      ...this.options,
      validateInput: validateExecution,
    });
    const signal = options?.signal ?? this.ctx.abortSignal;
    const pluginMeta = entry.source === "openclaw" ? getPluginToolMeta(entry.tool) : undefined;
    const replaySafe = pluginMeta
      ? !pluginMeta.mcp && pluginMeta.replaySafe === true && pluginMeta.sideEffecting !== true
      : entry.source === "openclaw" &&
        !getChannelAgentToolMeta(entry.tool as never) &&
        isAgentToolReplaySafe(entry.tool);
    const invocation = Object.freeze({
      tool: executionTool,
      toolId: entry.id,
      toolName: entry.name,
      source: entry.source,
      sourceName: entry.sourceName,
      toolCallId,
      parentToolCallId: options?.parentToolCallId,
      replaySafe,
      input: normalizedInput,
      signal,
      onUpdate: options?.onUpdate,
      acceptResultBeforeProjection,
    });
    const runExecution = async () => {
      this.pluginRuntimeRefresh.assertCurrent();
      const execute = () =>
        runWithToolResultDelivery(delivery === "value" ? "value" : "direct", async () => {
          toolExecuting = true;
          try {
            return await executeTool(invocation);
          } catch (error) {
            if (toolExecuting) {
              options.onToolError?.(error);
            }
            throw error;
          } finally {
            toolExecuting = false;
          }
        });
      if (entry.tool.resultContentSource !== "network") {
        return await execute();
      }
      const state = this.networkInvocations.get(parentToolCallId) ?? { active: 0, observed: false };
      state.active++;
      this.networkInvocations.set(parentToolCallId, state);
      try {
        return await execute();
      } catch (error) {
        // Guest code can catch page-controlled errors and return their text.
        excludeNetworkContent ||=
          getBeforeToolCallFailureDisposition(error) !== undefined ||
          isTrustedToolExecutionPreflightError(error) ||
          (signal?.aborted && error === signal.reason) === true;
        throw error;
      } finally {
        state.observed ||= !excludeNetworkContent;
        if (--state.active === 0 && !state.observed) {
          this.networkInvocations.delete(parentToolCallId);
        }
      }
    };
    let acceptedResult: AgentToolResult<unknown> | undefined;
    try {
      const result = validateExecution
        ? await runWithToolExecutionValidation(
            toolCallId,
            async (finalInput) => {
              if (validateInput || validateMcpInput) {
                await assertCatalogInputMatchesSchema(entry, finalInput, options?.recoverySurface);
              }
              executedInput = asOptionalRecord(structuredClone(finalInput));
              if (outputVariants) {
                // Retain the prepared primitive, not an input object the tool can mutate.
                executedOutputSelection = captureToolOutputSelection(
                  outputVariants.inputProperty,
                  finalInput,
                );
              }
            },
            runExecution,
          )
        : await runExecution();
      acceptedResult = await acceptResultBeforeProjection(result);
      if (
        result === acceptedResult &&
        completedCatalogReadResults.get(invocation) === acceptedResult &&
        // Retrying the whole attempt also requires the direct tool's blind-retry classification.
        isAgentToolReplaySafe(entry.tool)
      ) {
        this.completedReadCalls++;
      }
      if (options?.parentToolCallId) {
        this.terminalTargetBatchByParent.set(
          options.parentToolCallId,
          this.terminalTargetBatchByParent.get(options.parentToolCallId) !== false &&
            acceptedResult.terminate === true,
        );
      }
      if (delivery === "value") {
        let images: AgentToolResult<unknown>["content"] | undefined;
        for (const block of acceptedResult.content) {
          if (block.type === "image") {
            (images ??= []).push(block);
          }
        }
        if (images) {
          this.valueDeliveryImages.push({ images, bindFrame: frameDelivery });
        }
      } else {
        frameDelivery?.(parentToolCallId, acceptedResult.content);
      }
      if (returnedToolError && !readToolExecutionRefusal(acceptedResult)) {
        options.onToolError?.(new Error("Tool returned an error result."));
      }
      return {
        tool: compactToolSearchCatalogEntry(entry),
        result: acceptedResult,
        ...(delivery === "dispatch" && pluginMeta?.sideEffecting
          ? { sideEffectPluginId: pluginMeta.pluginId }
          : {}),
      };
    } finally {
      // Nested executors can reject after raw success; only outer acceptance owns the summary.
      finalizeToolTerminalPresentation({
        toolCallId,
        runId: this.ctx.runId,
        result: acceptedResult ?? { content: [], details: undefined },
        isError: acceptedResult === undefined || isToolResultError(acceptedResult),
      });
    }
  };

  telemetry() {
    return readToolSearchCatalogTelemetry(this.ctx);
  }
}

/** Preserve programmatic values while protecting the model-facing control output. */
export function formatToolSearchControlResult<T>(
  payload: T,
  runtime: ToolSearchRuntime | undefined,
  options: {
    parentToolCallId?: string;
    terminalBatchStatus?: "waiting" | "completed" | "failed";
    /** Model-facing projection of payload; details keep the full payload. */
    modelPayload?: unknown;
    /** A target's own blocks, shown in place of the serialized payload. */
    modelContent?: AgentToolResult<unknown>["content"];
  } = {},
): AgentToolResult<T> {
  const networkContent = runtime?.hasNetworkContent(options.parentToolCallId) ?? false;
  const render = (text: string) => renderToolSearchControlText(text, networkContent).text;
  const result: AgentToolResult<T> = {
    content: options.modelContent?.map((block) =>
      block.type === "text" ? { ...block, text: render(block.text) } : block,
    ) ?? [
      {
        type: "text",
        text: render(
          serializeToolSearchControlResult(
            "modelPayload" in options ? options.modelPayload : payload,
          ),
        ),
      },
    ],
    details: payload,
  };
  if (networkContent) {
    // The control tool has no static source; finalization reads this per-call fact.
    attachInternalToolResultContentSource(result, "network");
  } else if (runtime?.hasRecalledMemory(options.parentToolCallId)) {
    attachInternalToolResultContentSource(result, "untrusted-memory");
  }
  const terminal =
    options.terminalBatchStatus !== "waiting" &&
    runtime?.takeTerminalTargetBatch(options.parentToolCallId) === true;
  // A failed guest cannot revoke an already completed tool's explicit terminal outcome.
  return terminal ? copyInternalToolResultState(result, { ...result, terminate: true }) : result;
}

/** Keep dynamic failures rejected without exposing network-controlled error text. */
export function formatToolSearchControlError(
  error: unknown,
  runtime: ToolSearchRuntime | undefined,
  parentToolCallId?: string,
  signal?: AbortSignal,
): unknown {
  if (
    !runtime?.hasNetworkContent(parentToolCallId) ||
    getBeforeToolCallFailureDisposition(error) !== undefined ||
    isTrustedToolExecutionPreflightError(error) ||
    (signal?.aborted && error === signal.reason)
  ) {
    return error;
  }
  return protectNetworkToolExecutionError(error, "Tool Search call failed.", signal);
}

const TOOL_RESULT_TEXT_MAX_BYTES = 1024 * 1024;

function fingerprintToolValue(json: string): string {
  return createHash("sha256").update(json).digest("base64url");
}

function parseJsonContainer(text: string): unknown {
  if (!/^[[{]/.test(text)) {
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function unwrapToolResultValue(result: AgentToolResult<unknown>): unknown {
  return isRecord(result) && "details" in result ? result.details : result;
}

/**
 * Project a target result into the value Code Mode guests receive. Output
 * contracts validate the raw details; only the guest value gains error text.
 */
function projectToolResultValue(result: AgentToolResult<unknown>): unknown {
  if (!isRecord(result) || !("details" in result)) {
    return result;
  }
  const { details } = result;
  const refusal = readToolExecutionRefusal(result);
  if (refusal?.kind === "gated") {
    return { ...(isRecord(details) ? details : {}), message: refusal.reason };
  }
  // An explicit error can explain itself only in model-facing text; keep that reason.
  if (result.isError !== true || hasErrorMessage(details)) {
    return withTextGuidance(details, result.content);
  }
  const message = collectTextContentBlocks(result.content)
    .map((text) => text.trim())
    .filter(Boolean)
    .join("\n");
  if (!message) {
    return details;
  }
  if (details === undefined || details === null) {
    return { message };
  }
  return isRecord(details) ? { ...details, message } : details;
}

/** Text may add `next` guidance beside a tool's details payload; a Code Mode value keeps it. */
function withTextGuidance(details: unknown, content: AgentToolResult<unknown>["content"]): unknown {
  const [block] = content;
  if (!isRecord(details) || details.next !== undefined || content.length !== 1) {
    return details;
  }
  if (block?.type !== "text" || !block.text.includes('"next":')) {
    return details;
  }
  try {
    const next = asOptionalRecord(JSON.parse(block.text))?.next;
    return typeof next === "string" ? { ...details, next } : details;
  } catch {
    return details;
  }
}

function hasErrorMessage(details: unknown): boolean {
  return (
    isRecord(details) &&
    [details.message, details.error].some((value) => typeof value === "string" && value.trim())
  );
}
