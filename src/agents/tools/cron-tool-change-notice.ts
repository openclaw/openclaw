import { randomUUID } from "node:crypto";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { captureSessionGeneration, postSessionNotice } from "../../sessions/session-notice.js";
import type { DeliveryContext } from "../../utils/delivery-context.shared.js";

const log = createSubsystemLogger("agents/automations");

export async function postChatAutomationChangeNotice(params: {
  config: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  name: string;
  change: "off" | "changed" | "deleted";
  replyTo?: DeliveryContext;
}) {
  const name = params.name.trim();
  const text = {
    off: `Automation "${name}" is paused.\nTo start it again, ask here or turn it back on in Automations.`,
    changed: `Automation "${name}" was changed. You can see the new version in Automations.`,
    deleted: `Automation "${name}" is finished and now deleted.`,
  }[params.change];
  try {
    const generation = await captureSessionGeneration(params);
    const post = async (replyTo?: DeliveryContext) =>
      generation
        ? await postSessionNotice({
            config: params.config,
            pluginId: "cron",
            generation,
            notice: { type: "system-notice", text, data: {} },
            idempotencyKey: `cron-chat-change:${randomUUID()}`,
            ...(replyTo?.channel && replyTo.to ? { deliver: {}, onlyTo: replyTo } : {}),
          })
        : undefined;
    let result = await post(params.replyTo);
    if (result?.status === "failed" && result.stage === "delivery") {
      result = await post();
    }
    if (result?.status !== "posted") {
      log.warn(
        `automation change notice was not posted: ${JSON.stringify(result ?? "no session")}`,
      );
    }
  } catch (error) {
    log.warn(`automation change notice was not posted: ${formatErrorMessage(error)}`);
  }
}
