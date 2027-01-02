import {
  builtinCommandKeepsFollowingLines,
  MODEL_LIST_DIRECTIVE,
  MODEL_STATUS_DIRECTIVE,
} from "./command-normalize-primitives.js";
import { splitCommandAction } from "./reply/commands-slash-parse.js";
import { resolveReplyDirectiveCommand } from "./reply/directive-handling.parse.js";
import { extractInlineSimpleCommand, extractStatusDirective } from "./reply/reply-inline.js";

const RAW_TEXT_COMMAND_KEYS = new Set(["bash", "compact"]);

function runsAsInlineShortcut(commandKey: string, args: string): boolean {
  if (!args.trim()) {
    return false;
  }
  const body = `/${commandKey} ${args}`;
  return extractInlineSimpleCommand(body) !== null || extractStatusDirective(body).hasDirective;
}

function runsAsModelInfoReply(commandKey: string, args: string): boolean {
  const value = args.trim().toLowerCase();
  return (
    commandKey === "model" && (value === MODEL_LIST_DIRECTIVE || value === MODEL_STATUS_DIRECTIVE)
  );
}

export function builtinCommandUsesFollowingText(commandKey: string, args: string): boolean {
  if (commandKey === "acp") {
    const { action } = splitCommandAction(args.trim());
    if (action === "doctor" || action === "install" || action === "sessions") {
      return false;
    }
  }
  if (commandKey === "loop" && /^(?:help|status)$/i.test(args.trim())) {
    return false;
  }
  if (commandKey === "goal") {
    const { action } = splitCommandAction(args.trim());
    if (action === "status" || action === "clear") {
      return false;
    }
  }
  return (
    builtinCommandKeepsFollowingLines(commandKey, args) ||
    RAW_TEXT_COMMAND_KEYS.has(commandKey) ||
    (resolveReplyDirectiveCommand(commandKey) !== undefined &&
      !runsAsModelInfoReply(commandKey, args)) ||
    runsAsInlineShortcut(commandKey, args)
  );
}
