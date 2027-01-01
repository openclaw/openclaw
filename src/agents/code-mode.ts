import { Buffer } from "node:buffer";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import {
  copyInternalToolResultState,
  getInternalToolResultProvenance,
} from "../../packages/agent-core/src/internal-hooks.js";
import { getAgentToolAssistantTurnId } from "../../packages/agent-core/src/tool-execution-context.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { truncateUtf8Prefix, truncateUtf8Suffix } from "../utils/utf8-truncate.js";
import {
  finalizeAgentToolAvailability,
  isAgentToolExecutionAvailable,
} from "./agent-tool-availability.js";
import type { HookContext } from "./agent-tools.before-tool-call.js";
import { CODE_MODE_NODES_TOOL_ID, isCodeModeSwarmAvailable } from "./code-mode-bridge.js";
import type { CodeModeConfig } from "./code-mode-config.types.js";
import {
  CODE_MODE_EXEC_TOOL_NAME,
  CODE_MODE_WAIT_TOOL_NAME,
  isCodeModeControlTool,
  markCodeModeControlTool,
} from "./code-mode-control-tools.js";
import {
  normalizeCodeModeTimeoutResult,
  CodeModeHeadlessAbortError,
  CodeModeHeadlessTimeoutError,
} from "./code-mode-errors.js";
import { runCodeModeExec, runWait } from "./code-mode-execution.js";
import { runCodeModeScriptHeadless } from "./code-mode-headless.js";
import { isCodeModeTruncationMarker, takeRetainedCodeModeValue } from "./code-mode-json.js";
import { describeCodeModeNamespacesForPrompt } from "./code-mode-namespaces.js";
import { markCodeModePermissionChangeResult } from "./code-mode-permission-change.js";
import { getPreparedCodeModeCatalogBindings } from "./code-mode-prepared-catalog.js";
import {
  isCodeModeEngagedForModel,
  projectCodeModeExecBudget,
  readCode,
  readRunId,
  resolveCodeModeConfig,
} from "./code-mode-runtime.js";
import { telemetry } from "./code-mode-state.js";
import { captureAgentPluginRuntimeRefresh } from "./plugin-runtime-refresh.js";
import type { AgentToolUpdateCallback } from "./runtime/index.js";
import { executionTitleSchema } from "./schema/typebox.js";
import { readPendingSubagentResults } from "./subagents/registry/subagent-pending-results.js";
import { isCoreCodingSurfaceToolName } from "./tool-catalog.js";
import { describeRequiredHumanActionTool } from "./tool-description-presets.js";
import { resolveToolResultBudget } from "./tool-result-limits.js";
import {
  applyToolCatalogCompaction,
  isDirectVisibleCatalogTool,
  toolSearchCatalogInputHint,
  toolSearchCatalogOutputHint,
} from "./tool-search-catalog.js";
import { getToolSearchCatalogDescriptors } from "./tool-search-prepared-catalog.js";
import {
  TOOL_CALL_RAW_TOOL_NAME,
  TOOL_DESCRIBE_RAW_TOOL_NAME,
  TOOL_SEARCH_RAW_TOOL_NAME,
} from "./tool-search-protocol.js";
import { formatToolSearchControlResult, type ToolSearchRuntime } from "./tool-search-runtime.js";
import type {
  ToolSearchCatalogEntry,
  ToolSearchCatalogRef,
  ToolSearchToolContext,
} from "./tool-search-types.js";
import { buildToolStartKey, toolStartData } from "./tool-start-data.js";
import {
  hasToolUsageRanking,
  selectUsageRankedToolRows,
  type ToolUsageRankingSnapshot,
} from "./tool-usage-ranking.js";
import { AUTOMATIONS_TOOL_NAME } from "./tools/automations-tool-name.js";
import type { AnyAgentTool } from "./tools/common.js";
import { getInstalledSkillCompanionCapabilities } from "./tools/installed-skill-tools.js";

export { CODE_MODE_EXEC_TOOL_NAME, CODE_MODE_WAIT_TOOL_NAME };
export {
  CodeModeHeadlessAbortError,
  CodeModeHeadlessTimeoutError,
  isCodeModeEngagedForModel,
  runCodeModeScriptHeadless,
  resolveCodeModeConfig,
};
export type { CodeModeFailureCode, CodeModeHeadlessResult } from "./code-mode-runtime.js";

type CodeModeToolContext = ToolSearchToolContext & { modelContextWindowTokens?: number };

const MAX_CODE_MODE_CATALOG_INDEX_CHARS = 8_000;

const CODE_MODE_EXEC_PARAMETERS = Type.Object({
  title: Type.Optional(executionTitleSchema({ required: true })),
  code: Type.String({
    description:
      "Required JavaScript; no TypeScript annotations, Python, shell, `require`, or `import`. Use `return value`; a trailing expression yields `null`.",
  }),
  awaitResults: Type.Optional(
    Type.Boolean({
      description:
        "Required task results: keep this call owned through event-driven tool waits, without model polling. Explicit background services stay detached. Guest budget and run/tool deadlines still apply.",
    }),
  ),
});

const CODE_MODE_WAIT_PARAMETERS = Type.Object({
  runId: Type.String({
    description:
      'Top-level runId from an exec result with status "waiting", never a nested tool sessionId.',
  }),
});

const CODE_MODE_CATALOG_INDEX_HEADING = [
  "Enabled async tool globals (descriptions are intentionally deferred):",
  "Each line is `callableName input -> output`; `-> ?` means unknown output.",
  "If an input hint leaves needed arguments unclear (`...` or `unknown`), read `await callableName.describe()` for the full description and schema before calling.",
].join("\n");

function codeModeCatalogIndexFooter(included: number, total: number): string {
  const omitted = total - included;
  return omitted > 0
    ? `${omitted} additional tools omitted from this prompt index. Use catalog.search(query); results are callable.`
    : "Call globals directly when their input contract is clear; use catalog.search(query) when lookup is ambiguous.";
}

function renderCodeModeCatalogIndex(lines: readonly string[], total: number): string {
  return [
    CODE_MODE_CATALOG_INDEX_HEADING,
    ...lines,
    "",
    codeModeCatalogIndexFooter(lines.length, total),
  ].join("\n");
}

function formatCodeModeCatalogIndex(
  bindings: ReturnType<typeof getPreparedCodeModeCatalogBindings>,
  usageRanking?: ToolUsageRankingSnapshot,
): string {
  if (bindings.length === 0) {
    return "";
  }
  const rows = bindings
    .map(({ entry, callableName }) => {
      const pinned =
        entry.id === `openclaw:core:${entry.name}` &&
        (isCoreCodingSurfaceToolName(entry.name) ||
          entry.name === AUTOMATIONS_TOOL_NAME ||
          entry.name === "progress_card");
      const output = pinned ? undefined : toolSearchCatalogOutputHint(entry);
      let line: string | undefined;
      return {
        id: entry.id,
        callableName,
        pinned,
        priority: pinned ? 0 : output ? 1 : 2,
        minLineChars: `- ${callableName}  -> ${output ?? "?"}`.length,
        get line() {
          return (line ??= `- ${callableName} ${toolSearchCatalogInputHint(entry)} -> ${(pinned ? toolSearchCatalogOutputHint(entry) : output) ?? "?"}`);
        },
      };
    })
    .toSorted((a, b) => a.priority - b.priority || a.callableName.localeCompare(b.callableName));
  const overheadChars = (included: number) =>
    CODE_MODE_CATALOG_INDEX_HEADING.length +
    2 +
    codeModeCatalogIndexFooter(included, rows.length).length;
  const full: string[] = [];
  let fullChars = overheadChars(rows.length);
  for (const row of rows) {
    if (fullChars + 1 + row.minLineChars > MAX_CODE_MODE_CATALOG_INDEX_CHARS) {
      break;
    }
    fullChars += 1 + row.line.length;
    if (fullChars > MAX_CODE_MODE_CATALOG_INDEX_CHARS) {
      break;
    }
    full.push(row.line);
  }
  if (full.length === rows.length) {
    return renderCodeModeCatalogIndex(full, rows.length);
  }
  if (hasToolUsageRanking(usageRanking)) {
    const selected = selectUsageRankedToolRows(
      rows,
      usageRanking,
      MAX_CODE_MODE_CATALOG_INDEX_CHARS,
      overheadChars,
    );
    return renderCodeModeCatalogIndex(
      selected.map((row) => row.line),
      rows.length,
    );
  }

  const included: string[] = [];
  let includedLineLength = 0;
  for (const row of rows) {
    const remaining =
      MAX_CODE_MODE_CATALOG_INDEX_CHARS -
      overheadChars(included.length + 1) -
      includedLineLength -
      1;
    if (row.minLineChars <= remaining && row.line.length <= remaining) {
      included.push(row.line);
      includedLineLength += 1 + row.line.length;
    }
  }
  return renderCodeModeCatalogIndex(included, rows.length);
}

const CODE_MODE_SHELL_ID = "openclaw:core:exec";
export function hasCallableCodeModeShell(
  catalog: readonly ToolSearchCatalogEntry[] | undefined,
): boolean {
  return Boolean(
    catalog?.some(
      (entry) => entry.id === CODE_MODE_SHELL_ID && isAgentToolExecutionAvailable(entry.tool),
    ) &&
    getPreparedCodeModeCatalogBindings(catalog).some(
      ({ entry }) => entry.id === CODE_MODE_SHELL_ID,
    ),
  );
}

export function buildCodeModeCatalogPrompt(
  ctx: CodeModeToolContext,
  catalog: readonly ToolSearchCatalogEntry[],
  usageRanking?: ToolUsageRankingSnapshot,
): string {
  const { descriptors, prompts } = getToolSearchCatalogDescriptors(catalog);
  // The catalog can outlive a turn's execution policy. Keep its bytes stable
  // and let the guest report whether the swarm declarations are present.
  const swarmEnabled = isCodeModeSwarmAvailable({ ...ctx, toolExecutionAllow: undefined }, catalog);
  // Shared descriptors omit live handles. Key the bounded prompt cache by
  // their execution state in descriptor order, including in-place changes.
  const unavailable: number[] = [];
  for (const [index, entry] of catalog.entries()) {
    if (!isAgentToolExecutionAvailable(entry.tool)) {
      unavailable.push(index);
    }
  }
  const skillsReadEntry = catalog.find(
    (entry) => entry.source === "openclaw" && entry.name === "skills_read",
  );
  const skillCompanionCaps = skillsReadEntry
    ? getInstalledSkillCompanionCapabilities(skillsReadEntry.tool)
    : undefined;
  const skillCompanionKey = skillCompanionCaps
    ? `${Number(skillCompanionCaps.supportsRelativePath)}${Number(skillCompanionCaps.hasFileReadableCompanions)}`
    : "default";
  const cacheKey = `code-mode:${swarmEnabled}:${skillCompanionKey}:${unavailable.join(",")}:${hasToolUsageRanking(usageRanking) ? JSON.stringify(usageRanking) : ""}`;
  const cached = prompts.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const blocked = new Set(unavailable.map((index) => catalog[index]!.id));
  // Resolve conflicts over the complete catalog first. Hiding a gated winner
  // must not rename another binding or expose a shadowed alias.
  const bindings = getPreparedCodeModeCatalogBindings(catalog).filter(
    ({ entry }) => !blocked.has(entry.id),
  );
  const namespacePrompt = describeCodeModeNamespacesForPrompt(descriptors, blocked);
  const hasNodes = catalog.some(
    (entry) => entry.id === CODE_MODE_NODES_TOOL_ID && !blocked.has(entry.id),
  );
  const apiGuidance =
    bindings.length > 0 || namespacePrompt || hasNodes || swarmEnabled
      ? " Read types with `API.list(prefix?)` and `API.read(path)`; read returns `{ path, description, content, bytes }`, not a string. Use `.content` for declaration text. Native tools: `tools/`. Types are documentation; write plain JavaScript."
      : "";
  const mcpGuidance = namespacePrompt
    ? " MCP tools use the `MCP` namespace or callable `catalog.search` handles."
    : "";
  const swarmGuidance = swarmEnabled
    ? ' Swarm globals are optional. If `(await API.list("agents.d.ts")).files.length`, read `agents.d.ts` for `agents.run`, `phase`, and `log`.'
    : "";
  const nodesGuidance = hasNodes
    ? "\n- nodes: paired Gateway nodes; nodes.list(), (await nodes.get(id)).invoke(command, params)\n"
    : "";
  const hasOpenClawTool = (name: string) =>
    bindings.some(({ entry }) => entry.source === "openclaw" && entry.name === name);
  const readBinding = bindings.find(
    ({ entry }) => entry.source === "openclaw" && entry.name === "read",
  );
  const supportsSkillCompanionRead = skillCompanionCaps?.supportsRelativePath ?? true;
  const companionFileHint =
    skillCompanionCaps?.hasFileReadableCompanions && readBinding
      ? `use \`${readBinding.callableName}\` with paths resolved from the skill's \`location\` directory (follow any location note for node-hosted skills).`
      : "";
  const skillCompanionGuidance = supportsSkillCompanionRead
    ? companionFileHint
      ? ` For local skill companions use \`await skills.read(name, relativePath)\`; for instruction-only skills delivered as files, ${companionFileHint}`
      : " For local skill companions use `await skills.read(name, relativePath)`; restricted placements are instruction-only."
    : companionFileHint
      ? ` For companions of skills delivered as files, ${companionFileHint}`
      : "";
  const skillsGuidance =
    (hasOpenClawTool("skills_search")
      ? " Installed skills: use `await skills.search(query, limit)` to find relevant skills. `await skills.list()` lists up to 20 entries; pass an offset for later pages."
      : "") +
    (hasOpenClawTool("skills_read")
      ? ` Use \`await skills.read(name)\` for complete installed skill instructions. A known exact name can be read directly.${skillCompanionGuidance}`
      : "");
  const catalogIndex = formatCodeModeCatalogIndex(bindings, usageRanking);
  const shellTool = bindings.find(({ entry }) => entry.id === CODE_MODE_SHELL_ID);
  const shellGuidance = shellTool
    ? ` Use the shell tool \`${shellTool.callableName}\` for commands and heavier computation. For multiline commands, join JavaScript strings with \`"\\n"\`, e.g. \`${shellTool.callableName}({command:["pwd","git diff --check"].join("\\n")})\`; never put literal newlines inside ordinary quoted strings.`
    : "";
  const editTools = bindings.filter(
    ({ entry }) => entry.id === "openclaw:core:edit" || entry.id === "openclaw:core:apply_patch",
  );
  const editGuidance = editTools.length
    ? ` Prefer ${editTools.map((entry) => `\`${entry.callableName}\``).join(" or ")} for file changes instead of shell/Python rewriting with nested escaping.`
    : "";
  const askUserTool = bindings.find(({ entry }) => entry.id === "openclaw:core:ask_user");
  const humanActionGuidance = askUserTool
    ? describeRequiredHumanActionTool(askUserTool.callableName)
    : "";
  const prompt = [
    [
      shellGuidance,
      editGuidance,
      apiGuidance,
      mcpGuidance,
      swarmGuidance,
      nodesGuidance,
      skillsGuidance,
    ]
      .join("")
      .trim(),
    namespacePrompt,
    humanActionGuidance,
    catalogIndex,
  ]
    .filter(Boolean)
    .join("\n\n");
  prompts.set(cacheKey, prompt);
  pruneMapToMaxSize(prompts, 12);
  return prompt;
}

function createCodeModeExecDescription(config: CodeModeConfig): string {
  const [timeoutMs, maxOutputBytes, inboxBytes] = projectCodeModeExecBudget(config);
  return (
    `Run JavaScript in OpenClaw. Each \`exec\` runs in a fresh JavaScript context; variables, functions and imports never carry over between cells. Use the optional \`title\` for a 3–7 word purpose. Guest work and inline tool waits share a ${timeoutMs} ms wall-clock budget per \`exec\`/\`wait\`; approvals pause it. Guest computation over this budget times out. awaitResults:true keeps needed results owned and pauses only off-VM tool waits; run/tool deadlines still apply. Other pending tools may return \`waiting\` for \`wait\`.` +
    ` Enabled tools are async global functions. Await dependent calls in order; independent calls may run with Promise.all. Declared output fields may feed later calls in the same program; avoid extra inspection calls. Emit output with \`text(value)\` or \`json(value)\`. Return the final value, otherwise \`null\`. Oversized final objects/arrays may return \`value.reference\`. \`-> ?\` means unknown output: do not feed it into guessed field-dependent logic in the same program. Return it raw or \`await results.save(value)\`; use a later \`exec\` for dependent composition. Save returns \`{id,bytes,count,shape,preview,previewTruncated}\`: emit that descriptor directly; full JSON stays stored. Load/delete with \`results.load(id)\`/\`results.delete(id)\`. Saved results references expire when the current reply ends; never reuse reference ids from earlier turns; use \`store\` for data needed later. \`await store(key, value)\`/\`await load(key)\` keep small JSON values across cells and turns in this session (survive restarts); contract: \`API.read("results.d.ts")\`. For omitted tools, use \`catalog.search(query)\`; results are callable: \`const [tool] = await catalog.search("..."); return await tool({...});\`. Use handle \`describe()\` for schemas. \`setTimeout\` and \`clearTimeout\` work. \`TextEncoder\`/\`TextDecoder\` convert local text and bytes. Console log/info/warn/error/debug emit bounded text. Nested calls enforce normal tool policy and approvals. Thrown tool errors are catchable. Returned values may instead report failure. Follow the tool's result contract, and inspect possible effects before retrying. Nested results are intact or throw resource errors. Cell reply inbox: ${inboxBytes} bytes; consume replies or paginate if full. Output/value/errors share ${maxOutputBytes} bytes across waits. Other truncation reports original JSON prefixes/omitted bytes; rerun with narrower args. Output is incremental; changed cumulative summaries replace earlier ones. Node.js modules and \`require\`/\`import\` are NOT available; use tools for external actions.` +
    " `code` is JavaScript, never a shell command; do not retry failed shell source."
  );
}

function outputValue(entry: unknown): unknown {
  return isRecord(entry) && entry.type === "text"
    ? entry.text
    : isRecord(entry) && entry.type === "json"
      ? entry.value
      : entry;
}

const RETRY_WARNING =
  "The cell called tools but returned no result. Check for effects before retrying.";

function renderCompletedText(
  result: { output?: unknown[]; value?: unknown; warnings?: string[] },
  runtime: ToolSearchRuntime | undefined,
) {
  const render = (value: unknown) => {
    if (isCodeModeTruncationMarker(value)) {
      return `${value.prefix}\n… ${value.omittedBytes} bytes cut; ${value.guidance} …\n${value.suffix}`;
    }
    const retained = takeRetainedCodeModeValue(value);
    if (retained) {
      const full = runtime?.ownToolText(retained.json) ?? retained.json;
      const budget = Buffer.byteLength(JSON.stringify(retained.marker));
      const fullBytes = Buffer.byteLength(full);
      if (fullBytes <= budget) {
        return full;
      }
      const cut = (bytes: number) =>
        `\n… ${bytes} bytes cut; full result: results.load(${JSON.stringify(retained.marker.reference.id)}) in a later exec …\n`;
      const half = Math.floor((budget - Buffer.byteLength(cut(fullBytes))) / 2);
      const head = truncateUtf8Prefix(full, half);
      const tail = truncateUtf8Suffix(full.slice(head.length), half);
      return `${head}${cut(fullBytes - Buffer.byteLength(head) - Buffer.byteLength(tail))}${tail}`;
    }
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return runtime?.ownToolText(text) ?? text;
  };
  const parts = (result.output ?? []).map((entry) => render(outputValue(entry)));
  if (result.value !== null && result.value !== undefined) {
    parts.push(render(result.value));
  }
  const warnBeforeRetry =
    runtime?.codeModeToolCallStarted &&
    !runtime.hasCodeModeOutput &&
    !parts.some((part) => part.trim());
  parts.push(...(result.warnings ?? []));
  return {
    text: parts.join("\n") || "(no output)",
    retryWarnings: warnBeforeRetry ? [...(result.warnings ?? []), RETRY_WARNING] : undefined,
  };
}

function renderFailedText(
  result: {
    code: string;
    failurePhase: string;
    bridgeDispatchStarted: boolean;
    error?: string;
    output?: unknown[];
  },
  runtime: ToolSearchRuntime | undefined,
): string {
  const header = `exec failed (${result.code}, ${result.failurePhase} phase, ${result.bridgeDispatchStarted ? "tools may have run" : "no tools ran"}): ${result.error ?? "no error message"}`;
  return result.output?.length
    ? `${header}\nOutput before the failure:\n${renderCompletedText({ output: result.output }, runtime).text}`
    : header;
}

export function createCodeModeTools(
  ctx: CodeModeToolContext & { codeModeConfig?: CodeModeConfig },
): AnyAgentTool[] {
  const runtimeRefresh = captureAgentPluginRuntimeRefresh();
  const config =
    ctx.codeModeConfig ?? resolveCodeModeConfig(ctx.runtimeConfig ?? ctx.config, ctx.agentId);
  const resultBudget = resolveToolResultBudget(ctx.modelContextWindowTokens);
  const formatResult = (
    rawResult: Awaited<ReturnType<typeof runCodeModeExec | typeof runWait>>,
    runtime: ToolSearchRuntime | undefined,
    toolCallId: string,
    signal?: AbortSignal,
  ) => {
    const result = normalizeCodeModeTimeoutResult(rawResult);
    markCodeModePermissionChangeResult(result, signal);
    if (runtime && result.status === "waiting") {
      runtime.hasCodeModeOutput ||= result.output.some((entry) => {
        const part = outputValue(entry);
        return typeof part !== "string" || part.trim().length > 0;
      });
    }
    const completed =
      result.status === "completed" ? renderCompletedText(result, runtime) : undefined;
    const modelText =
      result.status === "failed" ? renderFailedText(result, runtime) : completed?.text;
    const details = runtime ? { ...result, telemetry: telemetry(runtime) } : result;
    const controlResult = formatToolSearchControlResult(
      completed?.retryWarnings ? { ...details, warnings: completed.retryWarnings } : details,
      runtime,
      {
        terminalBatchStatus: result.status,
        ...(modelText === undefined
          ? { modelPayload: result }
          : { modelContent: [{ type: "text" as const, text: modelText }] }),
      },
    );
    if (completed?.retryWarnings) {
      controlResult.content.push({ type: "text", text: RETRY_WARNING });
    }
    const notice =
      ctx.subagentResultSource === "gateway"
        ? runtime?.gatewaySubagentNotice
        : readPendingSubagentResults({
            sessionKey: ctx.subagentResultSource?.sessionKey ?? ctx.sessionKey,
            agentId: ctx.agentId,
            config: ctx.config,
          })?.note;
    if (
      notice &&
      !controlResult.content.some((part) => part.type === "text" && part.text.includes(notice))
    ) {
      controlResult.content.push({ type: "text", text: notice });
    }
    if (result.status === "completed") {
      runtime?.clearToolText();
    }
    const images = runtime?.drainValueDeliveryImages(toolCallId);
    if (images?.length) {
      controlResult.content.push(...images);
    }
    runtime?.sourceReplyCell.attach(controlResult, result.status);
    return copyInternalToolResultState(controlResult, {
      ...controlResult,
      ...(runtimeRefresh.requestSource() === "tool"
        ? { terminate: runtimeRefresh.isPending() }
        : {}),
    });
  };
  const execTool = markCodeModeControlTool({
    name: CODE_MODE_EXEC_TOOL_NAME,
    label: "exec",
    description: createCodeModeExecDescription(config),
    parameters: CODE_MODE_EXEC_PARAMETERS,
    execute: async (
      toolCallId: string,
      args: unknown,
      signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ) => {
      runtimeRefresh.assertCurrent();
      ctx.abortSignal?.throwIfAborted();
      const input = readCode(args);
      let runtime: ToolSearchRuntime | undefined;
      const start = ctx.runId
        ? toolStartData.get(buildToolStartKey(ctx.runId, toolCallId))
        : undefined;
      let catalogCalls = 0;
      const result = await runCodeModeExec({
        onCatalogOnlyCompletion: (count) => {
          catalogCalls = count;
        },
        toolCallId,
        ctx,
        config,
        resultBudget,
        code: input.code,
        assistantTurnId: getAgentToolAssistantTurnId(),
        awaitResults: input.awaitResults,
        strayKeys: isRecord(args)
          ? Object.keys(args).filter(
              (key) =>
                key !== "command" && !Object.hasOwn(CODE_MODE_EXEC_PARAMETERS.properties, key),
            )
          : [],
        signal,
        onUpdate,
        onRuntime: (value) => {
          runtime = value;
        },
      });
      const formatted = formatResult(result, runtime, toolCallId, signal);
      if (start && catalogCalls > 0 && runtime?.completedReadCalls === catalogCalls) {
        start.codeModeReadResult = getInternalToolResultProvenance(formatted);
      }
      return formatted;
    },
  } as AnyAgentTool);
  const waitTool = markCodeModeControlTool({
    name: CODE_MODE_WAIT_TOOL_NAME,
    label: "wait",
    hideFromChannelProgress: true,
    repeatable: true,
    description:
      'Resume only when the outer exec result has status "waiting", using its top-level runId. A completed exec may return a still-running tool operation inside value; manage that operation through its enabled tool in a new exec. Never pass a nested sessionId or process ID to wait.',
    parameters: CODE_MODE_WAIT_PARAMETERS,
    execute: async (
      toolCallId: string,
      args: unknown,
      signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ) => {
      runtimeRefresh.assertActive();
      ctx.abortSignal?.throwIfAborted();
      let runtime: ToolSearchRuntime | undefined;
      const result = await runWait({
        toolCallId,
        ctx,
        runId: readRunId(args),
        signal,
        onUpdate,
        onRuntime: (value) => {
          runtime = value;
        },
      });
      return formatResult(result, runtime, toolCallId, signal);
    },
  } as AnyAgentTool);
  return [execTool, waitTool];
}

export function applyCodeModeCatalog(params: {
  tools: AnyAgentTool[];
  config?: OpenClawConfig;
  agentId?: string;
  catalogRef?: ToolSearchCatalogRef;
  toolHookContext?: HookContext;
  toolExecutionAllow?: ToolSearchToolContext["toolExecutionAllow"];
  directToolNames?: Iterable<string>;
  codeModeSkills?: CodeModeToolContext["codeModeSkills"];
}) {
  const tools = finalizeAgentToolAvailability(params.tools, {
    toolExecutionAllow: params.toolExecutionAllow,
  }).filter(
    (tool) =>
      isCodeModeControlTool(tool) ||
      (tool.name !== TOOL_SEARCH_RAW_TOOL_NAME &&
        tool.name !== TOOL_DESCRIBE_RAW_TOOL_NAME &&
        tool.name !== TOOL_CALL_RAW_TOOL_NAME),
  );
  const directToolNames = new Set(params.directToolNames);
  const compacted = applyToolCatalogCompaction({
    ...params,
    tools,
    enabled: true,
    isVisibleControlTool: isCodeModeControlTool,
    isVisibleCatalogTool: (tool) =>
      directToolNames.has(tool.name) && isDirectVisibleCatalogTool(tool, directToolNames),
    shouldCatalogTool: (tool) => !isCodeModeControlTool(tool),
  });
  return compacted;
}
