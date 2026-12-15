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
import { shouldHandleTextCommands } from "./commands-text-routing.js";
import type { MsgContext } from "./templating.js";

function detectCommandTurn(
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

export function resolveDetectedCommandTurnContext(
  input: CommandTurnContextInput &
    Pick<MsgContext, "Surface" | "Provider" | "CommandInterpretationSuppressed">,
  cfg: OpenClawConfig,
): CommandTurnContext {
  const turn = detectCommandTurn(input, cfg);
  if (
    turn.kind !== "normal" &&
    (input.CommandInterpretationSuppressed ||
      !shouldHandleTextCommands({
        cfg,
        surface: input.Surface ?? input.Provider ?? "",
        commandSource: turn.source,
      }))
  ) {
    return createCommandTurnContext("message", { authorized: false, body: turn.body });
  }
  return turn;
}

export function isExplicitCommandTurnContext(
  input: CommandTurnContextInput,
  cfg: OpenClawConfig,
): boolean {
  return isExplicitCommandTurn(detectCommandTurn(input, cfg));
}
