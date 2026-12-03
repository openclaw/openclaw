import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { resolveBootstrapContextForRun } from "../../agents/bootstrap-files.js";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import { prepareMemoryPromptSection } from "../../plugins/memory-state.js";

/** Parameters for preparing an ACP turn's persona, memory digest, and prompt hooks. */
export type PrepareAcpTurnPromptContextParams = {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  sessionId?: string;
  promptText: string;
  meta?: SessionAcpMeta;
  workspaceDir?: string;
  availableTools?: ReadonlySet<string>;
  channelId?: string;
  accountId?: string;
  senderId?: string;
};

/** Result of preparing an ACP turn's prompt context without polluting the persisted user transcript. */
export type PreparedAcpTurnPromptContext = {
  /** Final prompt text sent to the ACP runtime (includes persona/memory digest on change + hook text). */
  promptText: string;
  /** Clean user prompt text for transcript persistence (never includes injected persona/system blocks). */
  transcriptPromptText: string;
  /** Deterministic SHA-256 fingerprint over agentSessionId, contextFiles, and memoryLines. */
  bootstrapFingerprint: string;
  /** True when the workspace persona + memory digest block was injected on this turn. */
  injectedBootstrap: boolean;
  /** Resolved workspace directory for the owning agent. */
  workspaceDir: string;
};

type BootstrapContextFile = Awaited<ReturnType<typeof resolveBootstrapContextForRun>>["contextFiles"][number];

function computeBootstrapFingerprint(params: {
  agentSessionId?: string;
  contextFiles: readonly BootstrapContextFile[];
  memoryLines: readonly string[];
}): string {
  const parts = [
    params.agentSessionId ?? "",
    ...params.contextFiles.map((file) => `${file.path}:${file.content}`),
    ...params.memoryLines,
  ];
  return sha256Hex(parts.join("\n\0"));
}

function formatPersonaAndMemoryBlock(params: {
  contextFiles: readonly BootstrapContextFile[];
  memoryLines: readonly string[];
}): string | undefined {
  const sections: string[] = [];
  const presentFiles = params.contextFiles.filter(
    (file) => file.content.trim().length > 0 && !file.content.startsWith("[MISSING]"),
  );
  if (presentFiles.length > 0) {
    const fileBlocks = presentFiles
      .map((file) => `### ${file.path}\n${file.content.trim()}`)
      .join("\n\n");
    sections.push(`## Workspace & Agent Persona\n${fileBlocks}`);
  }
  const nonEmptyMemory = params.memoryLines.filter((line) => line.trim().length > 0);
  if (nonEmptyMemory.length > 0) {
    sections.push(nonEmptyMemory.join("\n"));
  }
  if (sections.length === 0) {
    return undefined;
  }
  return `<openclaw-agent-persona>\n${sections.join("\n\n")}\n</openclaw-agent-persona>`;
}

function joinSegments(segments: Array<string | undefined>): string {
  return segments
    .map((segment) => segment?.trim())
    .filter((segment): segment is string => Boolean(segment))
    .join("\n\n");
}

/**
 * Resolves workspace persona files (`AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`,
 * `BOOTSTRAP.md`, `MEMORY.md`), memory/wiki prompt supplements, and `before_prompt_build` hooks
 * for an ACP turn. Static persona/memory bodies are injected only when `bootstrapFingerprint`
 * changes (turn 1, reset, session change, or workspace edit).
 */
export async function prepareAcpTurnPromptContext(
  params: PrepareAcpTurnPromptContextParams,
): Promise<PreparedAcpTurnPromptContext> {
  const workspaceDir = params.workspaceDir ?? resolveAgentWorkspaceDir(params.cfg, params.agentId);
  const availableTools = new Set(params.availableTools ?? []);

  const [{ contextFiles }, preparedMemory] = await Promise.all([
    resolveBootstrapContextForRun({
      workspaceDir,
      config: params.cfg,
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
      agentId: params.agentId,
    }),
    prepareMemoryPromptSection({
      agentId: params.agentId,
      agentSessionKey: params.sessionKey,
      availableTools,
    }),
  ]);

  const bootstrapFingerprint = computeBootstrapFingerprint({
    agentSessionId: params.meta?.identity?.agentSessionId,
    contextFiles,
    memoryLines: preparedMemory.lines,
  });

  const injectedBootstrap = bootstrapFingerprint !== params.meta?.bootstrapFingerprint;
  const personaBlock = injectedBootstrap
    ? formatPersonaAndMemoryBlock({ contextFiles, memoryLines: preparedMemory.lines })
    : undefined;

  const hookRunner = getGlobalHookRunner();
  const hookResult = hookRunner?.hasHooks("before_prompt_build")
    ? await hookRunner.runBeforePromptBuild(
        {
          prompt: params.promptText,
          currentUserMessage: params.promptText,
          messages: [],
        },
        {
          agentId: params.agentId,
          sessionKey: params.sessionKey,
          sessionId: params.sessionId,
          workspaceDir,
          ...(params.channelId ? { channelId: params.channelId } : {}),
        },
      )
    : undefined;

  if (hookResult?.toolsAllow !== undefined) {
    throw new Error("ACP cannot enforce this prompt-hook tool restriction");
  }

  const promptText = joinSegments([
    hookResult?.prependSystemContext,
    personaBlock,
    hookResult?.appendSystemContext,
    hookResult?.prependContext,
    params.promptText,
    hookResult?.appendContext,
  ]);

  return {
    promptText,
    transcriptPromptText: params.promptText,
    bootstrapFingerprint,
    injectedBootstrap,
    workspaceDir,
  };
}
