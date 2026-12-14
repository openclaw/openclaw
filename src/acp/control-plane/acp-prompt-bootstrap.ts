import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { resolveBootstrapContextForRun } from "../../agents/bootstrap-files.js";
import type { ChatType } from "../../channels/chat-type.js";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { resolveGlobalMap } from "../../shared/global-singleton.js";

const MAX_ACP_PROMPT_BOOTSTRAP_FINGERPRINTS = 2048;
const acpPromptBootstrapFingerprints = resolveGlobalMap<string, string>(
  Symbol.for("openclaw.acpPromptBootstrapFingerprints"),
  "close-and-restart",
);

export type AcpPromptBootstrapIdentity = {
  agentId: string;
  sessionKey: string;
  sessionId?: string;
  lifecycleRevision?: string;
  runtimeSessionName?: string;
  agentSessionId?: string;
};

function resolveAcpPromptBootstrapKey(identity: AcpPromptBootstrapIdentity): string {
  return JSON.stringify([
    identity.agentId,
    identity.sessionKey,
    identity.sessionId ?? "",
    identity.lifecycleRevision ?? "",
    identity.runtimeSessionName ?? "",
    identity.agentSessionId ?? "",
  ]);
}

export function readAcpPromptBootstrapFingerprint(
  identity: AcpPromptBootstrapIdentity,
): string | undefined {
  return acpPromptBootstrapFingerprints.get(resolveAcpPromptBootstrapKey(identity));
}

export function recordAcpPromptBootstrapFingerprint(
  identity: AcpPromptBootstrapIdentity,
  fingerprint: string,
): void {
  const key = resolveAcpPromptBootstrapKey(identity);
  if (acpPromptBootstrapFingerprints.has(key)) {
    acpPromptBootstrapFingerprints.delete(key);
  } else if (acpPromptBootstrapFingerprints.size >= MAX_ACP_PROMPT_BOOTSTRAP_FINGERPRINTS) {
    const oldestKey = acpPromptBootstrapFingerprints.keys().next().value;
    if (oldestKey !== undefined) {
      acpPromptBootstrapFingerprints.delete(oldestKey);
    }
  }
  acpPromptBootstrapFingerprints.set(key, fingerprint);
}

export type PrepareAcpTurnPromptContextParams = {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  sessionId?: string;
  chatType?: ChatType;
  promptText: string;
  meta?: SessionAcpMeta;
  workspaceDir?: string;
  previousBootstrapFingerprint?: string;
};

export type PreparedAcpTurnPromptContext = {
  promptText: string;
  transcriptPromptText: string;
  bootstrapFingerprint: string;
  injectedBootstrap: boolean;
  workspaceDir: string;
};

type BootstrapContextFile = Awaited<
  ReturnType<typeof resolveBootstrapContextForRun>
>["contextFiles"][number];

function computeBootstrapFingerprint(params: {
  agentSessionId?: string;
  runtimeSessionName?: string;
  workspaceDir: string;
  chatType?: ChatType;
  contextFiles: readonly BootstrapContextFile[];
}): string {
  const parts = [
    params.agentSessionId ?? "",
    params.runtimeSessionName ?? "",
    params.workspaceDir,
    params.chatType ?? "",
    ...params.contextFiles.map((file) => `${file.path}:${file.content}`),
  ];
  return sha256Hex(parts.join("\n\0"));
}

function formatWorkspaceInstructionsBlock(
  contextFiles: readonly BootstrapContextFile[],
): string | undefined {
  const presentFiles = contextFiles.filter(
    (file) => file.content.trim().length > 0 && !file.content.startsWith("[MISSING]"),
  );
  if (presentFiles.length === 0) {
    return undefined;
  }
  const fileBlocks = presentFiles
    .map((file) => `### ${file.path}\n${file.content.trim()}`)
    .join("\n\n");
  return `<openclaw-agent-persona>\n## Workspace & Agent Persona\n${fileBlocks}\n</openclaw-agent-persona>`;
}

export async function prepareAcpTurnPromptContext(
  params: PrepareAcpTurnPromptContextParams,
): Promise<PreparedAcpTurnPromptContext> {
  const workspaceDir =
    normalizeOptionalString(params.workspaceDir) ??
    normalizeOptionalString(params.meta?.runtimeOptions?.cwd) ??
    normalizeOptionalString(params.meta?.cwd) ??
    resolveAgentWorkspaceDir(params.cfg, params.agentId);

  const { contextFiles } = await resolveBootstrapContextForRun({
    workspaceDir,
    config: params.cfg,
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    chatType: params.chatType,
    agentId: params.agentId,
  });

  const bootstrapFingerprint = computeBootstrapFingerprint({
    agentSessionId: params.meta?.identity?.agentSessionId,
    runtimeSessionName: params.meta?.runtimeSessionName,
    workspaceDir,
    chatType: params.chatType,
    contextFiles,
  });

  const injectedBootstrap = bootstrapFingerprint !== params.previousBootstrapFingerprint;
  const personaBlock = injectedBootstrap
    ? formatWorkspaceInstructionsBlock(contextFiles)
    : undefined;
  const promptText = personaBlock ? `${personaBlock}\n\n${params.promptText}` : params.promptText;

  return {
    promptText,
    transcriptPromptText: params.promptText,
    bootstrapFingerprint,
    injectedBootstrap,
    workspaceDir,
  };
}
