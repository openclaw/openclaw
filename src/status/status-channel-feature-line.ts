import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { normalizeAccountId } from "../routing/account-id.js";
import { resolveNormalizedAccountEntry } from "../routing/account-lookup.js";
import {
  deliveryContextFromSession,
  sessionDeliveryOrigin,
} from "../utils/delivery-context.read.js";
import type { BuildStatusTextParams } from "./status-text.types.js";

export function resolveStatusChannelFeatureLine(
  params: Pick<BuildStatusTextParams, "cfg" | "sessionEntry" | "statusChannel" | "statusAccountId">,
): string | undefined {
  if (normalizeOptionalLowercaseString(params.statusChannel) !== "telegram") {
    return undefined;
  }
  const telegramConfig = params.cfg.channels?.telegram;
  const accountId = normalizeAccountId(
    params.statusAccountId ??
      deliveryContextFromSession(params.sessionEntry)?.accountId ??
      sessionDeliveryOrigin(params.sessionEntry)?.accountId ??
      telegramConfig?.defaultAccount,
  );
  const accountConfig = resolveNormalizedAccountEntry(
    telegramConfig?.accounts,
    accountId,
    normalizeAccountId,
  );
  const richMessagesSetting = accountConfig?.richMessages ?? telegramConfig?.richMessages;
  const richMessagesLine =
    richMessagesSetting === true
      ? "Telegram rich messages: on · Bot API 10.3 sendRichMessage enabled"
      : accountConfig?.richMessages === false
        ? "Telegram rich messages: off · enable richMessages for this Telegram account"
        : "Telegram rich messages: off · set channels.telegram.richMessages=true for tables/details/rich media";
  const widgetsSetting = accountConfig?.widgets ?? telegramConfig?.widgets;
  const widgetsLine =
    widgetsSetting === true
      ? "Telegram widgets: on · Bot API 10.4 message widgets in private chats"
      : "Telegram widgets: off · set channels.telegram.widgets=true for interactive widgets";
  return `${richMessagesLine}\n${widgetsLine}`;
}
