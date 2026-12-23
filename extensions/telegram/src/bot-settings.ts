// Bot-wide Telegram settings that only a person running setup may change.
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { withTelegramApiContext } from "./send-context.js";

/** Turns privacy mode off (`readAll`) or on, then confirms it with Telegram. */
export async function setTelegramReadsAllGroupMessages(params: {
  cfg: OpenClawConfig;
  accountId: string;
  token?: string;
  readAll: boolean;
}): Promise<void> {
  const { cfg, accountId, token, readAll } = params;
  let detail = "Telegram still reports the old setting";
  try {
    const confirmed = await withTelegramApiContext({ cfg, accountId, token }, async ({ api }) => {
      await api.setMySettings({ can_read_all_group_messages: readAll });
      return (await api.getMe()).can_read_all_group_messages === readAll;
    });
    if (confirmed) {
      return;
    }
  } catch (error) {
    detail = formatErrorMessage(error);
  }
  throw new Error(
    `Could not confirm the Telegram privacy mode change: ${detail}. Set it in @BotFather with /setprivacy → ${readAll ? "Disable" : "Enable"}, then run openclaw channels status --probe.`,
  );
}
