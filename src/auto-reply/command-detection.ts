import type { OpenClawConfig } from "../config/types.js";
import { matchPluginCommand } from "../plugins/commands.js";
import { listChatCommands, listChatCommandsForConfig } from "./commands-registry-list.js";
import { matchesNormalizedTextAlias, normalizeCommandBody } from "./commands-registry-normalize.js";
import type { CommandNormalizeOptions } from "./commands-registry.types.js";
import { shouldHandleTextCommands } from "./commands-text-routing.js";
import { isAbortRequestText } from "./reply/abort-primitives.js";
import { isBangCommandInput } from "./reply/bash-command-input.js";
import { stripInboundMetadata } from "./reply/strip-inbound-meta.js";
import type { MsgContext } from "./templating.js";

function normalizeControlCommandBody(text?: string, options?: CommandNormalizeOptions): string {
  return normalizeCommandBody(stripInboundMetadata(text?.trim() ?? ""), options);
}

function hasNormalizedControlCommand(normalizedBody: string, cfg?: OpenClawConfig): boolean {
  if (!normalizedBody) {
    return false;
  }
  return matchesNormalizedTextAlias(
    normalizedBody,
    cfg ? listChatCommandsForConfig(cfg) : listChatCommands(),
  );
}

export function hasControlCommand(
  text?: string,
  cfg?: OpenClawConfig,
  options?: CommandNormalizeOptions,
): boolean {
  return hasNormalizedControlCommand(normalizeControlCommandBody(text, options), cfg);
}

export { hasControlCommand as isControlCommandMessage };

export async function hasExecutableCommand(
  text: string,
  cfg: OpenClawConfig,
  options: CommandNormalizeOptions & {
    channel: string;
    agentId?: string;
    groupContext?: MsgContext;
  },
): Promise<boolean> {
  const raw = stripInboundMetadata(text.trim());
  if (options.groupContext && hasControlCommand(raw, cfg, options)) {
    return true;
  }
  const prepared = options.groupContext
    ? (await import("./reply/mentions.js")).stripMentions(
        raw,
        options.groupContext,
        cfg,
        options.agentId,
      )
    : raw;
  const body = normalizeCommandBody(prepared, { ...options, preserveArguments: true });
  if (
    isAbortRequestText(body, options) ||
    isBangCommandInput(body) ||
    hasControlCommand(prepared, cfg, options)
  ) {
    return true;
  }
  if (!body.startsWith("/") || !shouldHandleTextCommands({ cfg, surface: options.channel })) {
    return false;
  }
  const [plugins, directives, inline, aliases] = await Promise.all([
    import("../plugins/plugin-command-runtime.js"),
    import("./reply/directive-handling.parse.js"),
    import("./reply/reply-inline.js"),
    import("./reply/get-reply-model-aliases.js"),
  ]);
  if (
    plugins.matchPluginCommandInvocation(plugins.createPluginCommandRuntime(), body, {
      channel: options.channel,
    })
  ) {
    return true;
  }
  const parsed = directives.parseInlineSessionDirectives(body, {
    modelAliases: aliases.listCommandModelAliases(cfg, options.agentId, body),
  });
  return (
    directives.hasSessionDirectives(parsed) ||
    parsed.hasStatusDirective ||
    inline.extractInlineSimpleCommand(parsed.cleaned) !== null
  );
}

export function isSessionBoundaryCommandText(
  text?: string,
  options?: CommandNormalizeOptions,
): boolean {
  const normalized = normalizeControlCommandBody(text, options);
  return (
    /^\/(?:new|reset)(?:\s|$)/i.test(normalized) && !/^\/reset\s+soft(?:\s|$)/i.test(normalized)
  );
}

export function hasInlineCommandTokens(text?: string): boolean {
  return /(?:^|\s)[/!][a-z]/i.test(text ?? "");
}

function hasCommandSyntax(
  text?: string,
  cfg?: OpenClawConfig,
  options?: CommandNormalizeOptions,
): boolean {
  if (
    isBangCommandInput(text) ||
    hasControlCommand(text, cfg, options) ||
    hasInlineCommandTokens(text)
  ) {
    return true;
  }
  const commandBody = text?.match(/(?:^|\s)(\/\s+[a-z][\s\S]*)/i)?.[1];
  return commandBody ? matchPluginCommand(commandBody) !== null : false;
}

export function shouldComputeCommandAuthorized(
  text?: string,
  cfg?: OpenClawConfig,
  options?: CommandNormalizeOptions,
): boolean {
  const bangCandidate = text?.match(/(?:^|\s)(![\s\S]*)/)?.[1];
  return hasCommandSyntax(text, cfg, options) || isBangCommandInput(bangCandidate);
}
