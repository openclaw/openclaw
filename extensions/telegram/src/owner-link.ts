import { renderQrTerminal } from "openclaw/plugin-sdk/media-runtime";
import { createSetupTranslator } from "openclaw/plugin-sdk/setup";
import type { ChannelSetupWizard } from "openclaw/plugin-sdk/setup";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { fetchWithTimeout } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveTimeoutMs, resolveTimeoutSeconds } from "openclaw/plugin-sdk/time-runtime";
import { resolveTelegramApiBase } from "./fetch.js";
import { createTelegramLinkCode } from "./link-code.js";
import {
  readTelegramDiagnosticJson,
  resolveProbeTransport,
  type TelegramProbeOptions,
} from "./probe.js";
import { resolveTelegramLongPollTimeoutSeconds } from "./request-timeouts.js";

const t = createSetupTranslator();
const UPDATE_BATCH_LIMIT = 100;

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
  const code = createTelegramLinkCode();
  const url = `https://t.me/${botUsername}?start=${code}`;
  const fetcher = resolveProbeTransport(token, connection).fetch;
  const findSender = async () => {
    const timeoutMs = resolveTimeoutMs(
      "plugin.telegram.owner-link-request",
      20_000,
      connection.cfg,
    );
    const response = await fetchWithTimeout(
      `${resolveTelegramApiBase(connection.apiRoot)}/bot${token}/getUpdates`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          timeout: resolveTelegramLongPollTimeoutSeconds(
            resolveTimeoutSeconds("plugin.telegram.owner-link-long-poll", 5, connection.cfg),
            connection.cfg,
            timeoutMs,
          ),
          limit: UPDATE_BATCH_LIMIT,
        }),
      },
      timeoutMs,
      fetcher,
    );
    const reply = await readTelegramDiagnosticJson(response, timeoutMs);
    if (!isRecord(reply) || !Array.isArray(reply.result)) {
      const reason = isRecord(reply) && typeof reply.description === "string" && reply.description;
      return { problem: reason || `HTTP ${response.status}` };
    }
    const sender = reply.result.map((update) => readLinkedSender(update, code)).find(Boolean);
    if (!sender && reply.result.length >= UPDATE_BATCH_LIMIT) {
      return { problem: t("wizard.telegram.linkQueueFull") };
    }
    return { sender };
  };

  await showTelegramLink(prompter, url);
  if (!prompter.openUrl) {
    await prompter.note(t("wizard.telegram.linkOpen", { url }), t("wizard.telegram.linkTitle"));
  }
  let sender: ReturnType<typeof readLinkedSender>;
  while (!sender) {
    const answer = await prompter.select<"tapped" | "skip">({
      message: t("wizard.telegram.linkPrompt", { bot: botUsername }),
      options: [
        { value: "tapped", label: t("wizard.telegram.linkTapped") },
        { value: "skip", label: t("common.skipForNow") },
      ],
      initialValue: "tapped",
    });
    if (answer === "skip") {
      return undefined;
    }
    const check = await findSender().catch(() => ({ problem: t("wizard.telegram.linkNoReply") }));
    if ("problem" in check) {
      await prompter.note(
        t("wizard.telegram.linkCheckFailed", { reason: check.problem }),
        t("wizard.telegram.linkTitle"),
      );
      continue;
    }
    sender = check.sender;
    if (!sender) {
      await prompter.openUrl?.(url);
      const notSeen = t("wizard.telegram.linkNotSeen");
      await prompter.note(
        prompter.openUrl ? notSeen : `${notSeen}\n${url}`,
        t("wizard.telegram.linkTitle"),
      );
    }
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
