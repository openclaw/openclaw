import type { ChannelConfigUiHint } from "../channels/plugins/types.config.js";

type HintMap = Record<string, ChannelConfigUiHint>;

function createChannelDmPolicyUiHints(params: {
  channelLabel: string;
  channelKey: string;
  includeLegacyNestedPolicy?: boolean;
  legacyNestedPolicyOrder?: "before" | "after";
}): HintMap {
  const hint = {
    label: `${params.channelLabel} DM Policy`,
    help: `Direct message access control ("pairing" recommended). "open" requires channels.${params.channelKey}.allowFrom=["*"].`,
  };
  const legacyHint = {
    "dm.policy": {
      label: hint.label,
      help: `${hint.help.slice(0, -1)} (legacy: channels.${params.channelKey}.dm.allowFrom).`,
    },
  };
  if (!params.includeLegacyNestedPolicy) {
    return { dmPolicy: hint };
  }
  return params.legacyNestedPolicyOrder === "after"
    ? { dmPolicy: hint, ...legacyHint }
    : { ...legacyHint, dmPolicy: hint };
}

function createChannelConfigWritesUiHint(channelLabel: string): HintMap {
  return {
    configWrites: {
      label: `${channelLabel} Config Writes`,
      help: `Allow ${channelLabel} to write config in response to channel events/commands (default: true).`,
    },
  };
}

function createChannelMentionPatternUiHints(params: {
  channelLabel: string;
  targetDescription: string;
  policyTargetDescription?: string;
  policyNote?: string;
  denyNote?: string;
}): HintMap {
  const policySuffix = params.policyNote ? ` ${params.policyNote}` : "";
  const denySuffix = params.denyNote ? ` ${params.denyNote}` : "";
  return {
    mentionPatterns: {
      label: `${params.channelLabel} Mention Pattern Policy`,
      help: `Scopes configured groupChat mentionPatterns to selected ${params.policyTargetDescription ?? params.targetDescription}.${policySuffix}`,
    },
    "mentionPatterns.mode": {
      label: `${params.channelLabel} Mention Pattern Mode`,
      help: '"allow" enables configured regex mention patterns unless denyIn matches; "deny" disables them unless allowIn matches.',
    },
    "mentionPatterns.allowIn": {
      label: `${params.channelLabel} Mention Pattern Allowlist`,
      help: `${params.targetDescription} where configured regex mention patterns are enabled when mode is deny.`,
    },
    "mentionPatterns.denyIn": {
      label: `${params.channelLabel} Mention Pattern Denylist`,
      help: `${params.targetDescription} where configured regex mention patterns are disabled.${denySuffix}`,
    },
  };
}

function createChannelNativeCommandUiHints(channelLabel: string): HintMap {
  return {
    "commands.native": {
      label: `${channelLabel} Native Commands`,
      help: `Override native commands for ${channelLabel} (bool or "auto").`,
    },
    "commands.nativeSkills": {
      label: `${channelLabel} Native Skill Commands`,
      help: `Override native skill commands for ${channelLabel} (bool or "auto").`,
    },
  };
}

function createChannelImplicitMentionsUiHints(channelLabel: string): HintMap {
  return {
    implicitMentions: {
      label: `${channelLabel} Implicit Mentions`,
      help: `Control which ${channelLabel} reply, quote, and thread-participation signals count as mentions. Unset flags preserve the channel defaults.`,
    },
    "implicitMentions.replyToBot": {
      label: `${channelLabel} Replies to Bot`,
      help: "Treat replies to the bot's own messages as implicit mentions when the channel reports that signal.",
    },
    "implicitMentions.quotedBot": {
      label: `${channelLabel} Quoted Bot Messages`,
      help: "Treat messages quoting the bot as implicit mentions when the channel reports that signal.",
    },
    "implicitMentions.threadParticipation": {
      label: `${channelLabel} Thread Participation`,
      help: "Treat follow-ups in threads where the bot participated as implicit mentions when the channel reports that signal.",
    },
  };
}

function createChannelProgressUiHints(params: {
  channelLabel: string;
  includeCommentary?: boolean;
  commentaryOrder?: "before-command" | "after-command";
  labels?: "openclaw";
  titleWording?: boolean;
}): HintMap {
  const channelLabel = params.channelLabel;
  const commentaryHint = {
    "streaming.progress.commentary": {
      label: `${channelLabel} Progress Commentary`,
      help: "Show assistant commentary/preamble text in the temporary progress draft. Final answer delivery is unchanged.",
    },
  };
  return {
    "streaming.progress.label": {
      label: `${channelLabel} Progress Label`,
      help: `Initial progress ${params.titleWording ? "title" : "draft title"}. Use "auto" for built-in single-word labels, a custom string, or false to hide the title.`,
    },
    "streaming.progress.labels": {
      label: `${channelLabel} Progress Label Pool`,
      help:
        params.labels === "openclaw"
          ? 'Candidate labels for streaming.progress.label="auto". Leave unset to use OpenClaw built-in progress labels.'
          : 'Candidate labels for streaming.progress.label="auto". Leave unset to use the built-in "Working" label.',
    },
    "streaming.progress.maxLines": {
      label: `${channelLabel} Progress Max Lines`,
      help: `Maximum number of compact progress lines to keep below the ${params.titleWording ? "progress title" : "draft label"} (default: 8).`,
    },
    "streaming.progress.maxLineChars": {
      label: `${channelLabel} Progress Max Line Chars`,
      help: "Maximum characters per compact progress line before truncation (default: 120). Prose cuts at word boundaries; commands and paths keep useful suffixes.",
    },
    "streaming.progress.toolProgress": {
      label: `${channelLabel} Progress Tool Lines`,
      help: "Show individual tool activity, including intermediate failures, in progress drafts (default: false). Quiet drafts retain plans, approval requests, and authored progress text. Terminal task errors remain visible.",
    },
    ...(params.includeCommentary && params.commentaryOrder !== "after-command"
      ? commentaryHint
      : {}),
    "streaming.progress.commandText": {
      label: `${channelLabel} Progress Command Text`,
      help: `Command/exec detail in progress${params.titleWording ? "" : " draft"} lines: "status" is the safe default; "raw" opts into command text.`,
    },
    ...(params.includeCommentary && params.commentaryOrder === "after-command"
      ? commentaryHint
      : {}),
  };
}

const STREAMING_HINT_LABELS = {
  "": "Streaming Mode",
  mode: "Streaming Mode",
  chunkMode: "Chunk Mode",
  "block.enabled": "Block Streaming Enabled",
  "block.coalesce": "Block Streaming Coalesce",
  nativeTransport: "Native Streaming",
  "preview.chunk.minChars": "Draft Chunk Min Chars",
  "preview.chunk.maxChars": "Draft Chunk Max Chars",
  "preview.chunk.breakPreference": "Draft Chunk Break Preference",
  "preview.toolProgress": "Draft Tool Progress",
  "preview.commandText": "Draft Command Text",
  "progress.style": "Progress Style",
  "progress.nativeTaskCards": "Native Progress Task Cards",
} as const;

type StreamingHintKey = keyof typeof STREAMING_HINT_LABELS;
type StreamingHintValue = string | { label: string; help: string };

function createChannelStreamingUiHints(
  channelLabel: string,
  entries: Partial<Record<StreamingHintKey, StreamingHintValue>>,
): HintMap {
  return Object.fromEntries(
    Object.entries(entries).map(([key, value]) => [
      key ? `streaming.${key}` : "streaming",
      typeof value === "string"
        ? {
            label: `${channelLabel} ${STREAMING_HINT_LABELS[key as StreamingHintKey]}`,
            help: value,
          }
        : value,
    ]),
  );
}

function createChannelRetryUiHints(channelLabel: string): HintMap {
  return {
    "retry.attempts": {
      label: `${channelLabel} Retry Attempts`,
      help: `Max retry attempts for outbound ${channelLabel} API calls (default: 3).`,
    },
    "retry.minDelayMs": {
      label: `${channelLabel} Retry Min Delay (ms)`,
      help: `Minimum retry delay in ms for ${channelLabel} outbound calls.`,
    },
    "retry.maxDelayMs": {
      label: `${channelLabel} Retry Max Delay (ms)`,
      help: `Maximum retry delay cap in ms for ${channelLabel} outbound calls.`,
    },
    "retry.jitter": {
      label: `${channelLabel} Retry Jitter`,
      help: `Jitter factor (0-1) applied to ${channelLabel} retry delays.`,
    },
  };
}

type ChannelBotLoopProtectionUiHintsOptions = {
  itemNoun?: string;
  botDescriptor?: string;
  dispatchBotDescriptor?: string;
  loopDescriptor?: string;
  enabledHelp?: string;
};

function createChannelBotLoopProtectionUiHints(
  params: { channelLabel: string } & ChannelBotLoopProtectionUiHintsOptions,
): HintMap {
  const itemNoun = params.itemNoun ?? "messages";
  const botDescriptor = params.botDescriptor ?? "bot";
  const dispatchBotDescriptor = params.dispatchBotDescriptor ?? botDescriptor;
  const loopDescriptor = params.loopDescriptor ?? `${params.channelLabel} bot-to-bot loops`;
  return {
    botLoopProtection: {
      label: `${params.channelLabel} Bot Loop Protection`,
      help: `Sliding-window guard for ${loopDescriptor}. Default is enabled whenever allowBots lets ${dispatchBotDescriptor} ${itemNoun} reach dispatch.`,
    },
    "botLoopProtection.enabled": {
      label: `${params.channelLabel} Bot Loop Protection Enabled`,
      help:
        params.enabledHelp ??
        `Enable the bot-pair loop guard. Defaults to true when allowBots is true or "mentions", and false when ${botDescriptor} ${itemNoun} are ignored.`,
    },
    "botLoopProtection.maxEventsPerWindow": {
      label: `${params.channelLabel} Bot Loop Events per Window`,
      help: `Maximum accepted bot-pair ${itemNoun} within the sliding window before suppression starts. Default: 20.`,
    },
    "botLoopProtection.windowSeconds": {
      label: `${params.channelLabel} Bot Loop Window Seconds`,
      help: `Sliding window length for counting bot-pair ${itemNoun}. Default: 60.`,
    },
    "botLoopProtection.cooldownSeconds": {
      label: `${params.channelLabel} Bot Loop Cooldown Seconds`,
      help: "How long to suppress the bot pair after it exceeds the budget. Default: 60.",
    },
  };
}

const OBSERVED_HISTORY_TAIL =
  "Chat history trimming separately counts user turns, where 0 means no trimming. The observed-message cap does not rewrite saved values.";

export function createChannelObservedHistoryUiHints(params: { dmDefault: number }) {
  const groupHint = {
    help: `Automatic observed-message context uses a default of 50 and a maximum of 200 messages; 0 disables automatic injection. The JSON integer maximum selects the 50-message default. ${OBSERVED_HISTORY_TAIL}`,
  };
  const dmHint = {
    help: `Automatic observed-DM context uses a default of ${params.dmDefault} and a maximum of 200 messages; 0 disables that extra context. The JSON integer maximum selects the ${params.dmDefault}-message default. ${OBSERVED_HISTORY_TAIL}`,
  };
  return {
    historyLimit: groupHint,
    "accounts.*.historyLimit": groupHint,
    dmHistoryLimit: dmHint,
    "accounts.*.dmHistoryLimit": dmHint,
    "dms.*.historyLimit": dmHint,
    "accounts.*.dms.*.historyLimit": dmHint,
  } satisfies HintMap;
}

export function createChannelExecApprovalsUiHints(params: {
  channelLabel: string;
  rootHelp?: string;
  enabledHelp: string;
  approversHelp: string;
  targetChannelNoun: string;
  targetTrustedNoun: string;
}) {
  const label = params.channelLabel;
  return {
    ...(params.rootHelp
      ? { execApprovals: { label: `${label} Exec Approvals`, help: params.rootHelp } }
      : {}),
    "execApprovals.enabled": { label: `${label} Exec Approvals Enabled`, help: params.enabledHelp },
    "execApprovals.approvers": {
      label: `${label} Exec Approval Approvers`,
      help: params.approversHelp,
    },
    "execApprovals.agentFilter": {
      label: `${label} Exec Approval Agent Filter`,
      help: `Optional allowlist of agent IDs eligible for ${label} exec approvals, for example \`["main", "ops-agent"]\`. Use this to keep approval prompts scoped to the agents you actually operate from ${label}.`,
    },
    "execApprovals.sessionFilter": {
      label: `${label} Exec Approval Session Filter`,
      help: `Optional session-key filters matched as substring or regex-style patterns before ${label} approval routing is used. Use narrow patterns so ${label} approvals only appear for intended sessions.`,
    },
    "execApprovals.target": {
      label: `${label} Exec Approval Target`,
      help: `Controls where ${label} approval prompts are sent: "dm" sends to approver DMs (default), "channel" sends to the originating ${label} ${params.targetChannelNoun}, and "both" sends to both. Channel delivery exposes the command text to the chat, so only use it in ${params.targetTrustedNoun}.`,
    },
  } satisfies HintMap;
}

export function createChannelThreadBindingsUiHints(params: {
  channelLabel: string;
  enabledHelp: string;
  boundSessionNoun: string;
  spawnSessionsHelp: string;
  defaultSpawnContextNote?: string;
}) {
  const label = params.channelLabel;
  const contextNote = params.defaultSpawnContextNote ? ` ${params.defaultSpawnContextNote}` : "";
  return {
    "threadBindings.enabled": {
      label: `${label} Thread Binding Enabled`,
      help: params.enabledHelp,
    },
    "threadBindings.idleHours": {
      label: `${label} Thread Binding Idle Timeout (hours)`,
      help: `Inactivity window in hours for ${label} ${params.boundSessionNoun}. Set 0 to disable idle expiry (default: 24). Overrides session.threadBindings.idleHours when set.`,
    },
    "threadBindings.maxAgeHours": {
      label: `${label} Thread Binding Max Age (hours)`,
      help: `Optional hard max age in hours for ${label} ${params.boundSessionNoun}. Set 0 to disable hard cap (default: 0). Overrides session.threadBindings.maxAgeHours when set.`,
    },
    "threadBindings.spawnSessions": {
      label: `${label} Thread-Bound Session Spawn`,
      help: params.spawnSessionsHelp,
    },
    "threadBindings.defaultSpawnContext": {
      label: `${label} Thread Spawn Context`,
      help: `Default native subagent context for thread-bound spawns. "fork" starts from the requester chat history; "isolated" starts clean. Default: "fork".${contextNote}`,
    },
  } satisfies HintMap;
}

export function createChannelConfigUiHints(params: {
  channelLabel: string;
  dmPolicy?: {
    channelKey: string;
    includeLegacyNestedPolicy?: boolean;
    legacyNestedPolicyOrder?: "before" | "after";
  };
  configWrites?: boolean;
  mentionPatterns?: {
    targetDescription: string;
    policyTargetDescription?: string;
    policyNote?: string;
    denyNote?: string;
  };
  nativeCommands?: boolean;
  implicitMentions?: boolean;
  botLoopProtection?: boolean | ChannelBotLoopProtectionUiHintsOptions;
  progress?: {
    includeCommentary?: boolean;
    commentaryOrder?: "before-command" | "after-command";
    labels?: "openclaw";
    titleWording?: boolean;
  };
  streaming?: Partial<Record<StreamingHintKey, StreamingHintValue>>;
  retry?: boolean;
}): HintMap {
  return {
    ...(params.dmPolicy
      ? createChannelDmPolicyUiHints({ channelLabel: params.channelLabel, ...params.dmPolicy })
      : {}),
    ...(params.configWrites ? createChannelConfigWritesUiHint(params.channelLabel) : {}),
    ...(params.mentionPatterns
      ? createChannelMentionPatternUiHints({
          channelLabel: params.channelLabel,
          ...params.mentionPatterns,
        })
      : {}),
    ...(params.nativeCommands ? createChannelNativeCommandUiHints(params.channelLabel) : {}),
    ...(params.implicitMentions ? createChannelImplicitMentionsUiHints(params.channelLabel) : {}),
    ...(params.botLoopProtection
      ? createChannelBotLoopProtectionUiHints({
          channelLabel: params.channelLabel,
          ...(params.botLoopProtection === true ? {} : params.botLoopProtection),
        })
      : {}),
    ...(params.streaming
      ? createChannelStreamingUiHints(params.channelLabel, params.streaming)
      : {}),
    ...(params.progress
      ? createChannelProgressUiHints({ channelLabel: params.channelLabel, ...params.progress })
      : {}),
    ...(params.retry ? createChannelRetryUiHints(params.channelLabel) : {}),
  };
}
