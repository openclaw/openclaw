import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import type { CommandNormalizeOptions } from "./commands-registry.types.js";

const TARGETED_COMMAND_BODY_RE =
  /^\/([^\s@]+)@([A-Za-z0-9_]+)(?=$|\s|[.!?！？…,，。;；:：'"’”)\]}])([\s\S]*)$/u;

export function resolveCommandTargetRange(
  raw: string,
  options?: CommandNormalizeOptions,
): { start: number; end: number } | undefined {
  const start = raw.length - raw.trimStart().length;
  const match = TARGETED_COMMAND_BODY_RE.exec(raw.slice(start));
  const target = match?.[2]?.toLowerCase();
  const username = normalizeOptionalLowercaseString(options?.botUsername);
  if (
    !match ||
    !(
      (username !== undefined && target === username) ||
      (username === undefined && options?.targetedCommandMode === "pre-identity")
    )
  ) {
    return undefined;
  }
  const at = start + 1 + match[1]!.length;
  return { start: at, end: at + 1 + match[2]!.length };
}

export function normalizeCommandHeadLine(
  singleLine: string,
  options?: CommandNormalizeOptions,
  preserveArguments = Boolean(options?.preserveArguments),
): string {
  const normalized = singleLine.replace(
    /^\/([^\s:]+)\s*:([\s\S]*)$/,
    (_, command: string, rest: string) => {
      const normalizedRest = preserveArguments ? rest : rest.trimStart();
      return normalizedRest
        ? `/${command}${/^\s/.test(normalizedRest) ? "" : " "}${normalizedRest}`
        : `/${command}`;
    },
  );
  const targetRange = resolveCommandTargetRange(normalized, options);
  return targetRange
    ? normalized.slice(0, targetRange.start) + normalized.slice(targetRange.end)
    : normalized;
}

const ARGUMENT_PRESERVING_COMMAND_KEYS = new Set([
  "acp",
  "btw",
  "dashboard",
  "followup",
  "goal",
  "loop",
  "steer",
]);

const FOLLOWING_LINE_COMMAND_KEYS = new Set(["learn", "reset", "skill"]);

export function preservesCommandArguments(commandKey: string): boolean {
  return ARGUMENT_PRESERVING_COMMAND_KEYS.has(commandKey);
}

export function builtinCommandKeepsFollowingLines(commandKey: string, args: string): boolean {
  return (
    ARGUMENT_PRESERVING_COMMAND_KEYS.has(commandKey) ||
    FOLLOWING_LINE_COMMAND_KEYS.has(commandKey) ||
    (commandKey === "tts" && /^audio(?:\s|$)/i.test(args.trimStart()))
  );
}

export const MODEL_STATUS_DIRECTIVE = "status";
export const MODEL_LIST_DIRECTIVE = "list";
