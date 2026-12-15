import type { OpenClawConfig } from "../config/types.js";
import { matchPluginCommand } from "../plugins/commands.js";
import { listChatCommands, listChatCommandsForConfig } from "./commands-registry-list.js";
import { matchesNormalizedTextAlias, normalizeCommandBody } from "./commands-registry-normalize.js";
import type { CommandNormalizeOptions } from "./commands-registry.types.js";
import { isBangCommandInput } from "./reply/bash-command-input.js";
import { stripInboundMetadata } from "./reply/strip-inbound-meta.js";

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
