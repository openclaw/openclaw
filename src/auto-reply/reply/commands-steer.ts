import { applyCommandTextToParams } from "./command-context-rewrite.js";
import { commandReply, defineAuthorizedTextCommand } from "./command-gates.js";
import type { CommandHandler } from "./commands-types.js";
import {
  parseSteerMessage,
  resolveActiveExplicitSteerSessionKey,
} from "./explicit-steer-routing.js";

const STEER_USAGE = "Type your message after /steer.";

export const handleSteerCommand: CommandHandler = defineAuthorizedTextCommand(
  { label: "/steer", match: parseSteerMessage },
  async (params, message) => {
    if (!message) {
      return commandReply(STEER_USAGE);
    }

    const steerTargetSessionKey = resolveActiveExplicitSteerSessionKey({
      cfg: params.cfg,
      ctx: params.ctx,
      sessionKey: params.sessionKey,
      commandBody: params.command.commandBodyNormalized,
    });
    applyCommandTextToParams(params, message);
    return steerTargetSessionKey
      ? { shouldContinue: true, queueModeOverride: "steer" }
      : { shouldContinue: true };
  },
);
