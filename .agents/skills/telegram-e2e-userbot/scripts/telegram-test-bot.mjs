import { readFileSync } from "node:fs";
import { join } from "node:path";
import { telegramTestApiPath } from "./telegram-test-api-proxy.mjs";

export async function leasedBot({ env, signal, identity, fetchImpl, check }) {
  let token;
  try {
    token = JSON.parse(
      readFileSync(join(env.TELEGRAM_E2E_STATE_DIR, "credentials.local.json"), "utf8"),
    ).sutBotToken;
  } catch {
    throw new Error("Cannot read the leased Telegram Test Server bot");
  }
  if (typeof token !== "string" || !/^[A-Za-z0-9:_-]+$/u.test(token)) {
    throw new Error("Missing leased Telegram Test Server bot");
  }
  async function call(method, body, stop = signal) {
    stop.throwIfAborted();
    check();
    try {
      const url = "https://api.telegram.org" + telegramTestApiPath("/bot" + token + "/" + method);
      const response = await fetchImpl(url, {
        method: "POST",
        headers: body instanceof FormData ? undefined : { "content-type": "application/json" },
        body: body instanceof FormData ? body : JSON.stringify(body),
        signal: AbortSignal.any([stop, AbortSignal.timeout(15_000)]),
        redirect: "error",
      });
      const payload = await response.json();
      if (response.ok && payload.ok === true) {
        return payload.result;
      }
    } catch {
      // A transport error can contain the private URL. Only report the stage.
      stop.throwIfAborted();
    }
    throw new Error("Telegram Test Server " + method + " failed");
  }
  const me = await call("getMe", {});
  if (String(me.id) !== identity.sutBotId) {
    throw new Error("Telegram bot identity does not match the lease");
  }
  return call;
}

export async function forwardPublisher(ctx) {
  const call = await leasedBot(ctx);
  const chatId = Number(ctx.identity.sutBotId);
  const tester = Number(ctx.identity.testerUserId);
  function verify(message) {
    if (
      message?.chat?.type !== "private" ||
      message.chat.id !== tester ||
      message.from?.id !== chatId ||
      !Number.isSafeInteger(message.message_id) ||
      message.message_id <= 0 ||
      !Number.isInteger(message.date) ||
      message.date <= 0
    ) {
      throw new Error("Telegram returned a different forward source");
    }
  }
  return async ({ text, photo, signal }) => {
    const upload = new FormData();
    upload.set("chat_id", String(tester));
    upload.set("disable_notification", "true");
    upload.set("photo", new Blob([readFileSync(photo)]), "photo.jpg");
    const first = await call(
      "sendMessage",
      { chat_id: tester, text, disable_notification: true },
      signal,
    );
    verify(first);
    if (typeof first.text !== "string" || !first.text) {
      throw new Error("Unexpected forward source text");
    }
    const second = await call("sendPhoto", upload, signal);
    verify(second);
    if (second.message_id <= first.message_id || !Array.isArray(second.photo)) {
      throw new Error("Unexpected forward source photo");
    }
    const photoIds = new Set(
      second.photo.map((size) => size.file_unique_id).filter((id) => typeof id === "string" && id),
    );
    if (!photoIds.size) {
      throw new Error("Missing forward source photo identifier");
    }
    return { chatId, text: first.text, textDate: first.date, photoDate: second.date, photoIds };
  };
}
