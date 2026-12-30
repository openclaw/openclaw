import { isRestartEnabled } from "../config/commands.flags.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { describeSystemAgentConfigConflict } from "../system-agent/setup-config-snapshot.js";
import { buildPromisedWorkPromptSection } from "./promised-work-prompt.js";
import { continuationChoices } from "./system-prompt-continuation.js";
import type { ProviderSystemPromptContribution } from "./system-prompt-contribution.js";
import { buildOpenClawControlSection } from "./system-prompt-control.js";
import { buildDocumentationSection } from "./system-prompt-documentation.js";
import {
  buildCareSection,
  buildExecutionBiasSection,
  buildMediaGenerationToolLines,
  buildProcessInputLine,
  buildRuntimeContextSection,
  buildToolCallStyleSection,
  COMMUNICATION_GUIDANCE,
  normalizeProviderPromptBlock,
} from "./system-prompt-policy-sections.js";
import type { PromptMode } from "./system-prompt.types.js";
import { listToolPromptGuidance } from "./tool-prompt-guidance.js";

const HARNESS_IDENTITY = "You are a personal assistant running inside OpenClaw.";

export function buildAgentHarnessBasePrompt(params: {
  config?: OpenClawConfig;
  toolNames: Iterable<string>;
  promptMode?: PromptMode;
  promptContribution?: ProviderSystemPromptContribution;
  nativeCommandGuidanceLines?: readonly string[];
}): string {
  const promptMode = params.promptMode ?? "full";
  if (promptMode === "none") {
    return HARNESS_IDENTITY;
  }
  const isMinimal = promptMode === "minimal";
  const availableTools = new Set([...params.toolNames].map((name) => name.trim().toLowerCase()));
  const overrides = params.promptContribution?.sectionOverrides;
  const toolGuidance = listToolPromptGuidance(availableTools);
  const choices = params.config?.agents?.defaults?.continuation?.enabled
    ? continuationChoices(availableTools)
    : [];
  const sections: (readonly (string | undefined | false)[])[] = [
    [HARNESS_IDENTITY, ""],
    [!isMinimal && COMMUNICATION_GUIDANCE],
    [normalizeProviderPromptBlock(overrides?.interaction_style)],
    normalizeProviderPromptBlock(overrides?.execution_bias)
      ? [normalizeProviderPromptBlock(overrides?.execution_bias)]
      : isMinimal
        ? []
        : buildExecutionBiasSection(),
    buildPromisedWorkPromptSection(),
    choices.length ? ["## Continuation & Delegation", ...choices, ""] : [],
    [normalizeProviderPromptBlock(params.promptContribution?.stablePrefix)],
    buildRuntimeContextSection(),
    [""],
    params.nativeCommandGuidanceLines ?? [],
    availableTools.has("process") ? [buildProcessInputLine()] : [],
    availableTools.has("sessions_spawn")
      ? [
          "Follow each spawn's accepted completion mode: collectors need explicit result collection, not completion events.",
          "Treat subagent outputs as reports to synthesize.",
        ]
      : [],
    buildMediaGenerationToolLines(availableTools),
    [""],
    normalizeProviderPromptBlock(overrides?.tool_call_style)
      ? [normalizeProviderPromptBlock(overrides?.tool_call_style)]
      : !isMinimal || availableTools.size > 0
        ? buildToolCallStyleSection()
        : [],
    buildCareSection({
      controlToolsAvailable: availableTools.has("openclaw") || availableTools.has("gateway"),
    }),
    buildOpenClawControlSection({
      setupIssue: params.config ? describeSystemAgentConfigConflict(params.config) : undefined,
      hasOpenClaw: availableTools.has("openclaw"),
      hasGateway: availableTools.has("gateway"),
      hasExec: availableTools.has("exec"),
      restartCommandsEnabled: params.config ? isRestartEnabled(params.config) : true,
    }),
    toolGuidance.flatMap((section) => [section, ""]),
    isMinimal ? [] : buildDocumentationSection({ availableTools, sandboxed: false }),
  ];
  return sections
    .flat()
    .filter((line): line is string => line !== undefined && line !== false)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
