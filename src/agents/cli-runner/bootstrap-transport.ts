import type { CliBackendConfig } from "../../plugins/cli-backend.types.js";
import type { BootstrapMode } from "../bootstrap-mode.js";
import { hashCliSessionText } from "../cli-session.js";
import type { EmbeddedContextFile } from "../embedded-agent-helpers/context-file.js";
import {
  nativeModelProfilePromptBlocks,
  type ProviderSystemPromptContribution,
} from "../system-prompt-contribution.js";

export function canTransportSystemPrompt(backend: CliBackendConfig): boolean {
  return (
    backend.systemPromptWhen !== "never" &&
    Boolean(
      backend.systemPromptArg?.trim() ||
      backend.systemPromptFileArg?.trim() ||
      backend.systemPromptFileConfigKey?.trim(),
    )
  );
}

export function resolveCliBootstrapPromptHash(params: {
  baseHash?: string;
  promptContribution?: ProviderSystemPromptContribution;
  bootstrapMode: BootstrapMode;
  bootstrapTruncationNotice?: string;
  contextFiles: EmbeddedContextFile[];
}): string | undefined {
  const blocks =
    params.promptContribution && nativeModelProfilePromptBlocks(params.promptContribution);
  // Preserve existing binding bytes until the effective profile actually adds text.
  const profile = blocks?.some(Boolean) ? [blocks] : [];
  const personal = params.contextFiles.filter((file) => file.personalUser);
  if (
    params.bootstrapMode === "none" &&
    params.bootstrapTruncationNotice === undefined &&
    profile.length === 0 &&
    personal.length === 0
  ) {
    return params.baseHash;
  }
  return hashCliSessionText(
    JSON.stringify([
      params.baseHash ?? null,
      params.bootstrapMode,
      params.bootstrapTruncationNotice !== undefined,
      ...(personal.length ? [personal] : []),
      ...profile,
    ]),
  );
}
