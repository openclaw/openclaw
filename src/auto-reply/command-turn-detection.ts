/** Fallback command-turn detection for mixed native/text channel metadata. */
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isControlCommandMessage } from "./command-detection.js";
import {
  createCommandTurnContext,
  isExplicitCommandTurn,
  resolveCommandBody,
  resolveCommandTurnContext,
  type CommandTurnContext,
  type CommandTurnContextInput,
} from "./command-turn-context.js";

export function resolveDetectedCommandTurnContext(
  input: CommandTurnContextInput,
  cfg: OpenClawConfig,
): CommandTurnContext {
  const turn = resolveCommandTurnContext(input);
  if (turn.kind !== "normal" || input.CommandAuthorized !== true) {
    return turn;
  }
  let fallbackBody: string | undefined;
  if (input.CommandTurn !== undefined || input.CommandSource === "message") {
    const visibleBody =
      typeof input.rawText === "string"
        ? input.rawText
        : (normalizeOptionalString(input.RawBody) ?? normalizeOptionalString(input.Body));
    // Structured normal turns may carry a command-only body hidden from the visible message text.
    fallbackBody = /^[!/]/.test(visibleBody ?? "")
      ? (resolveCommandBody(input) ?? visibleBody)
      : undefined;
  } else {
    fallbackBody = resolveCommandBody(input);
  }
  return isControlCommandMessage(fallbackBody, cfg, {
    botUsername: normalizeOptionalString(input.BotUsername),
  })
    ? createCommandTurnContext("text", {
        authorized: true,
        commandName: turn.commandName,
        body: fallbackBody,
      })
    : turn;
}

export function isExplicitCommandTurnContext(
  input: CommandTurnContextInput,
  cfg: OpenClawConfig,
): boolean {
  return isExplicitCommandTurn(resolveDetectedCommandTurnContext(input, cfg));
}
