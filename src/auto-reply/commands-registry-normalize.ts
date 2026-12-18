import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
} from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../config/types.js";
import { getChatCommands } from "./commands-registry.data.js";
import type { ChatCommandDefinition, CommandNormalizeOptions } from "./commands-registry.types.js";

type TextAliasSpec = {
  command: ChatCommandDefinition;
  canonical: string;
  acceptsArgs: boolean;
};

let cachedTextAliases: Map<string, TextAliasSpec> | undefined;

const ARGUMENT_PRESERVING_COMMAND_KEYS = new Set([
  "acp",
  "btw",
  "dashboard",
  "followup",
  "goal",
  "loop",
  "steer",
]);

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

function appendMultilineTail(head: string, tail: string | undefined, spec?: TextAliasSpec): string {
  if (!tail) {
    return head;
  }
  if (!spec || spec.command.key === "skill" || spec.command.key === "learn") {
    const headArgumentCount = head.split(/\s+/, 3).length - 1;
    const hasPayload = headArgumentCount >= (spec?.command.key === "skill" ? 2 : 1);
    const normalizedTail = hasPayload && spec?.command.key !== "learn" ? tail : tail.trimStart();
    return `${head}\n${normalizedTail}`;
  }
  if (spec.command.key === "reset") {
    const flattened = tail.replace(/\s+/g, " ").trim();
    return flattened ? `${head} ${flattened}` : head;
  }
  return head;
}

function getTextAliases(): Map<string, TextAliasSpec> {
  if (cachedTextAliases) {
    return cachedTextAliases;
  }
  const aliases = new Map<string, TextAliasSpec>();
  for (const command of getChatCommands()) {
    const canonical = command.textAliases[0] ?? `/${command.key}`;
    const acceptsArgs = Boolean(command.acceptsArgs);
    for (const alias of command.textAliases) {
      if (!aliases.has(alias)) {
        aliases.set(alias, { command, canonical, acceptsArgs });
      }
    }
  }
  cachedTextAliases = aliases;
  return aliases;
}

export function normalizeCommandBody(raw: string, options?: CommandNormalizeOptions): string {
  const trimmed = options?.preserveArguments ? raw.trimStart() : raw.trim();
  if (!trimmed.startsWith("/")) {
    return trimmed;
  }

  const commandAlias = trimmed.match(/^\/[^\s@:]+/u)?.[0]?.toLowerCase();
  const commandSpec = commandAlias ? getTextAliases().get(commandAlias) : undefined;
  const preserveArguments =
    options?.preserveArguments ||
    (commandSpec !== undefined && ARGUMENT_PRESERVING_COMMAND_KEYS.has(commandSpec.command.key));
  const newline = preserveArguments ? -1 : trimmed.indexOf("\n");
  const singleLine = newline === -1 ? trimmed : trimmed.slice(0, newline).trim();
  const multilineTail = newline === -1 ? undefined : trimmed.slice(newline + 1);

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
  const commandBody = targetRange
    ? normalized.slice(0, targetRange.start) + normalized.slice(targetRange.end)
    : normalized;

  const lowered = normalizeLowercaseStringOrEmpty(commandBody);
  const textAliasMap = getTextAliases();
  const exact = textAliasMap.get(lowered);
  if (exact) {
    return appendMultilineTail(exact.canonical, multilineTail, exact);
  }

  const tokenMatch = commandBody.match(/^\/([^\s]+)(?:\s+([\s\S]+))?$/);
  if (!tokenMatch) {
    return appendMultilineTail(commandBody, multilineTail);
  }
  const [, token, rest] = tokenMatch;
  const tokenKey = `/${token?.toLowerCase()}`;
  const tokenSpec = textAliasMap.get(tokenKey);
  if (!tokenSpec) {
    return appendMultilineTail(commandBody, multilineTail);
  }
  if (rest && !tokenSpec.acceptsArgs) {
    return commandBody;
  }
  const normalizedRest = rest?.trimStart();
  const normalizedHead = preserveArguments
    ? `${tokenSpec.canonical}${commandBody.slice(tokenKey.length)}`
    : normalizedRest
      ? `${tokenSpec.canonical} ${normalizedRest}`
      : tokenSpec.canonical;
  return appendMultilineTail(normalizedHead, multilineTail, tokenSpec);
}

export function matchesNormalizedTextAlias(
  normalizedBody: string,
  commands: ReadonlyArray<{ textAliases?: readonly string[]; acceptsArgs?: boolean }>,
): boolean {
  const lowered = normalizeLowercaseStringOrEmpty(normalizedBody);
  return commands.some((command) =>
    command.textAliases?.some((alias) => {
      const normalized = normalizeOptionalLowercaseString(alias);
      return Boolean(
        normalized &&
        (lowered === normalized ||
          (command.acceptsArgs &&
            lowered.startsWith(normalized) &&
            /\s/.test(normalizedBody.charAt(normalized.length)))),
      );
    }),
  );
}

function resolveNormalizedTextAliasSpec(trimmed: string) {
  if (!trimmed.startsWith("/")) {
    return null;
  }
  const normalized = trimmed.toLowerCase();
  const tokenMatch = normalized.match(/^\/([^\s:]+)(?:\s|$)/);
  if (!tokenMatch) {
    return null;
  }
  const alias = `/${tokenMatch[1]}`;
  const spec = getTextAliases().get(alias);
  if (!spec) {
    return null;
  }
  const tail = normalized.slice(alias.length);
  return !tail || spec.acceptsArgs || /^\s*:\s*$/.test(tail) ? { alias, spec } : null;
}

/** Resolves a raw text command to the matching normalized alias when known. */
export function maybeResolveTextAlias(raw: string, _cfg?: OpenClawConfig) {
  return resolveNormalizedTextAliasSpec(normalizeCommandBody(raw).trim())?.alias ?? null;
}

export function resolveTextCommand(
  raw: string,
  _cfg?: OpenClawConfig,
): {
  command: ChatCommandDefinition;
  args?: string;
} | null {
  const trimmed = normalizeCommandBody(raw).trim();
  const resolved = resolveNormalizedTextAliasSpec(trimmed);
  if (!resolved) {
    return null;
  }
  if (!resolved.spec.acceptsArgs) {
    return { command: resolved.spec.command };
  }
  const args = trimmed.slice(resolved.alias.length).trim();
  return { command: resolved.spec.command, args: args || undefined };
}
