import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { fetchWithTimeout } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveTelegramApiBase } from "./fetch.js";
import {
  probeTelegram,
  readTelegramDiagnosticJson,
  resolveProbeTransport,
  type TelegramProbeOptions,
} from "./probe.js";

const SETTINGS_TIMEOUT_MS = 10_000;

export async function setTelegramReadsAllGroupMessages(params: {
  token: string;
  readAll: boolean;
  connection: TelegramProbeOptions;
}): Promise<void> {
  const { token, readAll, connection } = params;
  let detail = "Telegram still reports the old setting";
  try {
    const response = await fetchWithTimeout(
      `${resolveTelegramApiBase(connection.apiRoot)}/bot${token}/setMySettings`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ can_read_all_group_messages: readAll }),
      },
      SETTINGS_TIMEOUT_MS,
      resolveProbeTransport(token, connection).fetch,
    );
    const reply = (await readTelegramDiagnosticJson(response, SETTINGS_TIMEOUT_MS)) as {
      ok?: boolean;
      description?: string;
    };
    if (!response.ok || !reply.ok) {
      throw new Error(reply.description ?? `setMySettings failed (${response.status})`);
    }
    const probe = await probeTelegram(token, SETTINGS_TIMEOUT_MS, connection);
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
