import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import {
  createSideEffectBudgetState,
  createSideEffectBudgetStopResult,
  observeSideEffectBudget,
  observeSideEffectCompletion,
  releaseSideEffectReservation,
  reserveSideEffectBudget,
  type SideEffectVerdict,
} from "../../packages/agent-core/src/tool-repeat-guard.js";

const EMPTY_BUDGET_STATE = createSideEffectBudgetState();
import {
  attachInternalToolResultContentSource,
  copyInternalToolResultState,
  getInternalToolResultContentSource,
} from "../../packages/agent-core/src/internal-hooks.js";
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
import { setMcpCodeModeGuestResultFromAgentResult } from "./mcp-content.js";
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
import {
  createCatalogInputError,
  formatCatalogOutputError,
  formatUnknownToolIdError,
  type ToolLookupErrorOptions,
} from "./tool-search-recovery.js";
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
import { ToolInputError } from "./tools/common.js";

function findEntry(
  catalog: ToolSearchCatalogSession,
  id: string,
  options?: CatalogVisibilityOptions & ToolLookupErrorOptions,
  match: "id-or-name" | "exact-id" = "id-or-name",
): ToolSearchCatalogEntry {
  const needle = id.trim();
  const entries = match === "exact-id" ? catalog.entries : visibleCatalogEntries(catalog, options);
  const exactIdEntry = entries.find((candidate) => candidate.id === needle);
  if (exactIdEntry) {
    return exactIdEntry;
  }
  const namedEntries =
    match === "exact-id" ? [] : entries.filter((candidate) => candidate.name === needle);
  if (namedEntries.length > 1 || namedEntries[0]?.requiresExactId) {
    throw new ToolInputError(`Ambiguous tool name: ${needle}; use an exact tool id.`);
  }
  const namedEntry = namedEntries[0];
  if (!namedEntry) {
    throw new ToolInputError(
      formatUnknownToolIdError(
        needle,
        entries,
        match === "exact-id" ? { ...options, exactIdOnly: true } : options,
      ),
    );
  }
  return namedEntry;
}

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
      if (entry.source !== "openclaw" && options?.parentToolCallId) {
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
    const hits = scoreLexical(index, tokenizeQuery(query));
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
              Number(b.matchedLiteral) - Number(a.matchedLiteral) ||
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
    const entry = findEntry(catalog, id, { ...options, codeModeSkills: this.ctx.codeModeSkills });
    if (entry.source !== "openclaw" && options?.parentToolCallId) {
      this.observeNetworkContent(options.parentToolCallId);
    }
    // Looking up an on-demand tool loads it, so the model can call it by name next.
    if (entry.onDemand) {
      this.ctx.catalogRef?.loadOnDemandTool?.(entry.name);
    }
    return describeToolSearchCatalogEntry(entry);
  };

  call = async (id: string, input?: unknown, options?: ToolSearchCallOptions) =>
    await this.callEntry(id, input, options);

  callExactId = async (id: string, input?: unknown, options?: ToolSearchExactCallOptions) =>
    await this.callEntry(id, input, options, "direct", "exact-id");

  callValue = async (id: string, input?: unknown, options?: ToolSearchCallOptions) => {
    return projectToolResultValue((await this.callEntry(id, input, options, "value")).result);
  };

  callExactValue = async (id: string, input?: unknown, options?: ToolSearchExactCallOptions) => {
    return projectToolResultValue(
      (await this.callEntry(id, input, options, "value", "exact-id")).result,
    );
  };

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

  /**
   * The catalog-side stand-in for the agent loop's `AgentTool`. Plugin tools
   * opt in through manifest metadata (`sideEffectBudget`); core catalog tools
   * carry their numeric or boolean declaration directly. `sideEffecting` is
   * deliberately NOT budget enrollment: it declares durable-mutation ownership
   * (PR #120989) and must not cap legitimate repeat invocations.
   */
  /** Catalog dispatches currently executing; a second dispatch of the same
   * side-effecting target must not run concurrently with an accepted one. */
  private readonly sideEffectInFlight = new Set<string>();
  /** Executed-but-not-yet-landed side-effect dispatches per catalog instance;
   * decremented when the execution settles regardless of success/failure. */
  private readonly sideEffectPendingExecutions = new Map<string, number>();

  private readonly resolveBudgetedTool = (
    entry: ToolSearchCatalogEntry,
  ): { sideEffect: true | number } | undefined => {
    if (entry.source === "openclaw") {
      const pluginMeta = getPluginToolMeta(entry.tool as Parameters<typeof getPluginToolMeta>[0]);
      if (pluginMeta?.sideEffectBudget === true) {
        return { sideEffect: true };
      }
      if (typeof pluginMeta?.sideEffectBudget === "number" && pluginMeta.sideEffectBudget >= 1) {
        return { sideEffect: Math.floor(pluginMeta.sideEffectBudget) };
      }
    }
    if (
      isRecord(entry.tool) &&
      ((entry.tool as { sideEffect?: unknown }).sideEffect === true ||
        typeof (entry.tool as { sideEffect?: unknown }).sideEffect === "number")
    ) {
      return entry.tool as { sideEffect: true | number };
    }
    return undefined;
  };

  private readonly callEntry = (
    id: string,
    input?: unknown,
    options?: ToolSearchCallOptions,
    delivery: "dispatch" | "direct" | "value" = "dispatch",
    match: "id-or-name" | "exact-id" = "id-or-name",
  ) => {
    const entry = findEntry(
      resolveCatalog(this.ctx),
      id,
      { ...options, codeModeSkills: this.ctx.codeModeSkills },
      match,
    );
    // Bridges serialize results and cannot carry a turn handoff; the direct call can.
    if (entry.onDemand) {
      const loader = this.ctx.catalogRef?.loadOnDemandTool;
      loader?.(entry.name);
      throw new ToolInputError(
        loader
          ? `${entry.name} is now loaded as a top-level tool for this session. Call ${entry.name} directly by name with its parameters, not through dispatch_action or exec.`
          : `${entry.name} runs only as its own top-level tool call. Call ${entry.name} directly by name with its parameters, not through dispatch_action or exec.`,
      );
    }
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
    // Completed-effect budget admission for catalog dispatches. Charged to the
    // resolved target tool (never `dispatch_action`) against the state shared
    // with the agent loop, so dispatcher indirection cannot evade the budget.
    const budgetState = this.ctx.sideEffectBudgetState;
    // Resolve regardless of shared state: even without a session budget, the
    // in-process guard must refuse concurrent dispatches of side-effecting tools.
    const budgetTool = this.resolveBudgetedTool(entry);
    // An accepted dispatch of the same target may still be running when this
    // call is admitted; concurrency must consume the budget too, otherwise two
    // dispatches in one assistant message both execute (issue #204076 race).
    const inFlightForTarget = Boolean(budgetTool && this.sideEffectInFlight.has(entry.name));
    // Same-turn batch admission must count every dispatch of the target against
    // a fresh per-input budget (budget starts empty each prompt; completions
    // spend it at finalisation). Without this, two parallel dispatches pass an
    // empty-state check simultaneously. The in-flight guard additionally covers
    // dispatches admitted after the first execution started but before it lands.
    // With a shared budget map, occupancy lives there so the agent loop and
    // catalog dispatch see each other's admitted-but-unfinished calls; the
    // runtime-local map only backs headless/code-mode callers with no state.
    // When a shared map exists it is the single occupancy authority for both
    // consumers; adding the runtime-local mirror would double-count this same
    // catalog's own admitted calls. The local map only backs headless callers.
    const pendingExecutions = budgetState
      ? (budgetState.pending.get(entry.name) ?? 0)
      : (this.sideEffectPendingExecutions.get(entry.name) ?? 0);
    if (budgetTool && (budgetState || inFlightForTarget || pendingExecutions > 0)) {
      const budgetCap = typeof budgetTool.sideEffect === "number" ? budgetTool.sideEffect : 1;
      const completedNow = budgetState?.counts.get(entry.name) ?? 0;
      // Occupancy is completed + pending against the declared cap. A numeric
      // capacity above 1 must admit a concurrent second dispatch while below
      // that cap; unconditional in-flight refusal would silently downgrade
      // `sideEffect: n` to one-at-a-time (P2). In-process occupancy is only
      // trusted when no shared state exists; with a shared map, completion
      // counts plus this batch's pending reservations own the accounting.
      const occupancy = completedNow + pendingExecutions;
      let verdict: SideEffectVerdict | undefined = observeSideEffectBudget(
        budgetState ?? EMPTY_BUDGET_STATE,
        { id: toolCallId, name: entry.name } as never,
        budgetTool as never,
      );
      if (!verdict && occupancy >= budgetCap) {
        verdict = {
          kind: "stop",
          toolCallId,
          toolName: entry.name,
          completedCount: Math.max(occupancy, 1),
        };
      }
      if (verdict) {
        // Propagate the nested refusal's terminal outcome to the outer batch:
        // formatToolSearchControlResult derives termination from
        // terminalTargetBatchByParent, and without this the dispatcher tool
        // loses the terminate flag and the model can keep re-requesting the
        // refused call with altered arguments.
        if (options?.parentToolCallId) {
          this.terminalTargetBatchByParent.set(
            options.parentToolCallId,
            // Same fold rule as the accepted-result path: once any target in
            // the parent batch is non-terminal, the batch is non-terminal.
            this.terminalTargetBatchByParent.get(options.parentToolCallId) !== false,
          );
        }
        return {
          tool: compactToolSearchCatalogEntry(entry),
          result: createSideEffectBudgetStopResult(verdict),
        };
      }
    }
    if (budgetTool) {
      // Admission granted: mark the target busy immediately so a concurrently
      // admitted second dispatch sees it running even before the async schema
      // checks yield; a released slot is restored here on early exit.
      this.sideEffectInFlight.add(entry.name);
      const pending = (this.sideEffectPendingExecutions.get(entry.name) ?? 0) + 1;
      this.sideEffectPendingExecutions.set(entry.name, pending);
      // Also reserve on the shared map so the agent loop and any other consumer
      // sees this dispatch's occupancy directly (worker shared budget state
      // finding); headless callers rely on the local mirror alone.
      if (budgetState) {
        reserveSideEffectBudget(budgetState, entry.name, budgetTool as never);
      }
    }
    // The pending reservation admitted above only covers catalog execution. If
    // schema validation now rejects this dispatch, nothing will run, so release
    // the slot immediately instead of holding it until the finally clause — a
    // held slot would refuse a corrected retry that has no completed effect.
    let reservedSlot = true;
    const releaseReservedSlot = () => {
      if (!reservedSlot || !budgetTool) {
        return;
      }
      reservedSlot = false;
      const decrementPending = (map: Map<string, number>) => {
        const remaining = (map.get(entry.name) ?? 1) - 1;
        if (remaining <= 0) {
          map.delete(entry.name);
        } else {
          map.set(entry.name, remaining);
        }
      };
      decrementPending(this.sideEffectPendingExecutions);
      // Deliberately does NOT touch sideEffectInFlight: that Set models "a
      // dispatch is executing or its result is landing", which the finally
      // clause owns and clears at true end-of-call. Clearing it here — on a
      // schema/input refusal that never executed — would open an in-flight
      // window for a concurrent same-target dispatch (reservation-cleanup
      // finding). The reservation primitive frees shared pending exactly once,
      // idempotently with the settle path's conversion.
      if (budgetState) {
        releaseSideEffectReservation(budgetState, entry.name);
      }
    };
    bindJoinedCollectorInvocation(entry.tool, toolCallId);
    try {
      await assertCatalogOutputSchemaIsValid(entry);
    } catch (error) {
      releaseReservedSlot();
      throw error;
    }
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
    let preExecutionRefused = false;
    let excludeNetworkContent = false;
    // Reuse only this call's accepted snapshot; outer schema validation must still run.
    let acceptedSnapshot: AgentToolResult<unknown> | undefined;
    const acceptResultBeforeProjection = async (rawResult: AgentToolResult<unknown>) => {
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
      if (refusal) {
        preExecutionRefused = true;
      }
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
      // Native catalog calls bypass the session tool_result hook. Apply once
      // before guest serialization; MCP/client transports keep their owned projections.
      if (entry.source === "openclaw" && candidate !== acceptedSnapshot) {
        const failureKind = resolveToolResultFailureKind(candidate);
        const update = await this.applyToolResultMiddleware({
          toolCallId,
          toolName: entry.name,
          args: executedInput ?? asOptionalRecord(structuredClone(normalizedInput)) ?? {},
          cwd: readStringValue(asOptionalRecord(candidate.details)?.cwd),
          isError: failureKind !== undefined,
          result: candidate,
        });
        if (update) {
          candidate = resolveAgentHarnessToolResultPresentation({
            result: update,
            executionIsError: failureKind !== undefined,
            executionFailureKind: failureKind,
          }).result;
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
        runWithToolResultDelivery(delivery === "value" ? "value" : "direct", () =>
          executeTool(invocation),
        );
      const isNetwork = entry.tool.resultContentSource === "network";
      let state: { active: number; observed: boolean } | undefined;
      if (isNetwork) {
        state = this.networkInvocations.get(parentToolCallId) ?? { active: 0, observed: false };
        state.active++;
        this.networkInvocations.set(parentToolCallId, state);
      }
      let result: AgentToolResult<unknown>;
      try {
        result = await execute();
        if (isNetwork && state && !preExecutionRefused) {
          state.observed = true;
        }
        // Spend the shared budget only on accepted success, mirroring
        // tool-call-outcome.ts: declared failures keep legitimate retries free.
        // Execution has settled: release the pending-execution slot before the
        // completion spend so declared failures never count toward the cap.
        // Settle: convert the held shared reservation — pending released on both
        // mirrors, then one completion unit spent on success only.
        releaseReservedSlot();
        if (budgetState && budgetTool) {
          observeSideEffectCompletion(
            budgetState,
            entry.name,
            budgetTool as never,
            result,
            isToolResultError(result),
          );
        }
      } catch (error) {
        // Guest code can catch page-controlled errors and return their text.
        excludeNetworkContent ||=
          getBeforeToolCallFailureDisposition(error) !== undefined ||
          isTrustedToolExecutionPreflightError(error) ||
          (signal?.aborted && error === signal.reason) === true;
        throw error;
      } finally {
        if (budgetTool) {
          this.sideEffectInFlight.delete(entry.name);
          // An executing tool that threw must still settle its reservation:
          // releasing without a completion spend keeps the budget free for a
          // legitimate retry; never strand pending occupancy (#204076 review).
          releaseReservedSlot();
        }
        if (state) {
          state.observed ||= !excludeNetworkContent;
          if (--state.active === 0 && !state.observed) {
            this.networkInvocations.delete(parentToolCallId);
          }
        }
      }
      return result;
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
      return {
        tool: compactToolSearchCatalogEntry(entry),
        result: acceptedResult,
        ...(delivery === "dispatch" && pluginMeta?.sideEffecting
          ? { sideEffectPluginId: pluginMeta.pluginId }
          : {}),
      };
    } finally {
      if (budgetTool) {
        // Release the in-flight mark and roll back the provisional admission if
        // execution never started (input/schema validation rejected the call).
        this.sideEffectInFlight.delete(entry.name);
        if (executedInput === undefined) {
          // Execution never started (validation rejected the call): release the
          // provisional pending-execution slot claimed at admission. Idempotent
          // via reservedSlot so a validation error path cannot double-release.
          releaseReservedSlot();
        }
      }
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
