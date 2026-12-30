import { createHash } from "node:crypto";
import type { TextContent } from "@openclaw/llm-core";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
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
  consumePreExecutionBlockedToolCall,
  consumeTrackedToolExecutionStarted,
  recordDispatchedTargetForToolCall,
} from "./agent-tools.before-tool-call.state.js";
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
import { isReadAudioBlock, settleReadAudioMarker } from "./read-audio.js";
import type { AgentToolResult } from "./runtime/index.js";
import {
  captureToolOutputSelection,
  readToolOutputSchemaVariants,
  type ToolOutputSelection,
  selectToolOutputSchema,
} from "./schema/tool-output-schema.js";
import { readGatewaySubagentNotice } from "./subagents/registry/subagent-pending-notice.js";
import { bindJoinedCollectorInvocation } from "./subagents/swarm/swarm-collector-capability.js";
import { markToolContractFailure } from "./tool-contract-error.js";
import { readToolEffectReceipt, readToolExecutionRefusal } from "./tool-effect-receipt.js";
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
  ToolSearchSettledExecution,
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
  codeModeToolCallStarted = false;
  hasCodeModeOutput = false;
  gatewaySubagentNotice?: string;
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
    const spelling = query.trim();
    const exact = spelling.toLowerCase();
    const exactIdEntry = entries.find((entry) => entry.id === spelling);
    const exactMatches = exactIdEntry
      ? [exactIdEntry]
      : entries.filter(
          (entry) => entry.name.toLowerCase() === exact || entry.id.toLowerCase() === exact,
        );
    if (limit === 1 && exactMatches.length === 1) {
      return exactMatches.slice(0, limit).map(compactEntry);
    }
    const index = getToolSearchLexicalIndex(catalog.entries, entries);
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
    this.projectValue(await this.callEntry(id, input, options, "value"));

  callExactValue = async (id: string, input?: unknown, options?: ToolSearchExactCallOptions) =>
    this.projectValue(await this.callEntry(id, input, options, "value", "exact-id"));

  private readonly toolResultText = new Map<
    string,
    { text: string; header: string | undefined } | null
  >();
  private toolResultTextBytes = 0;

  private projectValue({
    tool,
    result,
    input,
  }: {
    tool: { name: string };
    result: AgentToolResult<unknown>;
    input?: unknown;
  }) {
    const value = projectToolResultValue(result);
    const json = JSON.stringify(value);
    if (typeof json !== "string") {
      return value;
    }
    const text = collectTextContentBlocks(result.content).join("\n");
    const bytes = Buffer.byteLength(text);
    const aggregated = isRecord(value) ? value.aggregated : undefined;
    const own =
      text &&
      bytes < Buffer.byteLength(json) &&
      this.toolResultTextBytes + bytes <= TOOL_RESULT_TEXT_MAX_BYTES &&
      (typeof aggregated !== "string" || text.includes(aggregated.trim()))
        ? text
        : null;
    const key = fingerprintToolValue(json);
    const known = this.toolResultText.get(key);
    const header = own === null ? "" : describeToolValue(tool.name, input, value);
    const next =
      own === null || (known !== undefined && known?.text !== own)
        ? null
        : {
            text: own,
            header: known === undefined || known.header === header ? header : undefined,
          };
    if (next !== null && known === undefined) {
      this.toolResultTextBytes += bytes;
    }
    this.toolResultText.set(key, next);
    return value;
  }

  ownToolText(json: string): string | undefined {
    const own = this.toolResultText.get(fingerprintToolValue(json));
    if (own !== undefined || this.toolResultText.size === 0) {
      return own?.text;
    }
    const root = parseJsonContainer(json);
    if (root === undefined) {
      return undefined;
    }
    if (Array.isArray(root) && root.length > 0) {
      const budget = Buffer.byteLength(json);
      const blocks: string[] = [];
      let bytes = 0;
      for (const value of root) {
        const block =
          typeof value === "object" && value !== null
            ? this.toolResultText.get(fingerprintToolValue(JSON.stringify(value)))
            : undefined;
        if (!block) {
          break;
        }
        const text = `${[`[${blocks.length + 1}]`, block.header].filter(Boolean).join(" ")}\n${block.text}`;
        bytes += Buffer.byteLength(text) + (blocks.length > 0 ? 2 : 0);
        if (bytes > budget) {
          break;
        }
        blocks.push(text);
      }
      if (blocks.length === root.length) {
        return blocks.join("\n\n");
      }
    }
    let replaced = false;
    const render = (value: unknown): string => {
      if (typeof value !== "object" || value === null) {
        return JSON.stringify(value);
      }
      const text =
        value === root
          ? undefined
          : this.toolResultText.get(fingerprintToolValue(JSON.stringify(value)))?.text;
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
    let defaultExecutorStarted = false;
    const executeTool =
      this.ctx.executeTool ??
      (async (params: Parameters<ToolSearchCatalogToolExecutor>[0]) => {
        defaultExecutorStarted = true;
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
    let acceptedSnapshot: AgentToolResult<unknown> | undefined;
    let pendingRecording: TextContent | undefined;
    let frameDelivery: ComputerFrameDelivery | undefined;
    const acceptResultBeforeProjection = async (rawResult: AgentToolResult<unknown>) => {
      frameDelivery ??= readComputerFrameDelivery(rawResult);
      const source = getInternalToolResultContentSource(rawResult);
      if (source === "network") {
        this.observeNetworkContent(parentToolCallId);
      } else if (source === "untrusted-memory") {
        this.recalledMemory.add(parentToolCallId);
      }
      const last = rawResult.content?.[rawResult.content.length - 1];
      if (last?.type === "text" && isReadAudioBlock(last)) {
        pendingRecording = last;
      }
      let candidate = rawResult;
      this.sourceReplyCell.observe(candidate);
      const refusal = readToolExecutionRefusal(candidate);
      excludeNetworkContent ||= Boolean(refusal);
      if (refusal) {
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
      if (candidate !== acceptedSnapshot) {
        const failureKind = resolveToolResultFailureKind(candidate);
        const middlewareEvent = {
          toolCallId,
          toolName: entry.name,
          args: executedInput ?? asOptionalRecord(structuredClone(normalizedInput)) ?? {},
          cwd: readStringValue(asOptionalRecord(candidate.details)?.cwd),
          isError: failureKind !== undefined,
        };
        const guestBefore =
          entry.source === "mcp" ? peekMcpCodeModeGuestResult(rawResult) : undefined;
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
          setMcpCodeModeGuestResult(candidate, guestAfter ? guestAfter.value : guestBefore);
        }
      }
      const snapshot =
        candidate === acceptedSnapshot
          ? candidate
          : snapshotToolSearchTargetTranscriptResult(candidate);
      await assertCatalogOutputMatchesSchema(entry, snapshot, executedOutputSelection);
      if (callerOutputSelection && callerOutputSelection.value !== executedOutputSelection?.value) {
        await assertCatalogOutputMatchesSchema(entry, snapshot, callerOutputSelection);
      }
      if (pendingRecording) {
        const block = snapshot.content?.at(-1);
        settleReadAudioMarker(
          pendingRecording,
          candidate.content?.at(-1) === pendingRecording &&
            block?.type === "text" &&
            !("isError" in snapshot && snapshot.isError === true) &&
            !isToolResultError(snapshot)
            ? block
            : undefined,
        );
        pendingRecording = undefined;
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
    const channelMeta =
      entry.source === "openclaw" ? getChannelAgentToolMeta(entry.tool as never) : undefined;
    const coreTool =
      entry.source === "openclaw" && entry.sourceName === "core" && !pluginMeta && !channelMeta;
    const replaySafe = pluginMeta
      ? !pluginMeta.mcp && pluginMeta.replaySafe === true && pluginMeta.sideEffecting !== true
      : entry.source === "openclaw" && !channelMeta && isAgentToolReplaySafe(entry.tool);
    let settledExecution: ToolSearchSettledExecution | undefined;
    const invocation = Object.freeze({
      tool: executionTool,
      toolId: entry.id,
      toolName: entry.name,
      source: entry.source,
      sourceName: entry.sourceName,
      coreTool,
      toolCallId,
      parentToolCallId: options?.parentToolCallId,
      replaySafe,
      input: normalizedInput,
      signal,
      onUpdate: options?.onUpdate,
      onSettledExecution: (settled: ToolSearchSettledExecution) => {
        settledExecution = settled;
      },
      acceptResultBeforeProjection,
    });
    let targetExecutionStarted = false;
    const runExecution = async () => {
      targetExecutionStarted = true;
      this.pluginRuntimeRefresh.assertCurrent();
      const execute = () =>
        runWithToolResultDelivery(
          delivery === "value" || options.mcpNamespaceGuest ? "value" : "direct",
          () => executeTool(invocation),
        );
      if (entry.tool.resultContentSource !== "network") {
        return await execute();
      }
      const state = this.networkInvocations.get(parentToolCallId) ?? { active: 0, observed: false };
      state.active++;
      this.networkInvocations.set(parentToolCallId, state);
      try {
        return await execute();
      } catch (error) {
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
    let executionError: unknown;
    let hasExecutionError = false;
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
        this.ctx.subagentResultSource === "gateway" &&
        isRecord(acceptedResult.details) &&
        (entry.id === "openclaw:core:sessions_spawn" ||
          (entry.id === "openclaw:core:subagents" && acceptedResult.details.action === "list"))
      ) {
        const notice = readGatewaySubagentNotice(acceptedResult.details);
        if (
          notice !== undefined ||
          (acceptedResult.details.status !== "error" &&
            acceptedResult.details.status !== "forbidden")
        ) {
          this.gatewaySubagentNotice = notice;
        }
      }
      if (
        result === acceptedResult &&
        completedCatalogReadResults.get(invocation) === acceptedResult &&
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
          if (block.type === "image" || (block.type === "text" && isReadAudioBlock(block))) {
            (images ??= []).push(block);
          }
        }
        if (images) {
          this.hasCodeModeOutput = true;
          this.valueDeliveryImages.push({ images, bindFrame: frameDelivery });
        }
      } else {
        frameDelivery?.(parentToolCallId, acceptedResult.content);
      }
      return {
        tool: compactToolSearchCatalogEntry(entry),
        result: acceptedResult,
        ...(delivery === "value" ? { input: executedInput ?? normalizedInput } : {}),
        ...(delivery === "dispatch" && pluginMeta?.sideEffecting
          ? { sideEffectPluginId: pluginMeta.pluginId }
          : {}),
      };
    } catch (error) {
      executionError = error;
      hasExecutionError = true;
      throw error;
    } finally {
      if (pendingRecording) {
        settleReadAudioMarker(pendingRecording);
      }
      let targetImplementationStarted: boolean;
      let targetImplementationStartedConfirmed: boolean;
      if (settledExecution !== undefined) {
        targetImplementationStarted = targetExecutionStarted && settledExecution.executionStarted;
        targetImplementationStartedConfirmed = targetImplementationStarted;
      } else {
        const innerTrackedStarted = consumeTrackedToolExecutionStarted(toolCallId, this.ctx.runId);
        const innerBlocked = consumePreExecutionBlockedToolCall(toolCallId, this.ctx.runId);
        const innerEffectReceipt =
          readToolEffectReceipt(acceptedResult) ??
          (hasExecutionError ? readToolEffectReceipt(executionError) : undefined);
        const innerBeforeCallFailure =
          hasExecutionError && getBeforeToolCallFailureDisposition(executionError) !== undefined;
        const innerNotPrevented =
          targetExecutionStarted &&
          !innerBlocked &&
          innerEffectReceipt?.state !== "not_started" &&
          !innerBeforeCallFailure;
        targetImplementationStarted = innerNotPrevented && (innerTrackedStarted ?? true);
        targetImplementationStartedConfirmed =
          innerNotPrevented && (innerTrackedStarted ?? defaultExecutorStarted) === true;
      }
      const targetInput =
        settledExecution?.executedArguments !== undefined
          ? settledExecution.executedArguments
          : (executedInput ?? normalizedInput);
      if (delivery === "dispatch" && targetExecutionStarted && options?.parentToolCallId) {
        recordDispatchedTargetForToolCall(
          options.parentToolCallId,
          {
            id: entry.id,
            name: entry.name,
            source: entry.source,
            coreTool,
            input: targetInput,
            executionStarted: targetImplementationStarted,
            executionStartedConfirmed: targetImplementationStartedConfirmed,
            ...(pluginMeta?.sideEffecting ? { sideEffectPluginId: pluginMeta.pluginId } : {}),
          },
          this.ctx.runId,
        );
      }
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

export function formatToolSearchControlResult<T>(
  payload: T,
  runtime: ToolSearchRuntime | undefined,
  options: {
    parentToolCallId?: string;
    terminalBatchStatus?: "waiting" | "completed" | "failed";
    modelPayload?: unknown;
    modelContent?: AgentToolResult<unknown>["content"];
  } = {},
): AgentToolResult<T> {
  const networkContent = runtime?.hasNetworkContent(options.parentToolCallId) ?? false;
  const render = (text: string) => renderToolSearchControlText(text, networkContent).text;
  const result: AgentToolResult<T> = {
    content: options.modelContent?.map((block) => {
      if (block.type !== "text") {
        return block;
      }
      const text = render(block.text);
      return text === block.text ? block : { ...block, text };
    }) ?? [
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
    attachInternalToolResultContentSource(result, "network");
  } else if (runtime?.hasRecalledMemory(options.parentToolCallId)) {
    attachInternalToolResultContentSource(result, "untrusted-memory");
  }
  const terminal =
    options.terminalBatchStatus !== "waiting" &&
    runtime?.takeTerminalTargetBatch(options.parentToolCallId) === true;
  return terminal ? copyInternalToolResultState(result, { ...result, terminate: true }) : result;
}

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

const TOOL_VALUE_LABEL_MAX_CHARS = 120;

function describeToolValue(name: string, input: unknown, value: unknown): string {
  const args = asOptionalRecord(input);
  const label = (
    readStringValue(args?.title)?.trim() || readStringValue(args?.command)?.trim()
  )?.split(/[\r\n]/u, 1)[0];
  const facts = asOptionalRecord(value);
  const meta = [
    typeof facts?.exitCode === "number" ? `exit ${facts.exitCode}` : undefined,
    typeof facts?.durationMs === "number" ? `${(facts.durationMs / 1000).toFixed(1)}s` : undefined,
  ].filter(Boolean);
  const shown =
    label && label.length > TOOL_VALUE_LABEL_MAX_CHARS
      ? `${truncateUtf16Safe(label, TOOL_VALUE_LABEL_MAX_CHARS)}…`
      : label;
  return `${name}${shown ? `: ${shown}` : ""}${meta.length > 0 ? ` (${meta.join(", ")})` : ""}`;
}

function unwrapToolResultValue(result: AgentToolResult<unknown>): unknown {
  return isRecord(result) && "details" in result ? result.details : result;
}

function projectToolResultValue(result: AgentToolResult<unknown>): unknown {
  if (!isRecord(result) || !("details" in result)) {
    return result;
  }
  const { details } = result;
  const refusal = readToolExecutionRefusal(result);
  if (refusal?.kind === "gated") {
    return { ...(isRecord(details) ? details : {}), message: refusal.reason };
  }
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
