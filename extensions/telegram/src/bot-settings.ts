import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { resolveTelegramApiBase } from "./fetch.js";
import {
  fetchTelegramDiagnosticJson,
  probeTelegram,
  remainingTelegramDiagnosticMs,
  resolveProbeTransport,
  type TelegramProbeOptions,
} from "./probe.js";

export async function setTelegramReadsAllGroupMessages(params: {
  token: string;
  readAll: boolean;
  connection: TelegramProbeOptions;
}): Promise<void> {
  const { token, readAll, connection } = params;
  const configuredMs = resolveTimeoutMs("plugin.telegram.bot-settings", 0, connection.cfg);
  const timeoutMs = configuredMs || 10_000;
  const deadlineMs = performance.now() + timeoutMs;
  let detail = "Telegram still reports the old setting";
  try {
    const { response, reply } = await fetchTelegramDiagnosticJson(
      `${resolveTelegramApiBase(connection.apiRoot)}/bot${token}/setMySettings`,
      {
        signal: connection.abortSignal,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ can_read_all_group_messages: readAll }),
      },
      deadlineMs,
      resolveProbeTransport(token, connection).fetch,
    );
    if (!response.ok || !isRecord(reply) || reply.ok !== true) {
      throw new Error(
        isRecord(reply) && typeof reply.description === "string"
          ? reply.description
          : `setMySettings failed (${response.status})`,
      );
    }
    const verificationMs = configuredMs ? remainingTelegramDiagnosticMs(deadlineMs) : timeoutMs;
    const probe = await probeTelegram(token, verificationMs, connection);
    if (configuredMs) {
      remainingTelegramDiagnosticMs(deadlineMs);
    }
    connection.abortSignal?.throwIfAborted();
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
