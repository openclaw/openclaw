import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import { formatFastModeAutoLabel, resolveFastModeModelAutoOnSeconds } from "../shared/fast-mode.js";
import { COMMAND_ARG_FORMATTERS } from "./commands-args.js";
import type {
  ChatCommandDefinition,
  CommandArgChoiceContext,
  CommandCategory,
  CommandTier,
} from "./commands-registry.types.js";
import { matchActivationCommand } from "./group-activation.js";
import { SEND_POLICY_COMMAND_PATTERN, splitCommandAction } from "./reply/commands-slash-parse.js";
import { BASE_THINKING_LEVELS, type ThinkLevel } from "./thinking.shared.js";

type ListThinkingLevels = (
  provider?: string | null,
  model?: string | null,
  catalog?: CommandArgChoiceContext["catalog"],
  agentRuntime?: string | null,
) => string[];

const BROWSER_SAFE_THINKING_LEVELS: ThinkLevel[] = [
  ...BASE_THINKING_LEVELS,
  "xhigh",
  "adaptive",
  "max",
];

export function shouldForwardModelCommandToServer(rawArgs: string): boolean {
  const args = rawArgs.trim();
  const normalized = args.toLowerCase();
  return (
    ["default", "list", "status"].includes(normalized) ||
    /\s/u.test(args) ||
    args.startsWith("@") ||
    args.endsWith("@") ||
    args.includes('@"') ||
    Boolean(splitTrailingAuthProfile(args).profile)
  );
}

export function canRunWithoutModel(policy: ChatCommandDefinition["modelIndependent"], args = "") {
  return typeof policy === "function"
    ? policy(args)
    : policy === "always" || (policy === "no-args" && !args);
}

type BuiltinCommandArgument = NonNullable<ChatCommandDefinition["args"]>[number];
type BuiltinCommandArgumentOptions = Omit<
  BuiltinCommandArgument,
  "name" | "description" | "type"
> & { type?: BuiltinCommandArgument["type"] };
type BuiltinCommandOptions = Omit<
  ChatCommandDefinition,
  "key" | "description" | "category" | "tier" | "nativeName" | "textAliases" | "scope"
> & { nativeName?: string | false; textAliases?: string[] };

function defineCommandArgument(
  name: string,
  description = "",
  options: BuiltinCommandArgumentOptions = {},
): BuiltinCommandArgument {
  return { name, description, type: "string", ...options };
}

function choiceMenu(
  name: string,
  description: string | undefined,
  choices: BuiltinCommandArgument["choices"],
): Pick<BuiltinCommandOptions, "args" | "argsMenu"> {
  return { args: [defineCommandArgument(name, description, { choices })], argsMenu: "auto" };
}

function freeformArgs(
  name: string,
  description: string | undefined,
  options: Pick<BuiltinCommandArgumentOptions, "required"> = {},
): Pick<BuiltinCommandOptions, "args"> {
  return {
    args: [defineCommandArgument(name, description, { ...options, captureRemaining: true })],
  };
}

function defineBuiltinCommand(
  key: string,
  description: string,
  category: CommandCategory,
  tier: CommandTier,
  options: BuiltinCommandOptions = {},
): ChatCommandDefinition {
  const { nativeName = key } = options;
  return {
    ...options,
    key,
    nativeName: nativeName === false ? undefined : nativeName,
    description,
    acceptsArgs: options.acceptsArgs ?? Boolean(options.args?.length),
    argsParsing: options.argsParsing ?? (options.args?.length ? "positional" : "none"),
    textAliases: options.textAliases ?? [`/${key}`],
    scope: nativeName === false ? "text" : "both",
    category,
    tier,
  };
}

function definePathCommand(
  key: string,
  description: string,
  actions: string[],
  pathDescription: string,
  valueDescription?: string,
  textAliases?: string[],
): ChatCommandDefinition {
  const args = [
    defineCommandArgument("action", actions.join(" | "), { choices: actions }),
    defineCommandArgument("path", pathDescription),
  ];
  if (valueDescription) {
    args.push(defineCommandArgument("value", valueDescription, { captureRemaining: true }));
  }
  return defineBuiltinCommand(key, description, "management", "power", {
    modelIndependent: "always",
    textAliases,
    args,
    argsParsing: "none",
  });
}

const ttsActions = ["on", "off", "status", "provider", "limit", "summary", "audio", "help"];

const argumentHelp = {
  search: "Words to search for",
  dashboard: "Dashboard requirements",
  learn: "Sources and what to learn from them",
  loop: "[interval] prompt, or status/stop",
  goal: "status, start, edit, pause, resume, complete, block, clear",
  objective: "Goal objective or note",
  diagnostics: "Optional note for Codex feedback upload",
  login: "Provider or connection method",
  fork: "Optional title for the new conversation",
  exportSession: "Output path inside workspace (default: workspace)",
  exportTrajectory: "Output directory (default: workspace)",
  ttsValue: "Provider, limit, or text",
  duration: "Duration (24h, 90m) or off",
  target: "Run id, index, or session key",
  subagentInput: "Additional input (limit/message)",
  acpValue: "Action arguments",
  steer: "Steering message",
  followup: "Followup message",
  name: "New session name (omit to see a suggestion)",
  compact: "Extra compaction instructions",
  fast: "on, off, ultrafast, auto, default, or status",
  model: "Model id; add -s for session, -a for agent, or -g for global scope",
  debounce: "debounce duration (e.g. 500ms, 2s)",
};

export function buildBuiltinChatCommands(
  params: { listThinkingLevels?: ListThinkingLevels } = {},
): ChatCommandDefinition[] {
  const configuredThinkingLevels =
    params.listThinkingLevels ?? (() => BROWSER_SAFE_THINKING_LEVELS);
  const listThinkingLevelChoices: ListThinkingLevels = (provider, model, catalog, agentRuntime) => {
    const levels = configuredThinkingLevels(provider, model, catalog, agentRuntime);
    return ["default", ...levels.filter((level) => level !== "default")];
  };
  const commands = buildDisplayChatCommands({
    ttsActions: ttsActions.map((value) => ({
      value,
      label: value.charAt(0).toUpperCase() + value.slice(1),
    })),
    security: ["deny", "allowlist", "full"],
    ask: ["off", "on-miss", "always"],
    drop: ["old", "new", "summarize"],
    argumentHelp,
    think: ({ provider, model, catalog, agentRuntime }) =>
      listThinkingLevelChoices(provider, model, catalog, agentRuntime),
    goal: (args) => splitCommandAction(args.trim(), "status").action === "status",
    login: (args) => /^cancel$/iu.test(args),
    acp: (args) => {
      const { action } = splitCommandAction(args.trim(), "help");
      return action === "cancel" || action === "sessions" || action === "help";
    },
    fast: ({ cfg, provider, model, fastAutoOnSeconds }) => [
      "on",
      "off",
      {
        value: "auto",
        label: formatFastModeAutoLabel({
          fastAutoOnSeconds:
            fastAutoOnSeconds ?? resolveFastModeModelAutoOnSeconds({ cfg, provider, model }),
        }),
      },
      "default",
      "status",
    ],
    tts: {
      arg: "action",
      title:
        "TTS Actions:\n" +
        "• On – Enable TTS for responses\n" +
        "• Off – Disable TTS\n" +
        "• Status – Show current settings\n" +
        "• Provider – Show or set the voice provider\n" +
        "• Limit – Set max characters for TTS\n" +
        "• Summary – Toggle AI summary for long texts\n" +
        "• Audio – Generate TTS from custom text\n" +
        "• Help – Show usage guide",
    },
  });
  for (const command of commands) {
    if (Object.hasOwn(COMMAND_ARG_FORMATTERS, command.key)) {
      command.formatArgs = COMMAND_ARG_FORMATTERS[command.key];
    }
  }
  return commands;
}

export function buildDisplayChatCommands(native?: {
  ttsActions: BuiltinCommandArgument["choices"];
  security: string[];
  ask: string[];
  drop: string[];
  argumentHelp: typeof argumentHelp;
  think: BuiltinCommandArgument["choices"];
  fast: BuiltinCommandArgument["choices"];
  tts: ChatCommandDefinition["argsMenu"];
  goal: ChatCommandDefinition["activeRunSafe"];
  login: ChatCommandDefinition["activeRunSafe"];
  acp: ChatCommandDefinition["activeRunSafe"];
}): ChatCommandDefinition[] {
  const help = native?.argumentHelp;
  return [
    defineBuiltinCommand("help", "Show available commands.", "status", "essential", {
      activeRunSafe: true,
      modelIndependent: "always",
    }),
    defineBuiltinCommand("commands", "List or search all commands.", "status", "power", {
      activeRunSafe: true,
      modelIndependent: "always",
      ...freeformArgs("search", help?.search, { required: false }),
    }),
    defineBuiltinCommand("tools", "List available runtime tools.", "status", "standard", {
      activeRunSafe: true,
      modelIndependent: "always",
      ...choiceMenu("mode", "compact or verbose", ["compact", "verbose"]),
    }),
    defineBuiltinCommand("skill", "List or run skills.", "tools", "standard", {
      modelIndependent: "no-args",
      args: [
        defineCommandArgument("name", "Skill name", { required: true }),
        defineCommandArgument("input", "Skill input", { captureRemaining: true }),
      ],
    }),
    defineBuiltinCommand(
      "dashboard",
      "Create or update this session's dashboard.",
      "tools",
      "standard",
      freeformArgs("request", help?.dashboard),
    ),
    defineBuiltinCommand(
      "learn",
      "Save lessons from recent work or named sources to skills or memory.",
      "tools",
      "standard",
      freeformArgs("request", help?.learn),
    ),
    defineBuiltinCommand(
      "loop",
      "Run and manage recurring prompts in this conversation.",
      "tools",
      "standard",
      {
        modelIndependent: (args) => !args || args.toLowerCase() === "help",
        ...freeformArgs("spec", help?.loop, { required: false }),
      },
    ),
    defineBuiltinCommand("status", "Show current status.", "status", "essential", {
      acceptsArgs: true,
      activeRunSafe: true,
      modelIndependent: "always",
    }),
    defineBuiltinCommand("goal", "Show or control the current goal.", "status", "standard", {
      activeRunSafe: native?.goal,
      modelIndependent: (args) => {
        const { action, args: rest } = splitCommandAction(args.trim(), "status");
        return (
          ["status", "edit", "pause", "complete", "done", "block", "blocked", "clear"].includes(
            action,
          ) ||
          (["start", "set", "create"].includes(action) && !rest)
        );
      },
      args: [
        defineCommandArgument("action", help?.goal, {
          choices: ["status", "start", "edit", "pause", "resume", "complete", "block", "clear"],
        }),
        defineCommandArgument("text", help?.objective, { captureRemaining: true }),
      ],
    }),
    defineBuiltinCommand(
      "diagnostics",
      "Request Gateway diagnostics and optional Codex feedback uploads.",
      "status",
      "standard",
      {
        modelIndependent: "always",
        ...freeformArgs("note", help?.diagnostics),
      },
    ),
    defineBuiltinCommand("login", "Connect a model provider.", "management", "standard", {
      modelIndependent: "always",
      activeRunSafe: native?.login,
      nativeProviders: ["discord", "slack", "telegram"],
      args: [defineCommandArgument("provider", help?.login)],
    }),
    defineBuiltinCommand(
      "openclaw",
      "Run the OpenClaw setup and repair helper.",
      "management",
      "essential",
      {
        modelIndependent: "always",
        nativeName: false,
        acceptsArgs: true,
      },
    ),
    defineBuiltinCommand(
      "allowlist",
      "List, add, or remove allowlist entries.",
      "management",
      "power",
      {
        modelIndependent: "always",
        nativeName: false,
        acceptsArgs: true,
      },
    ),
    defineBuiltinCommand("approve", "Approve or deny pending requests.", "management", "power", {
      acceptsArgs: true,
      activeRunSafe: true,
      modelIndependent: "always",
    }),
    defineBuiltinCommand(
      "context",
      "Explain how context is built and used.",
      "status",
      "standard",
      { acceptsArgs: true, activeRunSafe: true, modelIndependent: "always" },
    ),
    defineBuiltinCommand(
      "btw",
      "Ask a side question without changing future session context.",
      "tools",
      "standard",
      {
        activeRunSafe: true,
        modelIndependent: "no-args",
        nativeAliases: ["side"],
        textAliases: ["/btw", "/side"],
        acceptsArgs: true,
      },
    ),
    defineBuiltinCommand(
      "fork",
      "Fork this conversation into a separate thread.",
      "session",
      "standard",
      {
        nativeProviders: ["discord", "telegram"],
        modelIndependent: "always",
        activeRunSafe: true,
        args: [
          defineCommandArgument("title", help?.fork, {
            captureRemaining: true,
          }),
        ],
      },
    ),
    defineBuiltinCommand(
      "export-session",
      "Export current session to an owner-only HTML file in the workspace.",
      "status",
      "essential",
      {
        modelIndependent: "always",
        textAliases: ["/export-session", "/export"],
        args: [
          defineCommandArgument("path", help?.exportSession, {
            required: false,
          }),
        ],
      },
    ),
    defineBuiltinCommand(
      "export-trajectory",
      "Export a JSONL trajectory bundle for the active session.",
      "status",
      "essential",
      {
        modelIndependent: "always",
        textAliases: ["/export-trajectory", "/trajectory"],
        args: [
          defineCommandArgument("path", help?.exportTrajectory, {
            required: false,
          }),
        ],
      },
    ),
    defineBuiltinCommand("tts", "Control text-to-speech (TTS).", "media", "standard", {
      modelIndependent: "always",
      args: [
        defineCommandArgument("action", "TTS action", {
          choices: native?.ttsActions ?? ttsActions,
        }),
        defineCommandArgument("value", help?.ttsValue, { captureRemaining: true }),
      ],
      argsMenu: native?.tts,
    }),
    defineBuiltinCommand("whoami", "Show your sender id.", "status", "power", {
      textAliases: ["/whoami", "/id"],
      activeRunSafe: true,
      modelIndependent: "no-args",
    }),
    defineBuiltinCommand(
      "session",
      "Manage conversation bindings and session lifecycle settings.",
      "session",
      "power",
      {
        modelIndependent: "always",
        args: [
          defineCommandArgument("action", "idle | max-age | unbind", {
            choices: ["idle", "max-age", "unbind"],
          }),
          defineCommandArgument("value", help?.duration, { captureRemaining: true }),
        ],
        argsMenu: "auto",
      },
    ),
    defineBuiltinCommand(
      "subagents",
      "Inspect subagent runs for this session.",
      "management",
      "standard",
      {
        activeRunSafe: true,
        modelIndependent: "always",
        args: [
          defineCommandArgument("action", "list | log | info", {
            choices: ["list", "log", "info"],
          }),
          defineCommandArgument("target", help?.target),
          defineCommandArgument("value", help?.subagentInput, {
            captureRemaining: true,
          }),
        ],
        argsMenu: "auto",
      },
    ),
    defineBuiltinCommand("acp", "Manage ACP sessions and runtime options.", "management", "power", {
      modelIndependent: (args) => {
        const { action, args: rest } = splitCommandAction(args.trim(), "help");
        return action !== "steer" || !rest;
      },
      activeRunSafe: native?.acp,
      args: [
        defineCommandArgument("action", "Action to run", {
          preferAutocomplete: true,
          choices: [
            "spawn",
            "cancel",
            "steer",
            "close",
            "sessions",
            "status",
            "set-mode",
            "set",
            "cwd",
            "permissions",
            "timeout",
            "model",
            "reset-options",
            "doctor",
            "install",
            "help",
          ],
        }),
        defineCommandArgument("value", help?.acpValue, { captureRemaining: true }),
      ],
    }),
    defineBuiltinCommand(
      "agents",
      "List agents and conversation bindings for this session.",
      "management",
      "standard",
      { activeRunSafe: true, modelIndependent: "always" },
    ),
    defineBuiltinCommand(
      "steer",
      "Send guidance to the active run in this session.",
      "management",
      "standard",
      {
        modelIndependent: "no-args",
        textAliases: ["/steer", "/tell"],
        ...freeformArgs("message", help?.steer),
      },
    ),
    defineBuiltinCommand(
      "followup",
      "Run this message as a new turn without changing queue mode.",
      "management",
      "standard",
      { modelIndependent: "no-args", ...freeformArgs("message", help?.followup) },
    ),
    definePathCommand(
      "config",
      "Show or set config values.",
      ["show", "get", "set", "unset"],
      "Config path",
      "Value for set",
    ),
    definePathCommand(
      "mcp",
      "Show or set OpenClaw MCP servers.",
      ["show", "get", "set", "unset"],
      "MCP server name",
      "JSON config for set",
    ),
    definePathCommand(
      "plugins",
      "List, show, enable, or disable plugins.",
      ["list", "show", "get", "enable", "disable"],
      "Plugin id or name",
      undefined,
      ["/plugins", "/plugin"],
    ),
    definePathCommand(
      "debug",
      "Set runtime debug overrides.",
      ["show", "reset", "set", "unset"],
      "Debug path",
      "Value for set",
    ),
    defineBuiltinCommand(
      "usage",
      "Set the usage footer or show a cost summary.",
      "options",
      "standard",
      {
        modelIndependent: "always",
        ...choiceMenu("mode", "off, tokens, full, or cost", ["off", "tokens", "full", "cost"]),
      },
    ),
    defineBuiltinCommand("stop", "Stop the current run.", "session", "essential", {
      activeRunSafe: true,
      modelIndependent: "no-args",
    }),
    defineBuiltinCommand("restart", "Restart OpenClaw.", "tools", "power", {
      modelIndependent: "no-args",
    }),
    defineBuiltinCommand("update", "Update OpenClaw and restart.", "tools", "power", {
      modelIndependent: "no-args",
    }),
    defineBuiltinCommand("activation", "Set group activation mode.", "management", "power", {
      modelIndependent: (args) => Boolean(matchActivationCommand(`/activation ${args}`)),
      ...choiceMenu("mode", "mention or always", ["mention", "always"]),
    }),
    defineBuiltinCommand(
      "send",
      "Control message delivery for this session.",
      "management",
      "power",
      {
        modelIndependent: (args) => SEND_POLICY_COMMAND_PATTERN.test(`/send ${args}`),
        ...choiceMenu("mode", "on, off, or inherit", ["on", "off", "inherit"]),
      },
    ),
    defineBuiltinCommand("reset", "Reset the current session.", "session", "essential", {
      activeRunSafe: true,
      acceptsArgs: true,
    }),
    defineBuiltinCommand("new", "Start a new session.", "session", "essential", {
      activeRunSafe: true,
      modelIndependent: "always",
      acceptsArgs: true,
    }),
    defineBuiltinCommand("name", "Name or rename the current session.", "session", "standard", {
      modelIndependent: "always",
      ...freeformArgs("title", help?.name),
    }),
    defineBuiltinCommand(
      "compact",
      "Compact the session context.",
      "session",
      "essential",
      freeformArgs("instructions", help?.compact),
    ),
    defineBuiltinCommand("think", "Set thinking level.", "options", "essential", {
      modelIndependent: "always",
      textAliases: ["/think", "/thinking", "/t"],
      activeRunSafe: true,
      ...choiceMenu("level", "Thinking level", native?.think),
    }),
    defineBuiltinCommand("verbose", "Toggle verbose mode.", "options", "standard", {
      modelIndependent: "always",
      textAliases: ["/verbose", "/v"],
      ...choiceMenu("mode", "on, off, or full", ["on", "off", "full"]),
    }),
    defineBuiltinCommand("trace", "Toggle plugin trace lines.", "options", "power", {
      modelIndependent: "directive",
      ...choiceMenu("mode", "on, off, or raw", ["on", "off", "raw"]),
    }),
    defineBuiltinCommand("fast", "Toggle fast mode.", "options", "standard", {
      modelIndependent: "always",
      ...choiceMenu("mode", help?.fast, native?.fast),
    }),
    defineBuiltinCommand("reasoning", "Toggle reasoning visibility.", "options", "standard", {
      modelIndependent: "directive",
      textAliases: ["/reasoning", "/reason"],
      ...choiceMenu("mode", "on, off, or stream", ["on", "off", "stream"]),
    }),
    defineBuiltinCommand("elevated", "Toggle elevated mode.", "options", "power", {
      modelIndependent: "directive",
      textAliases: ["/elevated", "/elev"],
      ...choiceMenu("mode", "on, off, ask, or full", ["on", "off", "ask", "full"]),
    }),
    defineBuiltinCommand("exec", "Set exec defaults for this session.", "options", "power", {
      modelIndependent: "directive",
      args: [
        defineCommandArgument("host", "auto, sandbox, gateway, or node", {
          choices: ["auto", "sandbox", "gateway", "node"],
        }),
        defineCommandArgument("security", "deny, allowlist, or full", {
          choices: native?.security,
        }),
        defineCommandArgument("ask", "off, on-miss, or always", {
          choices: native?.ask,
        }),
        defineCommandArgument("node", "Node id or name"),
      ],
      argsParsing: "none",
    }),
    defineBuiltinCommand("model", "Show or set the model.", "options", "essential", {
      modelIndependent: "directive",
      args: [defineCommandArgument("model", help?.model)],
    }),
    defineBuiltinCommand(
      "models",
      "List model providers and their models.",
      "options",
      "standard",
      {
        acceptsArgs: true,
        activeRunSafe: true,
        modelIndependent: "always",
      },
    ),
    defineBuiltinCommand("queue", "Adjust queue settings.", "options", "power", {
      modelIndependent: "directive",
      args: [
        defineCommandArgument("mode", "queue mode", {
          choices: ["steer", "followup", "collect", "interrupt"],
        }),
        defineCommandArgument("debounce", help?.debounce),
        defineCommandArgument("cap", "queue cap", { type: "number" }),
        defineCommandArgument("drop", "drop policy", { choices: native?.drop }),
      ],
      argsParsing: "none",
    }),
    defineBuiltinCommand("bash", "Run shell commands on the host.", "tools", "power", {
      modelIndependent: "always",
      nativeName: false,
      ...freeformArgs("command", "Shell command"),
    }),
  ];
}
