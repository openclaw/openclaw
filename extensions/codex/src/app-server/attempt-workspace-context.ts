import path from "node:path";
import {
  resolveAgentWorkspaceMemoryRouting,
  shouldIncludeAgentHarnessRuntimeContext,
} from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  buildAgentWorkspaceInstructionSnapshot,
  buildBootstrapContextForFiles,
  prepareAgentWorkspaceContext,
  embeddedAgentLog,
  type EmbeddedContextFile,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { resolveBootstrapFilesForPreparation } from "openclaw/plugin-sdk/codex-mcp-projection";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import { isMessageOnlyCodexSourceReply } from "./dynamic-tool-profile.js";
import { flattenCodexDynamicToolFunctions, type CodexDynamicToolSpec } from "./protocol.js";

export const CODEX_NATIVE_PROJECT_DOC_BASENAMES = new Set(["agents.md"]);
export const CODEX_MEMORY_CONTEXT_BASENAME = "memory.md";
const CODEX_MEMORY_TOOL_NAMES = new Set(["memory_search", "memory_get"]);
const CODEX_BOOTSTRAP_CONTEXT_ORDER = new Map<string, number>([
  ["soul.md", 10],
  ["identity.md", 20],
  ["user.md", 30],
  ["bootstrap.md", 50],
  ["memory.md", 60],
]);

type CodexBootstrapFile = Awaited<
  ReturnType<typeof prepareAgentWorkspaceContext>
>["bootstrapFiles"][number];
export type CodexWorkspaceBootstrapContext = {
  bootstrapFiles: CodexBootstrapFile[];
  contextFiles: EmbeddedContextFile[];
  projectPath?: (filePath: string) => string;
  promptContextFiles?: EmbeddedContextFile[];
  threadDeveloperInstructionFiles?: EmbeddedContextFile[];
  personaFiles?: EmbeddedContextFile[];
  memoryReferenceFiles?: EmbeddedContextFile[];
  memoryToolRoutedBootstrapFiles?: CodexBootstrapFile[];
  memoryToolNames?: string[];
  memoryToolRouted?: boolean;
  promptContext?: string;
  threadDeveloperInstructions?: string;
  sharedAgentsInstructions?: string;
  sharedPersonaInstructions?: string;
  personalPersonaInstructions?: string;
  memoryInstructions?: string;
  sessionProjectGuidance?: string;
};

export async function prepareCodexWorkspaceDeveloperInstructions(params: {
  config: CodexRunAttemptParams["config"];
  agentId: string;
  sessionKey: string;
  sessionId: string;
  workspaceDir: string;
  cwd: string;
}): Promise<string | undefined> {
  if (path.resolve(params.workspaceDir) === path.resolve(params.cwd)) {
    return undefined;
  }
  const files = await resolveBootstrapFilesForPreparation(params);
  const contextFiles = buildBootstrapContextForFiles(files, {
    config: params.config,
    agentId: params.agentId,
  });
  return buildAgentWorkspaceInstructionSnapshot(
    contextFiles.filter((file) => !file.sharedAgents),
    params.workspaceDir,
  ).instructions;
}

export async function buildCodexWorkspaceBootstrapContext(params: {
  params: CodexRunAttemptParams;
  agentWorkspaceDeveloperInstructions?: string;
  resolvedWorkspace: string;
  executionWorkspace?: string;
  effectiveWorkspace: string;
  sessionKey: string;
  sessionAgentId: string;
  tools: readonly CodexDynamicToolSpec[];
  nativeFileTools: readonly string[];
  ringZeroActive: boolean;
  sandboxed?: boolean;
}): Promise<CodexWorkspaceBootstrapContext> {
  const availableToolNames = new Set(
    flattenCodexDynamicToolFunctions(params.tools).map((tool) =>
      normalizeLowercaseStringOrEmpty(tool.name),
    ),
  );
  const executionWorkspace = params.executionWorkspace ?? params.resolvedWorkspace;
  const inheritsAgentWorkspace = executionWorkspace !== params.resolvedWorkspace;
  const injectOpenClawContext = shouldIncludeAgentHarnessRuntimeContext(params.params);
  const hostExecutionRequired =
    params.params.hostCapabilities?.preparedEnvironment?.().hostExecutionRequired === true;
  const projectDocNeedsOpenClawCarrier =
    (params.params.pluginHarnessToolPolicyRestricted === true || hostExecutionRequired) &&
    !params.params.disableTools &&
    !isMessageOnlyCodexSourceReply(params.params) &&
    params.params.bootstrapContextMode !== "lightweight";
  const includeAgentWorkspaceInstructions =
    injectOpenClawContext &&
    !params.ringZeroActive &&
    (inheritsAgentWorkspace || projectDocNeedsOpenClawCarrier);
  // Turns that leave out the workspace AGENTS.md leave out the shared one too.
  const includeSharedAgents =
    injectOpenClawContext &&
    !params.ringZeroActive &&
    (inheritsAgentWorkspace ||
      (!isMessageOnlyCodexSourceReply(params.params) &&
        !(params.params.pluginHarnessToolPolicyRestricted && params.params.disableTools)));
  try {
    const promptWorkspace = inheritsAgentWorkspace
      ? params.resolvedWorkspace
      : params.effectiveWorkspace;
    const { memoryToolNames, memoryToolRouted } = resolveAgentWorkspaceMemoryRouting({
      config: params.params.config,
      agentId: params.params.agentId ?? params.sessionAgentId,
      workspaceDir: promptWorkspace,
      toolNames: availableToolNames,
    });
    const projectPath = (filePath: string) =>
      remapCodexContextFilePath({
        filePath,
        sourceWorkspaceDir: params.resolvedWorkspace,
        targetWorkspaceDir: promptWorkspace,
      });
    const prepared = await prepareAgentWorkspaceContext({
      scope: "full",
      workspaceDir: params.resolvedWorkspace,
      config: params.params.config,
      sessionKey: params.sessionKey,
      sessionId: params.params.sessionId,
      bootstrapUserProfileId: params.params.bootstrapUserProfileId,
      chatType: params.params.chatType,
      agentId: params.params.agentId ?? params.sessionAgentId,
      warn: (message) => embeddedAgentLog.warn(message),
      contextMode: params.params.bootstrapContextMode,
      runKind: params.params.bootstrapContextRunKind,
      memoryToolRouted,
      onMemoryPreparationError: (error) =>
        embeddedAgentLog.warn("failed to prepare codex memory recall instructions", { error }),
      memoryTools: injectOpenClawContext
        ? {
            toolNames: [...availableToolNames, ...params.nativeFileTools],
            citationsMode: params.params.config?.memory?.citations,
            sandboxed: params.sandboxed,
          }
        : undefined,
      projectPath,
      contextFileOrder: CODEX_BOOTSTRAP_CONTEXT_ORDER,
      promptMemoryWorkspaceDir: params.effectiveWorkspace,
    });
    const {
      bootstrapFiles,
      contextFiles,
      promptContextFiles,
      memoryReferenceFiles,
      memoryToolRoutedBootstrapFiles,
    } = prepared;
    const instructionFiles = prepared.instructionSnapshot.files;
    const instructionSnapshot = buildAgentWorkspaceInstructionSnapshot(
      instructionFiles.filter((file) => !file.sharedAgents),
      promptWorkspace,
    );
    // Codex cannot discover the shared file, so it refreshes with the persona files.
    const sharedAgents = buildAgentWorkspaceInstructionSnapshot(
      includeSharedAgents ? instructionFiles.filter((file) => file.sharedAgents) : [],
      promptWorkspace,
    );
    const threadDeveloperInstructionFiles = [
      ...sharedAgents.files,
      ...(includeAgentWorkspaceInstructions ? instructionSnapshot.files : []),
    ];
    const personaFiles = injectOpenClawContext ? prepared.personaFiles : [];
    return {
      bootstrapFiles,
      contextFiles,
      promptContextFiles,
      projectPath,
      threadDeveloperInstructionFiles,
      personaFiles,
      memoryReferenceFiles,
      memoryToolRoutedBootstrapFiles,
      memoryToolNames,
      memoryToolRouted,
      promptContext: renderCodexWorkspaceBootstrapPromptContext(promptContextFiles),
      threadDeveloperInstructions: includeAgentWorkspaceInstructions
        ? instructionSnapshot.instructions || params.agentWorkspaceDeveloperInstructions || ""
        : undefined,
      sharedAgentsInstructions: sharedAgents.instructions || undefined,
      sessionProjectGuidance:
        injectOpenClawContext && availableToolNames.has("session_project")
          ? await params.params.prepareSessionProjectGuidance?.(
              availableToolNames.has("sessions_create"),
            )
          : undefined,
      sharedPersonaInstructions: injectOpenClawContext
        ? prepared.sharedPersonaInstructions
        : undefined,
      personalPersonaInstructions: injectOpenClawContext
        ? prepared.personalPersonaInstructions
        : undefined,
      memoryInstructions: injectOpenClawContext
        ? renderCodexWorkspaceMemoryInstructions({
            files: memoryReferenceFiles,
            toolNames: memoryToolNames,
            memoryRecallInstructions: prepared.memoryRecallInstructions,
          })
        : undefined,
    };
  } catch (error) {
    embeddedAgentLog.warn("failed to load codex workspace bootstrap instructions", { error });
    return {
      bootstrapFiles: [],
      contextFiles: [],
      threadDeveloperInstructions: includeAgentWorkspaceInstructions
        ? params.agentWorkspaceDeveloperInstructions
        : undefined,
    };
  }
}

function renderCodexWorkspaceBootstrapPromptContext(
  contextFiles: EmbeddedContextFile[],
): string | undefined {
  if (contextFiles.length === 0) {
    return undefined;
  }
  return [
    "OpenClaw loaded these user-editable workspace files for the current turn. Codex loads project-local AGENTS.md natively. When execution uses another folder, OpenClaw supplies the agent workspace AGENTS.md as thread-level developer instructions. SOUL.md, IDENTITY.md, and USER.md are prepared separately from user input and are not repeated here.",
    "",
    "# Project Context",
    "",
    "The following project context files have been loaded:",
    "",
    ...contextFiles.flatMap((file) => [`## ${file.path}`, "", file.content, ""]),
  ]
    .join("\n")
    .trim();
}

function renderCodexWorkspaceMemoryInstructions(params: {
  files: EmbeddedContextFile[];
  toolNames: readonly string[];
  memoryRecallInstructions?: string;
}): string | undefined {
  const memoryRecallInstructions = params.memoryRecallInstructions
    ? [params.memoryRecallInstructions, renderCodexMemoryToolSearchBridge(params.toolNames)]
        .filter(isNonEmptyString)
        .join("\n")
        .trim()
    : undefined;
  const sections = [memoryRecallInstructions];
  if (params.files.length > 0) {
    const toolNames = params.toolNames.length
      ? params.toolNames
      : Array.from(CODEX_MEMORY_TOOL_NAMES);
    sections.push(
      [
        "## OpenClaw Workspace Memory",
        "",
        `MEMORY.md exists in the active agent workspace as a memory file, not an instruction file. OpenClaw does not paste its contents into native Codex turns; use ${toolNames.join(" or ")} when durable memory is relevant and the tools are available.`,
        "",
        ...params.files.map((file) => `- ${file.path}`),
      ]
        .join("\n")
        .trim(),
    );
  }
  return sections.filter(isNonEmptyString).join("\n\n") || undefined;
}

function renderCodexMemoryToolSearchBridge(toolNames: readonly string[]): string | undefined {
  const memoryToolNames = toolNames
    .map(normalizeLowercaseStringOrEmpty)
    .filter((name) => CODEX_MEMORY_TOOL_NAMES.has(name))
    .toSorted();
  if (memoryToolNames.length === 0) {
    return undefined;
  }
  return `Codex may expose ${memoryToolNames.join(" and ")} as deferred tools. When the memory guidance above calls for memory recall, use an already-loaded memory tool directly. If the needed memory tool is deferred and not currently callable, use \`tool_search\` to load it, then call that memory tool.`;
}

function remapCodexContextFilePath(params: {
  filePath: string;
  sourceWorkspaceDir: string;
  targetWorkspaceDir: string;
}): string {
  const relativePath = path.relative(params.sourceWorkspaceDir, params.filePath);
  if (
    !relativePath ||
    relativePath === ".." ||
    relativePath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativePath) ||
    params.sourceWorkspaceDir === params.targetWorkspaceDir
  ) {
    return params.filePath;
  }
  const targetUsesPosixSeparators =
    params.targetWorkspaceDir.includes("/") && !params.targetWorkspaceDir.includes("\\");
  const normalizedRelativePath = targetUsesPosixSeparators
    ? relativePath.replaceAll("\\", "/")
    : relativePath.replaceAll("/", "\\");
  return targetUsesPosixSeparators
    ? path.posix.join(params.targetWorkspaceDir, normalizedRelativePath)
    : path.win32.join(params.targetWorkspaceDir, normalizedRelativePath);
}

export function normalizeCodexContextFilePath(filePath: string): string {
  return filePath.trim().replaceAll("\\", "/").toLowerCase();
}

export function getCodexContextFileDisplayBasename(filePath: string): string {
  return filePath.trim().replaceAll("\\", "/").split("/").pop()?.trim() ?? "";
}

export function getCodexContextFileBasename(filePath: string): string {
  return normalizeCodexContextFilePath(filePath).split("/").pop() ?? "";
}

export function isNonEmptyString(value: string | undefined): value is string {
  return Boolean(value);
}
