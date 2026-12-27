import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { fetchWithTimeout } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveTelegramApiBase } from "./fetch.js";
import {
  probeTelegram,
  readTelegramDiagnosticJson,
  resolveProbeTransport,
  type TelegramProbeOptions,
} from "./probe.js";

export async function setTelegramReadsAllGroupMessages(params: {
  token: string;
  readAll: boolean;
  connection: TelegramProbeOptions;
}): Promise<void> {
  const { token, readAll, connection } = params;
  const timeoutMs = resolveTimeoutMs("plugin.telegram.bot-settings", 10_000, connection.cfg);
  let detail = "Telegram still reports the old setting";
  try {
    const response = await fetchWithTimeout(
      `${resolveTelegramApiBase(connection.apiRoot)}/bot${token}/setMySettings`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ can_read_all_group_messages: readAll }),
      },
      timeoutMs,
      resolveProbeTransport(token, connection).fetch,
    );
    const reply = await readTelegramDiagnosticJson(response, timeoutMs);
    if (!response.ok || !isRecord(reply) || reply.ok !== true) {
      throw new Error(
        isRecord(reply) && typeof reply.description === "string"
          ? reply.description
          : `setMySettings failed (${response.status})`,
      );
    }
    const probe = await probeTelegram(token, timeoutMs, connection);
    if (probe.bot?.canReadAllGroupMessages === readAll) {
      return;
    }
    detail = probe.error ?? detail;
  } catch (error) {
    detail = formatErrorMessage(error);
  }
  throw new Error(
    `Could not confirm the Telegram privacy mode change: ${detail}. Set it in @BotFather with /setprivacy → ${readAll ? "Disable" : "Enable"}, then run openclaw channels status --probe.`,
  );
}
