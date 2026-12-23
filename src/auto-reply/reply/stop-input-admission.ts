import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isPendingChatRecovery } from "../../infra/operator-authority-error.js";
import { resolveCommandBody } from "../command-turn-context.js";
import type { MsgContext } from "../templating.js";
import { isAbortRequestText } from "./abort-primitives.js";
import { stripMentions } from "./mentions.js";

export async function waitForInputOrStop(
  admission: Promise<void> | undefined,
  ctx: MsgContext,
  readConfig: () => OpenClawConfig,
): Promise<void> {
  try {
    await admission;
  } catch (error) {
    if (!isPendingChatRecovery(error)) {
      throw error;
    }
    const body = resolveCommandBody(ctx) ?? "";
    const text =
      ctx.ChatType === "group" ? stripMentions(body, ctx, readConfig(), ctx.AgentId) : body;
    if (!isAbortRequestText(text)) {
      throw error;
    }
  }
}
