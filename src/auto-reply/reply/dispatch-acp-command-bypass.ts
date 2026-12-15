import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveCommandAuthorizationAsync } from "../command-auth.js";
import { hasControlCommand } from "../command-detection.js";
import { isCommandEnabled } from "../commands-registry-list.js";
import { shouldHandleTextCommands } from "../commands-text-routing.js";
import type { FinalizedRuntimeMsgContext } from "../templating.js";
import { resolveCommandContextText } from "./context-text.js";

const ACP_FORWARDED_COMMAND = /^\/compact(?:\s|$)/i;

function allowsTextCommands(ctx: FinalizedRuntimeMsgContext, cfg: OpenClawConfig): boolean {
  return shouldHandleTextCommands({
    cfg,
    surface: ctx.Surface ?? ctx.Provider ?? "",
    commandSource: ctx.CommandSource,
  });
}

export function isAcpForwardedCommandText(
  ctx: FinalizedRuntimeMsgContext,
  cfg: OpenClawConfig,
): boolean {
  return ACP_FORWARDED_COMMAND.test(resolveCommandContextText(ctx)) && allowsTextCommands(ctx, cfg);
}

export async function isAcpForwardedCommand(
  ctx: FinalizedRuntimeMsgContext,
  cfg: OpenClawConfig,
): Promise<boolean> {
  return (
    isAcpForwardedCommandText(ctx, cfg) &&
    (
      await resolveCommandAuthorizationAsync({
        ctx,
        cfg,
        commandAuthorized: ctx.CommandAuthorized,
      })
    ).isAuthorizedSender
  );
}

export async function shouldBypassAcpDispatchForCommand(
  ctx: FinalizedRuntimeMsgContext,
  cfg: OpenClawConfig,
): Promise<boolean> {
  const candidate = resolveCommandContextText(ctx);
  if (!candidate) {
    return false;
  }
  const allowTextCommands = allowsTextCommands(ctx, cfg);
  if (/^\/(?:new|reset|acp)(?:\s|$)/i.test(candidate)) {
    return true;
  }

  if (hasControlCommand(candidate, cfg)) {
    return allowTextCommands && !(await isAcpForwardedCommand(ctx, cfg));
  }

  if (!candidate.startsWith("!") || !ctx.CommandAuthorized || !isCommandEnabled(cfg, "bash")) {
    return false;
  }
  return allowTextCommands;
}
