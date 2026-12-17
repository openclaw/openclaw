import type { CliBackendConfig } from "../../plugins/cli-backend.types.js";
import type { PluginHookBeforePromptBuildResult } from "../../plugins/types.js";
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
  hookResult?: PluginHookBeforePromptBuildResult;
  untransportedBindingHash?: string;
  promptContribution?: ProviderSystemPromptContribution;
  bootstrapMode: BootstrapMode;
  bootstrapTruncationNotice?: string;
  contextFiles: EmbeddedContextFile[];
}): string | undefined {
  const hook = params.hookResult;
  // A full hook replacement masks the base profile and bootstrap notice.
  // Personal context still participates in session isolation.
  const replacement = hook?.systemPrompt?.trim();
  const blocks =
    !replacement && params.promptContribution
      ? nativeModelProfilePromptBlocks(params.promptContribution)
      : undefined;
  // Preserve existing binding bytes until the effective profile actually adds text.
  const profile = blocks?.some(Boolean) ? [blocks] : [];
  // Hash only the system fields sent to a first-only backend. Turn context
  // changes independently and must not dislodge a warm system prefix.
  const rules = hook && [
    replacement || null,
    hook.prependSystemContext?.trim() || null,
    hook.appendSystemContext?.trim() || null,
  ];
  const systemRules = rules?.some(Boolean) ? [{ rules }] : [];
  const personal = params.contextFiles.filter((file) => file.personalUser);
  const mode = replacement ? "none" : params.bootstrapMode;
  const hash = (warning: boolean) => {
    if (
      mode === "none" &&
      !warning &&
      profile.length === 0 &&
      systemRules.length === 0 &&
      personal.length === 0
    ) {
      return params.baseHash;
    }
    return hashCliSessionText(
      JSON.stringify([
        params.baseHash ?? null,
        mode,
        warning,
        ...(personal.length ? [personal] : []),
        ...profile,
        ...systemRules,
      ]),
    );
  };
  const current = hash(!replacement && params.bootstrapTruncationNotice !== undefined);
  // v2026.12.13 also bound warnings on backends without a system carrier.
  // Keep that binding only if every input except the unsent warning matches.
  const previous = params.untransportedBindingHash;
  return previous && previous !== current && previous === hash(true) ? previous : current;
}
