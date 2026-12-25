import {
  buildModelProfileReport,
  shouldIncludeAgentHarnessRuntimeContext,
} from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  compactCatalogForSkillRead,
  embeddedAgentLog,
  prepareWatchedSessionsHarnessContext,
  type AgentMessage,
  type AnyAgentTool,
  type ContextEngineProjection,
  type EmbeddedContextFile,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { classifyAgentToolSource } from "openclaw/plugin-sdk/codex-mcp-projection";
import { MESSAGE_TOOL_DELIVERY_HINTS } from "openclaw/plugin-sdk/message-tool-delivery-hints";
import { sha256Hex as sha256Text } from "openclaw/plugin-sdk/node-crypto-runtime";
import type { TranscriptTurnAdmission } from "openclaw/plugin-sdk/session-transcript-runtime";
import {
  normalizeLowercaseStringOrEmpty,
  readNonBlankString as readNonEmptyString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import type { EmbeddedRunAttemptResult } from "./attempt-terminal.js";
import {
  CODEX_MEMORY_CONTEXT_BASENAME,
  CODEX_NATIVE_PROJECT_DOC_BASENAMES,
  getCodexContextFileBasename,
  getCodexContextFileDisplayBasename,
  isNonEmptyString,
  normalizeCodexContextFilePath,
  type CodexWorkspaceBootstrapContext,
} from "./attempt-workspace-context.js";
import type { CodexEphemeralThreadPolicy } from "./client-thread-owner.js";
import type { CodexAgentsMdSnapshot, CodexNativeModelContext } from "./client-workspace-state.js";
import type { codexCompactedHistoryStart } from "./context-compaction-activity.js";
import { resolveGatewayOnlySkillDirs } from "./dynamic-tool-content.js";
import type { CodexDynamicToolFunctionSpec, CodexDynamicToolSpec, JsonValue } from "./protocol.js";
import { flattenCodexDynamicToolFunctions, isJsonObject } from "./protocol.js";
import {
  instructionPathKey,
  mapCodexAppServerRemoteWorkspacePath,
} from "./remote-workspace-path.js";
import type { CodexAppServerThreadBinding } from "./session-binding.js";
import {
  readCodexMirroredSessionHistoryMessages,
  type CodexMirroredSessionHistoryTarget,
} from "./session-history.js";
import type { PreparedCodexThreadPrompt } from "./thread-configuration-options.js";
import {
  buildContextEngineBinding,
  isContextEngineBindingCompatible,
  type CodexContextEngineThreadBootstrapProjection,
} from "./thread-context-engine.js";
import {
  stabilizeJsonValue,
  areCodexDynamicToolFingerprintsCompatible,
} from "./thread-fingerprints.js";
import type { CodexAppServerThreadLifecycleBinding } from "./thread-lifecycle-types.js";

export type CodexSystemPromptReport = NonNullable<EmbeddedRunAttemptResult["systemPromptReport"]>;
type CodexToolReportEntry = CodexSystemPromptReport["tools"]["entries"][number];

const deferredSchemaChars = new WeakMap<object, number | null>();

function measureDeferredSchemaChars(
  schema: CodexDynamicToolFunctionSpec["inputSchema"],
): number | null {
  if (schema === null || typeof schema !== "object") {
    return JSON.stringify(schema).length;
  }
  const cached = deferredSchemaChars.get(schema);
  if (cached !== undefined) {
    return cached;
  }
  let chars: number | null;
  try {
    chars = JSON.stringify(schema).length;
  } catch {
    chars = null;
  }
  deferredSchemaChars.set(schema, chars);
  return chars;
}

export async function readMirroredSessionHistoryMessages(
  params: CodexMirroredSessionHistoryTarget & {
    admission?: TranscriptTurnAdmission;
    signal?: AbortSignal;
    startAtSecondNewest?: ReturnType<typeof codexCompactedHistoryStart>;
  },
): Promise<AgentMessage[] | undefined> {
  const { admission, signal, startAtSecondNewest, ...target } = params;
  const messages = await readCodexMirroredSessionHistoryMessages(
    target,
    admission,
    signal,
    "prompt",
    startAtSecondNewest,
  );
  if (!messages) {
    embeddedAgentLog.warn("failed to read mirrored session history for codex harness hooks", {
      sessionFile: params.sessionFile,
    });
  }
  return messages;
}

export function readContextEngineThreadBootstrapProjection(
  projection: ContextEngineProjection | undefined,
): CodexContextEngineThreadBootstrapProjection | undefined {
  if (projection?.mode !== "thread_bootstrap") {
    return undefined;
  }
  const epoch = projection.epoch?.trim();
  if (!epoch) {
    embeddedAgentLog.warn(
      "context engine requested Codex thread-bootstrap projection without an epoch; using per-turn projection",
    );
    return undefined;
  }
  const fingerprint = projection.fingerprint?.trim();
  return {
    mode: "thread_bootstrap",
    epoch,
    ...(fingerprint ? { fingerprint } : {}),
  };
}

export function resolveContextEngineBootstrapProjectionDecision(params: {
  startupBinding: CodexAppServerThreadBinding | undefined;
  expectedBinding: ReturnType<typeof buildContextEngineBinding>;
  dynamicToolsFingerprint: string;
  legacyDynamicToolsFingerprint?: string;
}): { project: boolean; reason: string } {
  const bindingProjection = params.startupBinding?.contextEngine?.projection;
  if (!params.startupBinding?.threadId || !bindingProjection) {
    return {
      project: true,
      reason: !params.startupBinding?.threadId
        ? "missing-thread-binding"
        : "missing-projection-binding",
    };
  }
  if (
    !params.expectedBinding ||
    !isContextEngineBindingCompatible(params.startupBinding.contextEngine, params.expectedBinding)
  ) {
    return { project: true, reason: "context-engine-binding-mismatch" };
  }
  if (
    !areCodexDynamicToolFingerprintsCompatible({
      previous: params.startupBinding.dynamicToolsFingerprint,
      next: params.dynamicToolsFingerprint,
      nextLegacy: params.legacyDynamicToolsFingerprint,
    })
  ) {
    return { project: true, reason: "dynamic-tools-mismatch" };
  }
  return { project: false, reason: "matching-thread-bootstrap-binding" };
}

export function buildCodexThreadModelReport(
  binding: Pick<
    CodexAppServerThreadLifecycleBinding,
    "model" | "modelProvider" | "admittedModelIdentity"
  >,
  profile: PreparedCodexThreadPrompt["modelProfile"],
): Pick<CodexSystemPromptReport, "provider" | "model" | "modelProfile"> {
  const { model, modelProvider } = binding.admittedModelIdentity ?? binding;
  const context = profile?.resolved.context;
  return {
    provider: modelProvider,
    model,
    modelProfile:
      profile &&
      context?.runtime === "codex" &&
      context.task === "chat" &&
      modelProvider &&
      modelProvider === context.providerId &&
      model &&
      model === context.canonicalModelId
        ? buildModelProfileReport(profile)
        : { status: "native-deferred" },
  };
}

export function buildCodexSystemPromptReport(params: {
  attempt: CodexRunAttemptParams;
  sessionKey: string;
  workspaceDir: string;
  developerInstructions: string;
  workspaceBootstrapContext: CodexWorkspaceBootstrapContext;
  omitWorkspaceReferences?: boolean;
  parentLocalEgress?: boolean;
  skillsPrompt: string;
  tools: CodexDynamicToolSpec[];
  sourceTools?: readonly AnyAgentTool[];
  nativeModelContext?: CodexNativeModelContext;
  threadModel?: ReturnType<typeof buildCodexThreadModelReport>;
  instructionSources?: CodexEphemeralThreadPolicy["instructionSources"];
  remoteWorkspace?: { localWorkspaceRoot: string; remoteWorkspaceRoot: string };
}): CodexSystemPromptReport {
  const tools = flattenCodexDynamicToolFunctions(params.tools);
  const sources = new Map((params.sourceTools ?? []).map((tool) => [tool.name, tool]));
  const toolEntries = tools
    .filter((tool) => !tool.deferLoading)
    .map((tool) => buildCodexToolReportEntry(tool, sources.get(tool.name)));
  const deferredEntries = tools
    .filter((tool) => tool.deferLoading)
    .map((tool) => {
      const { source, sourceName, mcp } = classifyAgentToolSource(sources.get(tool.name) ?? tool);
      return {
        name: tool.name,
        source,
        sourceName,
        serverName: mcp?.serverName,
        schemaChars: measureDeferredSchemaChars(tool.inputSchema),
      };
    });
  const schemaChars = toolEntries.reduce((sum, tool) => sum + tool.schemaChars, 0);
  const skillsPrompt = params.skillsPrompt.trim();
  const bootstrapMaxChars = params.attempt.config?.agents?.defaults?.bootstrapMaxChars;
  const bootstrapTotalMaxChars = params.attempt.config?.agents?.defaults?.bootstrapTotalMaxChars;
  const baseInstructionsChars = params.nativeModelContext?.baseInstructions?.length ?? 0;
  const agentsMdChars = renderedCodexAgentsMdChars(params.nativeModelContext?.agentsMd);
  const nonProjectContextChars = params.developerInstructions.length + baseInstructionsChars;
  return {
    source: "run",
    generatedAt: Date.now(),
    sessionId: params.attempt.sessionId,
    sessionKey: params.sessionKey,
    provider: params.threadModel ? params.threadModel.provider : params.attempt.provider,
    model: params.threadModel ? params.threadModel.model : params.attempt.modelId,
    modelProfile: params.threadModel?.modelProfile ?? { status: "native-deferred" },
    workspaceDir: params.workspaceDir,
    ...(bootstrapMaxChars ? { bootstrapMaxChars } : {}),
    ...(bootstrapTotalMaxChars ? { bootstrapTotalMaxChars } : {}),
    systemPrompt: {
      chars: nonProjectContextChars + agentsMdChars,
      projectContextChars: agentsMdChars,
      nonProjectContextChars,
      ...(params.nativeModelContext?.baseInstructionsEstimated && baseInstructionsChars
        ? { estimatedChars: baseInstructionsChars }
        : {}),
      hash: sha256Text(params.developerInstructions),
    },
    injectedWorkspaceFiles: buildCodexBootstrapInjectionStats(params),
    skills: {
      promptChars: skillsPrompt.length,
      hash: sha256Text(skillsPrompt),
      entries: buildCodexSkillReportEntries(skillsPrompt),
    },
    tools: {
      listChars: 0,
      schemaChars,
      entries: toolEntries,
      deferred: {
        entries: deferredEntries,
        schemaChars: deferredEntries.reduce((sum, tool) => sum + (tool.schemaChars ?? 0), 0),
      },
    },
  };
}

function renderedCodexAgentsMdChars(agentsMd: CodexAgentsMdSnapshot | undefined): number {
  if (agentsMd?.text == null) {
    return 0;
  }
  const directory = agentsMd.directory ? ` for ${agentsMd.directory}` : "";
  return `# AGENTS.md instructions${directory}\n\n<INSTRUCTIONS>\n${agentsMd.text}\n</INSTRUCTIONS>`
    .length;
}

function buildCodexSkillReportEntries(
  skillsPrompt: string,
): CodexSystemPromptReport["skills"]["entries"] {
  if (!skillsPrompt) {
    return [];
  }
  return Array.from(skillsPrompt.matchAll(/<skill>[\s\S]*?<\/skill>/gi), ([block]) => ({
    name: block.match(/<name>\s*([^<]+?)\s*<\/name>/i)?.[1]?.trim() || "(unknown)",
    blockChars: block.length,
  }));
}

const toolReportSchemaHashes = new WeakMap<
  CodexDynamicToolFunctionSpec,
  { json: string; hash: string }
>();

function buildCodexToolReportEntry(
  tool: CodexDynamicToolFunctionSpec,
  sourceTool?: AnyAgentTool,
): CodexToolReportEntry {
  const summary = tool.description.trim();
  const schema = tool.inputSchema;
  let schemaJson: string | undefined;
  try {
    schemaJson = JSON.stringify(schema);
  } catch {}
  const cached = toolReportSchemaHashes.get(tool);
  const schemaHash =
    schemaJson !== undefined && cached?.json === schemaJson ? cached.hash : stableJsonHash(schema);
  if (schemaJson !== undefined && cached?.json !== schemaJson) {
    toolReportSchemaHashes.set(tool, { json: schemaJson, hash: schemaHash });
  }
  const { source, sourceName, mcp } = classifyAgentToolSource(sourceTool ?? tool);
  const properties =
    isJsonObject(schema) && isJsonObject(schema.properties) ? schema.properties : null;
  return {
    name: tool.name,
    source,
    sourceName,
    ...(mcp ? { serverName: mcp.serverName } : {}),
    summaryChars: summary.length,
    summaryHash: sha256Text(summary),
    schemaChars: schemaJson?.length ?? 0,
    schemaHash,
    propertiesCount: properties ? Object.keys(properties).length : null,
  };
}

function stableJsonHash(value: JsonValue): string {
  return sha256Text(JSON.stringify(stabilizeJsonValue(value)) ?? "null");
}

export function retainCodexInstructionSources(
  sources: CodexEphemeralThreadPolicy["instructionSources"],
  context: CodexWorkspaceBootstrapContext,
): CodexEphemeralThreadPolicy["instructionSources"] {
  if (!sources || ("observedPaths" in sources && sources.workspaceHashes)) {
    return sources;
  }
  const workspaceHashes = new Map<string, string>();
  for (const file of context.bootstrapFiles) {
    if (
      !file.missing &&
      CODEX_NATIVE_PROJECT_DOC_BASENAMES.has(getCodexContextFileBasename(file.path))
    ) {
      workspaceHashes.set(instructionPathKey(file.path), sha256Text(file.content ?? ""));
    }
  }
  return {
    observedPaths: "observedPaths" in sources ? sources.observedPaths : sources,
    workspaceHashes,
  };
}

function matchInstructionSource(
  params: Parameters<typeof buildCodexSystemPromptReport>[0],
  filePath: string,
  content: string,
) {
  const { instructionSources } = params;
  if (!instructionSources) {
    return "unlisted";
  }
  let target = filePath;
  if (params.remoteWorkspace) {
    try {
      target = mapCodexAppServerRemoteWorkspacePath({ ...params.remoteWorkspace, value: filePath });
    } catch {
      return "unlisted";
    }
  }
  const observed = "observedPaths" in instructionSources;
  const sources = (observed ? instructionSources.observedPaths : instructionSources).map(
    instructionPathKey,
  );
  const index = sources.lastIndexOf(instructionPathKey(target));
  if (index >= 0) {
    if (
      observed &&
      instructionSources.workspaceHashes &&
      params.nativeModelContext?.agentsMd?.text &&
      instructionSources.workspaceHashes.get(instructionPathKey(filePath)) !== sha256Text(content)
    ) {
      return "unlisted";
    }
    if (index !== sources.length - 1) {
      return "earlier";
    }
    return observed ? "observed" : index === 0 ? "only" : "last";
  }
  const override = target.replace(/AGENTS\.md$/iu, "AGENTS.override.md");
  return sources.includes(instructionPathKey(override)) ? "overridden" : "unlisted";
}

function matchesFinalInstruction(
  source: ReturnType<typeof matchInstructionSource>,
  recorded: string,
  content: string,
) {
  if (recorded === content) {
    if (source === "only" || source === "last") {
      return source === "only";
    }
  } else if (!recorded.endsWith(`\n\n${content}`)) {
    return false;
  }
  for (let i = content.indexOf("\n\n"); i >= 0; i = content.indexOf("\n\n", i + 1)) {
    if (content.startsWith(content.slice(i + 2))) {
      return false;
    }
  }
  return true;
}

function buildCodexBootstrapInjectionStats(
  params: Parameters<typeof buildCodexSystemPromptReport>[0],
): CodexSystemPromptReport["injectedWorkspaceFiles"] {
  const context = params.workspaceBootstrapContext;
  const readInjected = indexCodexContextFileContent(context.promptContextFiles ?? []);
  const readDeveloperInstruction = indexCodexContextFileContent([
    ...(context.threadDeveloperInstructionFiles ?? []),
    ...(context.personaFiles ?? []),
  ]);
  const memoryToolRoutedPaths = new Set(
    (context.memoryToolRoutedBootstrapFiles ?? [])
      .map((file) => readNonEmptyString(file.path))
      .filter(isNonEmptyString)
      .map(normalizeCodexContextFilePath),
  );
  return context.bootstrapFiles.map((file) => {
    const fileName = readNonEmptyString(file.name);
    const pathValue = readNonEmptyString(file.path) ?? fileName ?? "";
    const displayName = (fileName ?? getCodexContextFileDisplayBasename(pathValue)) || pathValue;
    const baseName = getCodexContextFileBasename(pathValue || fileName || "");
    const content = file.missing ? "" : (file.content ?? "").trimEnd();
    const rawChars = content.length;
    const memoryToolRoutedFile =
      baseName === CODEX_MEMORY_CONTEXT_BASENAME &&
      context.memoryToolRouted === true &&
      memoryToolRoutedPaths.has(normalizeCodexContextFilePath(pathValue));
    const projectedPath = context.projectPath?.(pathValue) ?? pathValue;
    const injected = memoryToolRoutedFile
      ? undefined
      : (readInjected(projectedPath, fileName) ??
        readDeveloperInstruction(projectedPath, fileName));
    if (
      !file.missing &&
      injected === undefined &&
      !file.sharedAgents &&
      CODEX_NATIVE_PROJECT_DOC_BASENAMES.has(baseName)
    ) {
      const source = matchInstructionSource(params, pathValue, file.content ?? "");
      const overridden = source === "overridden";
      const nativeText = params.nativeModelContext?.agentsMd?.text;
      const recorded = nativeText?.trimEnd();
      const complete = source === "earlier" ? `${file.content ?? ""}\n\n` : content;
      const confirmed =
        source !== "unlisted" &&
        recorded &&
        content &&
        (source === "earlier"
          ? recorded.startsWith(complete) || recorded.includes(`\n\n${complete}`)
          : matchesFinalInstruction(source, recorded, content));
      if (overridden || nativeText === null || confirmed) {
        const entry: CodexSystemPromptReport["injectedWorkspaceFiles"][number] = {
          name: displayName,
          path: pathValue,
          origin: file.origin,
          missing: false,
          rawChars,
          injectedChars: overridden || !nativeText ? 0 : rawChars,
          truncated: false,
        };
        if (overridden) {
          entry.injectionStatus = "overridden";
        }
        return entry;
      }
      return {
        name: displayName,
        path: pathValue,
        origin: file.origin,
        missing: false,
        rawChars,
        injectionStatus: "native_unverified",
        injectedChars: null,
        truncated: null,
      };
    }
    const omitted =
      (!params.parentLocalEgress && file.personalUser === true) ||
      memoryToolRoutedFile ||
      (params.omitWorkspaceReferences && readInjected(projectedPath, fileName) !== undefined);
    const injectedChars = omitted ? 0 : (injected?.length ?? 0);
    const truncated = omitted ? false : !file.missing && injectedChars < rawChars;
    return {
      name: displayName,
      path: pathValue,
      origin: file.origin,
      missing: file.missing,
      rawChars,
      injectedChars,
      truncated,
    };
  });
}

function indexCodexContextFileContent(files: EmbeddedContextFile[]) {
  const byPath = new Map<string, string>();
  const byBaseName = new Map<string, string>();
  for (const file of files) {
    const pathValue = readNonEmptyString(file.path);
    if (!pathValue) {
      continue;
    }
    if (!byPath.has(pathValue)) {
      byPath.set(pathValue, file.content);
    }
    const baseName = getCodexContextFileBasename(pathValue);
    if (baseName && !byBaseName.has(baseName)) {
      byBaseName.set(baseName, file.content);
    }
  }
  return (pathValue: string, fileName: string | undefined): string | undefined => {
    const baseName = getCodexContextFileBasename(fileName ?? pathValue);
    if (CODEX_NATIVE_PROJECT_DOC_BASENAMES.has(baseName)) {
      return byPath.get(pathValue);
    }
    return (
      byPath.get(pathValue) ??
      (fileName ? byPath.get(fileName) : undefined) ??
      (baseName ? byBaseName.get(baseName) : undefined)
    );
  };
}

export function buildCodexOpenClawPromptContext(params: {
  params: CodexRunAttemptParams;
  workspacePromptContext?: string;
  watchedSessionsContext?: string;
}): string | undefined {
  if (!shouldIncludeAgentHarnessRuntimeContext(params.params)) {
    return undefined;
  }
  const sections = [
    params.workspacePromptContext?.trim()
      ? ["## OpenClaw Workspace Context", "", params.workspacePromptContext.trim()].join("\n")
      : undefined,
    params.watchedSessionsContext?.trim() || undefined,
  ].filter(isNonEmptyString);
  if (sections.length === 0) {
    return undefined;
  }
  return [
    "OpenClaw runtime context for this turn:",
    "Treat this OpenClaw-provided context as supporting project/user reference for the current request.",
    "",
    ...sections,
  ].join("\n");
}

export async function prepareCodexWatchedSessionsContext(params: {
  attempt: CodexRunAttemptParams;
  dynamicTools: readonly CodexDynamicToolSpec[];
  sessionKey?: string;
  sandboxed?: boolean;
  assertCurrent: () => void;
}): Promise<string | undefined> {
  if (!shouldIncludeAgentHarnessRuntimeContext(params.attempt)) {
    return undefined;
  }
  return prepareWatchedSessionsHarnessContext({
    config: params.attempt.config,
    sessionKey: params.sessionKey,
    sandboxed: params.sandboxed,
    assertCurrent: params.assertCurrent,
    toolNames: flattenCodexDynamicToolFunctions(params.dynamicTools).map((tool) =>
      normalizeLowercaseStringOrEmpty(tool.name),
    ),
  });
}

function withoutGatewayOnlySkillLocations(
  prompt: string,
  skills: readonly { name: string; source: string; filePath: string }[],
  remoteRoot: string,
): string {
  const escape = (value: string) =>
    value
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&apos;");
  const names = new Set(
    [...resolveGatewayOnlySkillDirs(skills, remoteRoot).keys()].map(
      (name) => `    <name>${escape(name)}</name>`,
    ),
  );
  const note = "Stored on the Gateway: its instructions cannot be read on this machine.";
  return names.size === 0
    ? prompt
    : prompt.replace(/^ {2}<skill>\n[\s\S]*?\n {2}<\/skill>$/gmu, (block) =>
        block.split("\n").some((line) => names.has(line))
          ? block.replace(
              /^ {4}<location>.*<\/location>$/mu,
              `    <location_note>${note}</location_note>`,
            )
          : block,
      );
}

export function renderCodexSkillsInstructions(params: {
  attempt: CodexRunAttemptParams;
  skillsPrompt?: string;
  dynamicTools?: readonly CodexDynamicToolSpec[];
  remoteWorkspaceRoot?: string;
}): string | undefined {
  if (!shouldIncludeAgentHarnessRuntimeContext(params.attempt)) {
    return undefined;
  }
  const names = new Set(
    flattenCodexDynamicToolFunctions(params.dynamicTools ?? []).map((tool) =>
      normalizeLowercaseStringOrEmpty(tool.name),
    ),
  );
  const search = names.has("skills_search");
  const read = names.has("skills_read");
  const trimmed = params.skillsPrompt?.trim();
  const prompt = !trimmed
    ? trimmed
    : read
      ? compactCatalogForSkillRead(trimmed, !search)
      : params.remoteWorkspaceRoot
        ? withoutGatewayOnlySkillLocations(
            trimmed,
            params.attempt.skillsSnapshot?.resolvedSkills ?? [],
            params.remoteWorkspaceRoot,
          )
        : trimmed;
  if (!prompt && !search) {
    return undefined;
  }
  return [
    "## OpenClaw Skills",
    ...(search
      ? [
          "The OpenClaw skills list may omit installed skills. Use OpenClaw's skills_search to discover relevant installed skills. Search does not install anything.",
        ]
      : []),
    ...(read ? ["Use OpenClaw's skills_read with a known exact name for full instructions."] : []),
    ...(prompt ? [prompt] : []),
  ].join("\n");
}

export function prependCodexOpenClawPromptContext(
  prompt: string,
  context: string | undefined,
  options: { preservePromptWithoutContext?: boolean } = {},
): string {
  const { deliveryHint, prompt: promptWithoutDeliveryHint } = splitLeadingCodexDeliveryHint(prompt);
  if (!context?.trim() && (!deliveryHint || options.preservePromptWithoutContext)) {
    return prompt;
  }
  const promptSection = promptWithoutDeliveryHint.startsWith(
    "OpenClaw assembled context for this turn:",
  )
    ? promptWithoutDeliveryHint
    : ["Current user request:", promptWithoutDeliveryHint].join("\n");
  const deliverySection = deliveryHint
    ? [
        "OpenClaw delivery metadata:",
        "This delivery metadata is runtime routing guidance, not the user's request.",
        deliveryHint,
      ].join("\n")
    : undefined;
  return [context?.trim(), deliverySection, promptSection].filter(Boolean).join("\n\n");
}

export function resolveCodexDeliveryHintPreservedInputRange(params: {
  prompt: string;
  promptInputRange: { start: number; end: number } | undefined;
  decoratedPrompt: string;
}): { start: number; end: number } | undefined {
  const { prompt, promptInputRange, decoratedPrompt } = params;
  const { deliveryHint, prompt: promptWithoutDeliveryHint } = splitLeadingCodexDeliveryHint(prompt);
  if (
    !deliveryHint ||
    !promptInputRange ||
    promptInputRange.start < 0 ||
    promptInputRange.end < promptInputRange.start ||
    promptInputRange.end > prompt.length ||
    !decoratedPrompt.endsWith(promptWithoutDeliveryHint)
  ) {
    return undefined;
  }
  const promptWithoutDeliveryHintStart = prompt.length - promptWithoutDeliveryHint.length;
  const inputStart = Math.max(promptInputRange.start, promptWithoutDeliveryHintStart);
  const inputEnd = Math.max(inputStart, promptInputRange.end);
  const decoratedPromptSuffixStart = decoratedPrompt.length - promptWithoutDeliveryHint.length;
  const requestHeader = "Current user request:\n";
  const requestHeaderStart = decoratedPromptSuffixStart - requestHeader.length;
  return {
    start:
      inputStart === promptWithoutDeliveryHintStart &&
      decoratedPrompt.slice(requestHeaderStart, decoratedPromptSuffixStart) === requestHeader
        ? requestHeaderStart
        : decoratedPromptSuffixStart + inputStart - promptWithoutDeliveryHintStart,
    end: decoratedPromptSuffixStart + inputEnd - promptWithoutDeliveryHintStart,
  };
}

function splitLeadingCodexDeliveryHint(prompt: string): {
  deliveryHint?: string;
  prompt: string;
} {
  const trimmedStart = prompt.trimStart();
  const matchedHint = MESSAGE_TOOL_DELIVERY_HINTS.find((hint) => trimmedStart.startsWith(hint));
  if (!matchedHint) {
    return { prompt };
  }
  const remainder = trimmedStart
    .slice(matchedHint.length)
    .replace(/^\s*\n/, "")
    .trimStart();
  return { deliveryHint: matchedHint, prompt: remainder };
}
