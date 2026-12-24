import { randomBytes } from "node:crypto";
import { renderQrTerminal } from "openclaw/plugin-sdk/media-runtime";
import { createSetupTranslator } from "openclaw/plugin-sdk/setup";
import type { ChannelSetupWizard } from "openclaw/plugin-sdk/setup";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { fetchWithTimeout } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveTelegramApiBase } from "./fetch.js";
import {
  readTelegramDiagnosticJson,
  resolveProbeTransport,
  type TelegramProbeOptions,
} from "./probe.js";

const t = createSetupTranslator();
const LINK_WAIT_MS = 3 * 60_000;
const POLL_SECONDS = 10;
const REQUEST_TIMEOUT_MS = 20_000;

type WizardPrompter = Parameters<NonNullable<ChannelSetupWizard["finalize"]>>[0]["prompter"];

export async function showTelegramLink(prompter: WizardPrompter, url: string): Promise<void> {
  if (prompter.openUrl) {
    await prompter.openUrl(url);
  } else if (process.stdout.isTTY) {
    const qr = await renderQrTerminal(url, { small: true });
    process.stdout.write(qr.endsWith("\n") ? qr : `${qr}\n`);
  }
}

function readLinkedSender(update: unknown, code: string) {
  const message = isRecord(update) ? update.message : undefined;
  if (!isRecord(message) || message.text !== `/start ${code}`) {
    return undefined;
  }
  const { chat, from } = message;
  if (!isRecord(chat) || chat.type !== "private" || !isRecord(from)) {
    return undefined;
  }
  if (typeof from.id !== "number" || from.is_bot === true) {
    return undefined;
  }
  const name = [from.first_name, from.last_name]
    .filter((part) => typeof part === "string")
    .join(" ")
    .replace(/\p{C}/gu, "")
    .trim();
  return { id: String(from.id), name };
}

export async function linkTelegramOwner(params: {
  token: string;
  botUsername: string;
  connection: TelegramProbeOptions;
  prompter: WizardPrompter;
}): Promise<string | undefined> {
  const { token, botUsername, connection, prompter } = params;
  const wanted = await prompter.confirm({
    message: t("wizard.telegram.linkOffer", { bot: botUsername }),
    initialValue: true,
  });
  if (!wanted) {
    return undefined;
  }
  const code = randomBytes(16).toString("base64url");
  const url = `https://t.me/${botUsername}?start=${code}`;
  const fetcher = resolveProbeTransport(token, connection).fetch;
  let offset: number | undefined;
  const readUpdates = async (timeout: number): Promise<unknown[]> => {
    const response = await fetchWithTimeout(
      `${resolveTelegramApiBase(connection.apiRoot)}/bot${token}/getUpdates`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ timeout, offset }),
      },
      REQUEST_TIMEOUT_MS,
      fetcher,
    );
    const reply = await readTelegramDiagnosticJson(response, REQUEST_TIMEOUT_MS);
    if (!isRecord(reply) || reply.ok !== true || !Array.isArray(reply.result)) {
      throw new Error("getUpdates failed");
    }
    return reply.result;
  };

  await showTelegramLink(prompter, url);
  if (!prompter.openUrl) {
    await prompter.note(t("wizard.telegram.linkOpen", { url }), t("wizard.telegram.linkTitle"));
  }
  const progress = prompter.progress(t("wizard.telegram.linkWaiting", { bot: botUsername }));
  const deadline = Date.now() + LINK_WAIT_MS;
  let sender: ReturnType<typeof readLinkedSender>;
  try {
    while (!sender && Date.now() < deadline) {
      for (const update of await readUpdates(POLL_SECONDS)) {
        if (isRecord(update) && typeof update.update_id === "number") {
          offset = update.update_id + 1;
        }
        sender ??= readLinkedSender(update, code);
      }
    }
    if (sender) {
      await readUpdates(0);
    }
  } catch {
    sender = undefined;
  }
  progress.stop();
  if (!sender) {
    await prompter.note(t("wizard.telegram.linkFailed"), t("wizard.telegram.linkTitle"));
    return undefined;
  }
  const allowed = await prompter.confirm({
    message: t("wizard.telegram.linkConfirm", {
      account: sender.name ? `${sender.name} (${sender.id})` : sender.id,
      bot: botUsername,
    }),
    initialValue: true,
  });
  return allowed ? sender.id : undefined;
}
