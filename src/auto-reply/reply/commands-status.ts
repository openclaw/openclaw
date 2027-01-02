import { NO_MODEL_CONFIGURED_MESSAGE } from "../../agents/model-selection-config.js";
import { logVerbose } from "../../globals.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { logError } from "../../logger.js";
import { isHostGeneratedInputProvenance } from "../../sessions/input-provenance.js";
import { formatDetailedPluginHealth } from "../../status/status-plugin-health.js";
import { buildStatusReplyParts } from "../../status/status-text.js";
import type { BuildStatusTextParams } from "../../status/status-text.types.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import type { MsgContext } from "../templating.js";
import type { ReplyPayload } from "../types.js";
import { requireCommandFlagEnabled } from "./command-gates.js";
import type { CommandContext } from "./commands-types.js";
export { buildStatusText } from "../../status/status-text.js";

type BuildStatusReplyParams = Omit<BuildStatusTextParams, "statusChannel" | "model"> & {
  command: CommandContext;
  ctx?: Pick<MsgContext, "InputProvenance" | "InternalTurnSource">;
  model: string | undefined;
};

function markStatusReply(payload: ReplyPayload): ReplyPayload {
  return setReplyPayloadMetadata(payload, { contextFreeCommand: true });
}

export async function buildStatusReply(
  params: BuildStatusReplyParams,
): Promise<ReplyPayload | undefined> {
  const { command } = params;
  if (!command.isAuthorizedSender) {
    logVerbose(`Ignoring /status from unauthorized sender: ${command.senderId || "<unknown>"}`);
    return undefined;
  }

  const { model } = params;
  if (!model) {
    return markStatusReply({
      text: `🦞 Status\nModel: not configured\n\n${NO_MODEL_CONFIGURED_MESSAGE}`,
    });
  }
  try {
    const { text, presentation, textDetails } = await buildStatusReplyParts({
      ...params,
      model,
      statusChannel: command.channel,
      statusAccountId: command.accountId,
      modelSelectionContext:
        params.ctx &&
        params.ctx.InternalTurnSource === undefined &&
        !isHostGeneratedInputProvenance(params.ctx.InputProvenance)
          ? "chat"
          : undefined,
    });
    return setReplyPayloadMetadata(
      markStatusReply({ text, presentation, presentationTextMode: "fallback" }),
      { presentationTextDetails: textDetails },
    );
  } catch (error) {
    logError(`/status render failed: ${formatErrorMessage(error)}`);
    return markStatusReply({ text: "⚠️ Status: error rendering response" });
  }
}

export async function buildStatusPluginsReply(
  params: Pick<BuildStatusReplyParams, "cfg" | "command" | "workspaceDir">,
): Promise<ReplyPayload | undefined> {
  const { command } = params;
  if (!command.isAuthorizedSender) {
    logVerbose(
      `Ignoring /status plugins from unauthorized sender: ${command.senderId || "<unknown>"}`,
    );
    return undefined;
  }
  const disabled = requireCommandFlagEnabled(params.cfg, {
    label: "/status plugins",
    configKey: "plugins",
  });
  if (disabled) {
    return disabled.reply ? markStatusReply(disabled.reply) : undefined;
  }

  try {
    const { collectInstalledPluginHealthSnapshot } =
      await import("../../status/status-plugin-health.runtime.js");
    const snapshot = await collectInstalledPluginHealthSnapshot({
      config: params.cfg,
      workspaceDir: params.workspaceDir,
    });
    return markStatusReply({ text: formatDetailedPluginHealth(snapshot) });
  } catch (error) {
    logError(`/status plugins render failed: ${formatErrorMessage(error)}`);
    return markStatusReply({ text: "⚠️ Plugins: health unavailable" });
  }
}
