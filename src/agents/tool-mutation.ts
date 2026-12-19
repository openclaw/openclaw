import { asOptionalObjectRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { splitShellArgs } from "../utils/shell-argv.js";
import { resolveCoreToolFacts } from "./tool-catalog.js";
import { isAutomationsToolName } from "./tools/automations-tool-name.js";
import { isComputerObservationAction } from "./tools/computer-tool-shared.js";

const READ_ONLY_ACTIONS = new Set([
  "get",
  "list",
  "read",
  "status",
  "show",
  "fetch",
  "search",
  "query",
  "view",
  "poll",
  "log",
  "inspect",
  "check",
  "probe",
  "runs",
]);

const PROCESS_MUTATING_ACTIONS = new Set([
  "write",
  "send_keys",
  "submit",
  "paste",
  "kill",
  "clear",
  "remove",
]);

const PROCESS_REPLAY_SAFE_ACTIONS = new Set(["list", "log"]);

const MESSAGE_READ_ONLY_ACTIONS = new Set([
  "reactions",
  "read",
  "list_pins",
  "permissions",
  "thread_list",
  "search",
  "sticker_search",
  "member_info",
  "role_info",
  "emoji_list",
  "channel_info",
  "channel_list",
  "voice_status",
  "event_list",
]);

const BROWSER_READ_ONLY_ACTIONS = new Set(["console", "profiles", "snapshot", "status", "tabs"]);
const READ_ONLY_TOOL_ACTIONS = new Map<string, ReadonlySet<string>>([
  ["message", MESSAGE_READ_ONLY_ACTIONS],
  ["sessions", new Set(["group_list"])],
  ["mobile_ui", new Set(["observe"])],
  ["gateway", new Set(["config.get", "config.schema.lookup"])],
  ["portal", new Set(["list"])],
  ["theme", new Set(["list", "get"])],
  ["nodes", new Set(["status", "describe", "pending"])],
]);
const PRESENCE_REPLAY_SAFE_ACTIONS = new Set(["list", "person", "device"]);

const READ_ONLY_SHELL_COMMANDS = new Set([
  "cat",
  "grep",
  "head",
  "ls",
  "pwd",
  "rg",
  "stat",
  "tail",
  "wc",
]);

const READ_ONLY_GH_PR_SUBCOMMANDS = new Set(["checks", "diff", "list", "status", "view"]);
const READ_ONLY_GH_ISSUE_SUBCOMMANDS = new Set(["list", "status", "view"]);

const UNSAFE_RG_FLAGS = new Set(["--hostname-bin", "--pre", "--pre-glob", "--search-zip"]);
const RG_VALUE_SHORT_FLAGS = new Set("ABCEGMTdefgjmrt");
const RG_VALUE_LONG_FLAGS = new Set(
  (
    "after-context before-context color colors context context-separator dfa-size-limit " +
    "encoding engine field-context-separator field-match-separator file generate glob glob-not " +
    "hostname-bin hyperlink-format iglob ignore-file in in0 max-bytes max-columns max-count " +
    "max-depth maxdepth max-filesize path-separator pre pre-glob regex-size-limit regexp " +
    "replace sort sortr threads type type-add type-clear type-not"
  )
    .split(" ")
    .map((name) => `--${name}`),
);
const NO_MATCH_SEARCH_PROGRAMS = new Set(["rg", "grep", "egrep", "fgrep"]);
const NO_MATCH_SHELL_WRAPPERS = new Set(["bash", "sh", "zsh"]);
const SHELL_EXPANSION_CHARS = new Set(["$", "*", "?", "[", "]", "{", "}", "~"]);

type ToolMutationState = {
  mutatingAction: boolean;
  replaySafe: boolean;
};

function normalizeActionName(value: unknown): string | undefined {
  const normalized = normalizeOptionalLowercaseString(value)?.replace(/[\s-]+/g, "_");
  return normalized || undefined;
}

function readShellCommand(record: Record<string, unknown> | undefined): string | undefined {
  return normalizeOptionalString(record?.command ?? record?.cmd);
}

function tokenizeReadOnlyShellCommands(command: string): string[][] | undefined {
  const commands: string[][] = [];
  let tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let tokenStarted = false;
  const flushToken = () => {
    if (tokenStarted) {
      tokens.push(current);
      current = "";
      tokenStarted = false;
    }
  };
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!;
    if (!quote && (char === "|" || char === "&")) {
      if (char === "&" && command[index + 1] === "&") {
        index++;
      } else if (char !== "|" || command[index + 1] === "|") {
        return undefined;
      }
      flushToken();
      if (!tokens.length) {
        return undefined;
      }
      commands.push(tokens);
      tokens = [];
      continue;
    }
    if (
      char === "\\" ||
      char === "\n" ||
      char === "\r" ||
      (quote === '"' && (char === "$" || char === "`")) ||
      (!quote && (/[;&|<>`()]/.test(char) || SHELL_EXPANSION_CHARS.has(char)))
    ) {
      return undefined;
    }
    if (quote) {
      if (char === quote) {
        quote = undefined;
      } else {
        current += char;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      tokenStarted = true;
      continue;
    }
    if (/\s/.test(char)) {
      flushToken();
      continue;
    }
    current += char;
    tokenStarted = true;
  }
  if (quote) {
    return undefined;
  }
  flushToken();
  if (!tokens.length) {
    return undefined;
  }
  commands.push(tokens);
  return commands;
}

function isReadOnlySedCommand(tokens: readonly string[]): boolean {
  const args = tokens.slice(1);
  if (
    args.some(
      (token) =>
        token.startsWith("-") &&
        token !== "-" &&
        token !== "-n" &&
        token !== "--quiet" &&
        token !== "--silent",
    )
  ) {
    return false;
  }
  let sawSuppressAutoPrint = false;
  let expression: string | undefined;
  for (const token of args) {
    if (token === "-n" || token === "--quiet" || token === "--silent") {
      sawSuppressAutoPrint = true;
      continue;
    }
    expression = token;
    break;
  }
  return sawSuppressAutoPrint && expression != null && /^(\d+|\$)(,(\d+|\$))?p$/.test(expression);
}

function hasUnsafeRipgrepFlag(tokens: readonly string[]): boolean {
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token || token === "-") {
      continue;
    }
    if (token === "--") {
      break;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const name = normalizeLowercaseStringOrEmpty(eq === -1 ? token : token.slice(0, eq));
      if (UNSAFE_RG_FLAGS.has(name)) {
        return true;
      }
      if (eq === -1 && RG_VALUE_LONG_FLAGS.has(name)) {
        index += 1;
      }
      continue;
    }
    if (!token.startsWith("-")) {
      continue;
    }
    for (let charIndex = 1; charIndex < token.length; charIndex += 1) {
      const flag = token.charAt(charIndex);
      if (flag === "z") {
        return true;
      }
      if (RG_VALUE_SHORT_FLAGS.has(flag)) {
        if (charIndex === token.length - 1) {
          index += 1;
        }
        break;
      }
    }
  }
  return false;
}

function plainShellProgram(token: string | undefined, allowed: ReadonlySet<string>) {
  if (!token) {
    return undefined;
  }
  const hasSep = /[\\/]/u.test(token);
  if (hasSep && !token.startsWith("/") && !/^[a-zA-Z]:[\\/]/u.test(token)) {
    return undefined;
  }
  const base = normalizeLowercaseStringOrEmpty(
    token.slice(Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\")) + 1),
  );
  const name = base.endsWith(".exe") ? base.slice(0, -4) : base;
  return allowed.has(name) ? name : undefined;
}

export function isConfirmedNoMatchShellSearch(params: {
  command: unknown;
  exitCode: unknown;
  output?: unknown;
}): boolean {
  if (
    params.exitCode !== 1 ||
    typeof params.command !== "string" ||
    (params.output != null && (typeof params.output !== "string" || params.output.trim() !== ""))
  ) {
    return false;
  }
  let argv = splitShellArgs(params.command, { rejectShellSyntax: true });
  if (!argv?.length) {
    return false;
  }
  if (
    argv.length === 3 &&
    plainShellProgram(argv[0], NO_MATCH_SHELL_WRAPPERS) &&
    /^-(?:c|lc|cl)$/u.test(argv[1] ?? "")
  ) {
    argv = splitShellArgs(argv[2] ?? "", { rejectShellSyntax: true });
    if (!argv?.length) {
      return false;
    }
  }
  const program =
    argv.length >= 2 ? plainShellProgram(argv[0], NO_MATCH_SEARCH_PROGRAMS) : undefined;
  return program !== undefined && (program !== "rg" || !hasUnsafeRipgrepFlag(argv));
}

function isReadOnlyGhCommand(tokens: readonly string[]): boolean {
  if (
    tokens.some((token) => {
      const normalized = normalizeLowercaseStringOrEmpty(token);
      return (
        normalized === "--web" ||
        normalized.startsWith("--web=") ||
        /^-[a-z]*w[a-z]*(?:=.*)?$/.test(normalized)
      );
    })
  ) {
    return false;
  }
  const area = normalizeLowercaseStringOrEmpty(tokens[1]);
  const action = normalizeLowercaseStringOrEmpty(tokens[2]);
  if (area === "search") {
    return action.length > 0;
  }
  if (area === "pr") {
    return READ_ONLY_GH_PR_SUBCOMMANDS.has(action);
  }
  if (area === "issue") {
    return READ_ONLY_GH_ISSUE_SUBCOMMANDS.has(action);
  }
  return false;
}

function isReadOnlyFindCommand(tokens: readonly string[]): boolean {
  let index = 1;
  while (index < tokens.length && !tokens[index]!.startsWith("-")) {
    index++;
  }
  for (; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === "-print" || token === "-print0" || token === "!" || token === "-not") {
      continue;
    }
    const value = tokens[++index];
    if (value === undefined) {
      return false;
    }
    if (token === "-type" && /^[bcdflps]$/.test(value)) {
      continue;
    }
    if ((token === "-maxdepth" || token === "-mindepth") && /^\d+$/.test(value)) {
      continue;
    }
    if (token === "-name" || token === "-iname" || token === "-path" || token === "-ipath") {
      continue;
    }
    return false;
  }
  return true;
}

function isPlainReadOnlyShellCommand(command: string | undefined): boolean {
  if (!command) {
    return false;
  }
  const commands = tokenizeReadOnlyShellCommands(command);
  return commands !== undefined && commands.every(isReadOnlyShellTokens);
}

function isReadOnlyShellTokens(tokens: readonly string[]): boolean {
  const executable = normalizeLowercaseStringOrEmpty(tokens[0]);
  if (executable === "rg" && hasUnsafeRipgrepFlag(tokens)) {
    return false;
  }
  if (READ_ONLY_SHELL_COMMANDS.has(executable)) {
    return true;
  }
  if (executable === "find") {
    return isReadOnlyFindCommand(tokens);
  }
  if (executable === "sed") {
    return isReadOnlySedCommand(tokens);
  }
  if (executable === "gh") {
    return isReadOnlyGhCommand(tokens);
  }
  return false;
}

function classifyToolCall(toolName: string, args: unknown): ToolMutationState {
  const normalized = normalizeLowercaseStringOrEmpty(toolName);
  const record = asRecord(args);
  const action = normalizeActionName(record?.action);
  const readOnlyActions = READ_ONLY_TOOL_ACTIONS.get(normalized);
  if (readOnlyActions) {
    const replaySafe = action != null && readOnlyActions.has(action);
    return { mutatingAction: !replaySafe, replaySafe };
  }
  const safety = resolveCoreToolFacts(normalized)?.replay;
  let replaySafe = safety === "both" || safety === "recorded";
  let mutatingAction = false;
  switch (normalized) {
    case "write":
    case "edit":
    case "apply_patch":
    case "sessions_spawn":
    case "sessions_send":
    case "conversations_send":
    case "conversations_turn":
    case "create_goal":
    case "update_goal":
      mutatingAction = true;
      break;
    case "exec":
    case "bash":
      mutatingAction = !isPlainReadOnlyShellCommand(readShellCommand(record));
      break;
    case "process":
      mutatingAction = action != null && PROCESS_MUTATING_ACTIONS.has(action);
      replaySafe = action != null && PROCESS_REPLAY_SAFE_ACTIONS.has(action);
      break;
    case "computer":
      replaySafe = isComputerObservationAction(action, record?.dialogAction);
      mutatingAction = !replaySafe;
      break;
    case "subagents":
      mutatingAction = action === "cancel" || action === "kill" || action === "steer";
      replaySafe = action == null || action === "list";
      break;
    case "session_status":
      mutatingAction = typeof record?.model === "string" && record.model.trim().length > 0;
      replaySafe = !mutatingAction;
      break;
    case "presence":
      mutatingAction = action != null && !PRESENCE_REPLAY_SAFE_ACTIONS.has(action);
      replaySafe = !mutatingAction;
      break;
    case "browser":
      replaySafe = action != null && BROWSER_READ_ONLY_ACTIONS.has(action);
      break;
    case "skill_workshop":
    case "skill_library":
      replaySafe = action === "list" || action === "inspect" || action === "read";
      break;
    case "transcripts":
      replaySafe = action === "status";
      break;
    default: {
      if (isAutomationsToolName(normalized) || normalized === "canvas") {
        replaySafe = action != null && READ_ONLY_ACTIONS.has(action);
        mutatingAction = !replaySafe;
      } else if (normalized.endsWith("_actions")) {
        mutatingAction = action == null || !READ_ONLY_ACTIONS.has(action);
      } else {
        mutatingAction = normalized.startsWith("message_") || normalized.includes("send");
      }
    }
  }
  return { mutatingAction, replaySafe };
}

export function isMutatingToolCall(toolName: string, args: unknown): boolean {
  return classifyToolCall(toolName, args).mutatingAction;
}

export function isReplaySafeToolCall(toolName: string, args: unknown): boolean {
  return classifyToolCall(toolName, args).replaySafe;
}

export function buildToolMutationState(
  toolName: string,
  args: unknown,
  options?: { ownerKey?: string },
): ToolMutationState {
  return options?.ownerKey !== undefined
    ? { mutatingAction: true, replaySafe: false }
    : classifyToolCall(toolName, args);
}
