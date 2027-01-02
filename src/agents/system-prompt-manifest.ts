export type SystemPromptSectionRegion = "stable" | "dynamic" | "runtime";

export type SystemPromptSectionSpec = {
  readonly id: string;
  readonly owner: string;
  readonly region: SystemPromptSectionRegion;
  readonly includedWhen: string;
  readonly budgetBytes: number;
};

const PROVIDER_DYNAMIC_SUFFIX_BUDGET_BYTES = 8_192;

export const MODEL_PROFILE_PROMPT_BUDGET_BYTES = {
  instructions: 8_192,
  runtimeInstructions: PROVIDER_DYNAMIC_SUFFIX_BUDGET_BYTES,
  interaction_style: 4_096,
  execution_bias: 704,
} as const;

export const SYSTEM_PROMPT_SECTIONS = [
  {
    id: "identity",
    owner: "system-prompt.ts",
    region: "stable",
    includedWhen: "always",
    budgetBytes: 64,
  },
  {
    id: "communication_guidance",
    owner: "system-prompt-policy-sections.ts",
    region: "stable",
    includedWhen: "full prompt",
    budgetBytes: 160,
  },
  {
    id: "interaction_style",
    owner: "provider contribution (sectionOverrides.interaction_style)",
    region: "stable",
    includedWhen: "the provider contributes it",
    budgetBytes: MODEL_PROFILE_PROMPT_BUDGET_BYTES.interaction_style,
  },
  {
    id: "execution_bias",
    owner: "system-prompt-policy-sections.ts",
    region: "stable",
    includedWhen: "full prompt, or a provider override",
    budgetBytes: MODEL_PROFILE_PROMPT_BUDGET_BYTES.execution_bias,
  },
  {
    id: "promised_work",
    owner: "promised-work-prompt.ts",
    region: "stable",
    includedWhen: "always",
    budgetBytes: 224,
  },
  {
    id: "provider_stable_prefix",
    owner: "provider contribution (stablePrefix)",
    region: "stable",
    includedWhen: "the provider contributes it",
    budgetBytes: MODEL_PROFILE_PROMPT_BUDGET_BYTES.instructions,
  },
  {
    id: "runtime_context",
    owner: "system-prompt-policy-sections.ts",
    region: "stable",
    includedWhen: "always",
    budgetBytes: 350,
  },
  {
    id: "workspace",
    owner: "system-prompt.ts",
    region: "stable",
    includedWhen: "always; directory roles when the working directory differs",
    budgetBytes: 2_048,
  },
  {
    id: "bootstrap",
    owner: "bootstrap-prompt.ts",
    region: "stable",
    includedWhen: "bootstrap pending or truncated bootstrap files",
    budgetBytes: 2_048,
  },
  {
    id: "reasoning_format",
    owner: "system-prompt.ts",
    region: "stable",
    includedWhen: "the model needs reasoning tags",
    budgetBytes: 512,
  },
  {
    id: "project_context",
    owner: "system-prompt-context-files.ts",
    region: "stable",
    includedWhen: "workspace context files",
    budgetBytes: 160_000,
  },
  {
    id: "tooling",
    owner: "system-prompt-tool-list.ts",
    region: "dynamic",
    includedWhen: "tool guidance (tools present, or a full prompt)",
    budgetBytes: 24_576,
  },
  {
    id: "workspace_guidance",
    owner: "system-prompt.ts",
    region: "dynamic",
    includedWhen: "one working directory",
    budgetBytes: 320,
  },
  {
    id: "tool_workflow",
    owner: "system-prompt.ts, delegation-guidance.ts, system-prompt-policy-sections.ts",
    region: "dynamic",
    includedWhen:
      "exec/process, sessions, automations, screen, media tools; plugin command guidance",
    budgetBytes: 1_536,
  },
  {
    id: "tool_call_style",
    owner: "system-prompt-policy-sections.ts",
    region: "dynamic",
    includedWhen: "tool guidance, or a provider override",
    budgetBytes: 352,
  },
  {
    id: "care",
    owner: "system-prompt-policy-sections.ts",
    region: "dynamic",
    includedWhen: "always",
    budgetBytes: 928,
  },
  {
    id: "openclaw_control",
    owner: "system-prompt-control.ts",
    region: "dynamic",
    includedWhen: "openclaw or gateway tool, a setup issue, or an interactive channel",
    budgetBytes: 1_408,
  },
  {
    id: "skills",
    owner: "system-prompt-skills.ts",
    region: "dynamic",
    includedWhen: "skills and a way to read them",
    budgetBytes: 24_576,
  },
  {
    id: "tool_guidance",
    owner: "plugin tool promptGuidance (tool-prompt-guidance.ts)",
    region: "dynamic",
    includedWhen: "the plugin's tool is callable",
    budgetBytes: 8_192,
  },
  {
    id: "session_project",
    owner: "session-project-guidance.ts",
    region: "dynamic",
    includedWhen: "session_project tool",
    budgetBytes: 2_048,
  },
  {
    id: "memory",
    owner: "memory plugin prompt (plugins/memory-state.ts)",
    region: "dynamic",
    includedWhen: "selected plugin workspace guidance and full recall when enabled",
    budgetBytes: 256,
  },
  {
    id: "model_aliases",
    owner: "system-prompt.ts",
    region: "dynamic",
    includedWhen: "configured model aliases",
    budgetBytes: 4_096,
  },
  {
    id: "documentation",
    owner: "system-prompt-documentation.ts",
    region: "dynamic",
    includedWhen: "full prompt",
    budgetBytes: 1_024,
  },
  {
    id: "sandbox",
    owner: "system-prompt.ts",
    region: "dynamic",
    includedWhen: "sandboxed runtime",
    budgetBytes: 2_048,
  },
  {
    id: "project_memory",
    owner: "project-memory-bootstrap.ts",
    region: "dynamic",
    includedWhen: "repository memory facts",
    budgetBytes: 8_192,
  },
  {
    id: "delegation",
    owner: "delegation-guidance.ts, ultra-orchestration.ts",
    region: "dynamic",
    includedWhen: "sessions_spawn (ACP threads when the channel binds them)",
    budgetBytes: 4_096,
  },
  {
    id: "elevated_level",
    owner: "system-prompt.ts",
    region: "dynamic",
    includedWhen: "sandboxed runtime with elevated exec facts",
    budgetBytes: 160,
  },
  {
    id: "exec_approval",
    owner: "system-prompt-control.ts",
    region: "dynamic",
    includedWhen: "exec tool is available",
    budgetBytes: 320,
  },
  {
    id: "authorized_senders",
    owner: "system-prompt.ts",
    region: "dynamic",
    includedWhen: "full prompt with owner numbers",
    budgetBytes: 1_100,
  },
  {
    id: "ui_presentation",
    owner: "ui-presentation-prompt.ts",
    region: "dynamic",
    includedWhen: "full prompt with UI tools",
    budgetBytes: 600,
  },
  {
    id: "messaging",
    owner: "system-prompt-messaging.ts",
    region: "dynamic",
    includedWhen: "full prompt; message tool details when listed",
    budgetBytes: 1_600,
  },
  {
    id: "output_directives",
    owner: "system-prompt-messaging.ts",
    region: "dynamic",
    includedWhen: "full prompt with a visible reply path",
    budgetBytes: 512,
  },
  {
    id: "silent_replies",
    owner: "system-prompt.ts",
    region: "dynamic",
    includedWhen: "full prompt on a channel that allows silence, unless sent with the turn",
    budgetBytes: 420,
  },
  {
    id: "collapsible_details",
    owner: "system-prompt.ts",
    region: "dynamic",
    includedWhen: "full prompt on a channel with markdownDetails",
    budgetBytes: 240,
  },
  {
    id: "control_ui",
    owner: "system-prompt.ts",
    region: "dynamic",
    includedWhen: "full prompt on the webchat channel",
    budgetBytes: 1_536,
  },
  {
    id: "reactions",
    owner: "system-prompt.ts",
    region: "dynamic",
    includedWhen: "channel reaction guidance",
    budgetBytes: 240,
  },
  {
    id: "voice",
    owner: "tts preferences",
    region: "dynamic",
    includedWhen: "full prompt with a TTS hint",
    budgetBytes: 1_024,
  },
  {
    id: "conversation_context",
    owner: "callers' extraSystemPrompt (session/turn instructions)",
    region: "dynamic",
    includedWhen: "the caller supplies session instructions",
    budgetBytes: 65_536,
  },
  {
    id: "provider_dynamic_suffix",
    owner: "provider contribution (dynamicSuffix)",
    region: "dynamic",
    includedWhen: "the provider contributes it",
    budgetBytes: PROVIDER_DYNAMIC_SUFFIX_BUDGET_BYTES,
  },
  {
    id: "watched_sessions",
    owner: "watched-sessions-prompt.ts",
    region: "dynamic",
    includedWhen: "watched group sessions",
    budgetBytes: 4_096,
  },
  {
    id: "automations",
    owner: "automations-prompt.ts",
    region: "dynamic",
    includedWhen: "full prompt in a private chat whose user has active automations",
    budgetBytes: 98_304,
  },
  {
    id: "runtime",
    owner: "system-prompt.ts, system-prompt-runtime.ts",
    region: "runtime",
    includedWhen: "always",
    budgetBytes: 1_024,
  },
] as const satisfies readonly SystemPromptSectionSpec[];

export type SystemPromptSectionId = (typeof SYSTEM_PROMPT_SECTIONS)[number]["id"];

/**
 * @internal Byte ceilings for what the embedded runtime sends on each measured route. Tests fail
 * when a surface exceeds its ceiling. Route ceilings are the bytes measured on main when set, plus
 * 5%, rounded up to 256 B; growth within that margin passes. Lower a ceiling when a change shrinks
 * its surface. Tool bytes are compact JSON of the compacted tool set's
 * `{ name, description, parameters }`; deferred tools reach the model by name only.
 */
export const PROMPT_BUDGET_BYTES = {
  freshInstallSystemPrompt: 10_496,
  gatewayWebChatSystemPrompt: 13_056,
  gatewayWebChatTools: 18_944,
  configuredAgentSystemPrompt: 13_056,
  configuredAgentTools: 21_760,
} as const;
