import { expectDefined } from "@openclaw/normalization-core";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import {
  isDefaultAgentRuntimeId,
  normalizeOptionalAgentRuntimeId,
} from "../agents/agent-runtime-id.js";
import { isCliProvider, type CliProviderClassifier } from "../agents/model-selection.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveSessionPinnedHarnessId } from "../sessions/agent-harness-session-key.js";

const AGENT_RUNTIME_LABELS: Readonly<Record<string, string>> = {
  openclaw: "OpenClaw Default",
  codex: "OpenAI Codex",
  "codex-cli": "OpenAI Codex",
  "claude-cli": "Claude CLI",
  "google-gemini-cli": "Gemini CLI",
};

function configuredAgentRuntimeLabel(id: string): string | undefined {
  return Object.hasOwn(AGENT_RUNTIME_LABELS, id) ? AGENT_RUNTIME_LABELS[id] : undefined;
}

export function formatAgentRuntimeName(runtime: string, pluginLabel?: string): string {
  const id = runtime.trim().toLowerCase();
  const label = normalizeOptionalString(pluginLabel);
  return configuredAgentRuntimeLabel(id) ?? sanitizeTerminalText(label ?? runtime.trim());
}

export function resolveAgentRuntimeLabel(args: {
  config?: OpenClawConfig;
  sessionEntry?: Pick<
    SessionEntry,
    | "acp"
    | "agentRuntimeOverride"
    | "agentHarnessId"
    | "modelProvider"
    | "modelSelectionLocked"
    | "pluginOwnerId"
    | "providerOverride"
  >;
  resolvedHarness?: string;
  fallbackProvider?: string;
  classifyCliProvider?: CliProviderClassifier;
}): string {
  const acpAgentRaw = normalizeOptionalString(args.sessionEntry?.acp?.agent);
  const acpAgent = acpAgentRaw ? sanitizeTerminalText(acpAgentRaw) : undefined;
  if (acpAgent) {
    const backendRaw = normalizeOptionalString(args.sessionEntry?.acp?.backend);
    const backend = backendRaw ? sanitizeTerminalText(backendRaw) : undefined;
    return backend ? `${acpAgent} (acp/${backend})` : `${acpAgent} (acp)`;
  }

  const runtimeRaw = normalizeOptionalString(args.resolvedHarness);
  const runtime = normalizeOptionalLowercaseString(runtimeRaw);
  let label: string;
  if (runtime && runtime !== "auto" && runtime !== "default") {
    label = formatAgentRuntimeName(runtimeRaw ?? runtime);
  } else {
    const providerRaw =
      normalizeOptionalString(args.sessionEntry?.modelProvider) ??
      normalizeOptionalString(args.sessionEntry?.providerOverride) ??
      normalizeOptionalString(args.fallbackProvider);
    const provider = providerRaw ? sanitizeTerminalText(providerRaw) : undefined;
    const providerRuntime = normalizeOptionalLowercaseString(providerRaw);
    if (
      provider &&
      (args.classifyCliProvider?.(provider) ?? isCliProvider(provider, args.config))
    ) {
      label = configuredAgentRuntimeLabel(providerRuntime ?? "") ?? `${provider} (cli)`;
    } else {
      label = expectDefined(AGENT_RUNTIME_LABELS.openclaw, "OpenClaw runtime label");
    }
  }

  const recordedRuntime = normalizeOptionalAgentRuntimeId(args.sessionEntry?.agentHarnessId);
  const recordedLabel = recordedRuntime ? formatAgentRuntimeName(recordedRuntime) : undefined;
  if (!recordedRuntime || isDefaultAgentRuntimeId(recordedRuntime) || recordedLabel === label) {
    return label;
  }
  const relationship = resolveSessionPinnedHarnessId(args.sessionEntry)
    ? "session pin"
    : "previous runtime";
  return `${label} (${relationship}: ${recordedLabel})`;
}
