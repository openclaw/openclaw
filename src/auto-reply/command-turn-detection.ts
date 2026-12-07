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
import { normalizeCommandBody } from "./commands-registry-normalize.js";
import { shouldHandleTextCommands } from "./commands-text-routing.js";

export type DetectedCommandTurnContextInput = CommandTurnContextInput & {
  Surface?: unknown;
  Provider?: unknown;
};

/** Resolves command turn metadata, promoting authorized unmarked control commands when text commands are enabled. */
export function resolveDetectedCommandTurnContext(
  input: DetectedCommandTurnContextInput,
  cfg: OpenClawConfig,
): CommandTurnContext {
  const commandTurn = resolveCommandTurnContext(input);
  if (
    commandTurn.kind !== "normal" ||
    input.CommandAuthorized !== true ||
    !shouldHandleTextCommands({
      cfg,
      surface: normalizeOptionalString(input.Surface ?? input.Provider) ?? "",
      commandSource: undefined,
    })
  ) {
    return commandTurn;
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
  const botUsername = normalizeOptionalString(input.BotUsername);
  if (!fallbackBody || !isControlCommandMessage(fallbackBody, cfg, { botUsername })) {
    return commandTurn;
  }
  const normalizedBody = normalizeCommandBody(fallbackBody, { botUsername });
  return createCommandTurnContext("text", {
    authorized: true,
    commandName: resolveCommandTurnContext({ commandText: normalizedBody }).commandName,
    body: normalizedBody,
  });
}

/** Returns true when inbound metadata or command text identifies an explicit command turn. */
export function isExplicitCommandTurnContext(
  input: DetectedCommandTurnContextInput,
  cfg: OpenClawConfig,
): boolean {
  return isExplicitCommandTurn(resolveDetectedCommandTurnContext(input, cfg));
}
