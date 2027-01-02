import assert from "node:assert/strict";
import { EventEmitter, on } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runTelegramUserCommand } from "../../.agents/skills/telegram-e2e-userbot/scripts/telegram-user-command.mjs";

const [root, prompt, reply, requestedButton] = process.argv.slice(2);
const config = {
  testDc: true,
  testerUserId: 43,
  apiId: 1,
  apiHash: "fixture",
  databaseEncryptionKey: Buffer.alloc(32).toString("base64"),
  sutId: 42,
  sutUsername: "fixture_sut",
};
writeFileSync(join(root, "config.local.json"), JSON.stringify(config), { mode: 0o600 });
const button = { text: "Choose", type: { _: "inlineKeyboardButtonTypeCallback", data: "YQ==" } };
const actions = [{ type: "send", atMs: 0, text: prompt }];
if (requestedButton) {
  actions.push({
    type: "click",
    atMs: 0,
    messageText: reply,
    buttonText: button.text,
    timeoutMs: 50,
  });
}
const scenario = join(root, "scenario.json");
writeFileSync(scenario, JSON.stringify({ actions }));
const client = new EventEmitter();
client.signal = new AbortController().signal;
let closed = false;
client.isClosed = () => closed;
client.close = async () => {
  closed = true;
  client.emit("close");
};
client.iterUpdates = () => {
  const items = on(client, "update", { close: ["close"] });
  return {
    next: async () => {
      const { done, value } = await items.next();
      return { done, value: value?.[0] };
    },
    return: () => items.return(),
  };
};
const auth = (state) =>
  client.emit("update", { _: "updateAuthorizationState", authorization_state: { _: state } });
client.invoke = async (request) => {
  switch (request._) {
    case "getOption":
      auth("authorizationStateWaitTdlibParameters");
      return { _: "optionValueString", value: "1.8.71" };
    case "setTdlibParameters":
      assert.equal(request.use_test_dc, true);
      assert.equal(request.database_encryption_key, config.databaseEncryptionKey);
      auth("authorizationStateReady");
      return { _: "ok" };
    case "getMe":
      return { _: "user", id: 43 };
    case "searchPublicChat":
      assert.equal(request.username, "fixture_sut");
      return { _: "chat", id: 42 };
    case "getChat":
      assert.equal(request.chat_id, 42);
      return { _: "chat", id: 42, type: { _: "chatTypePrivate", user_id: 42 } };
    case "sendMessage":
      assert.equal(request.chat_id, 42);
      assert.equal(request.topic_id, null);
      assert.equal(request.reply_to, null);
      assert.equal(request.input_message_content.text.text, prompt);
      client.emit("update", {
        _: "updateNewMessage",
        message: {
          _: "message",
          id: 2 * 2 ** 20,
          chat_id: 42,
          sender_id: { _: "messageSenderUser", user_id: 42 },
          is_outgoing: false,
          content: { _: "messageText", text: { _: "formattedText", text: reply, entities: [] } },
          ...(requestedButton
            ? { reply_markup: { _: "replyMarkupInlineKeyboard", rows: [[button]] } }
            : {}),
        },
      });
      return { _: "message", id: 2 ** 20, chat_id: 42 };
    case "getCallbackQueryAnswer":
      assert(requestedButton);
      assert.equal(request.message_id, 2 * 2 ** 20);
      assert.equal(request.payload.data, button.type.data);
      return { _: "callbackQueryAnswer", text: "private callback answer" };
    default:
      throw new Error("Unexpected offline TDLib operation");
  }
};
// Keep the observation window independent of host scheduling.
const result = await runTelegramUserCommand(
  [
    "record",
    "--scenario",
    scenario,
    "--ready-file",
    join(root, "ready.json"),
    "--proof-dm-peer",
    "--seconds",
    "0.1",
    "--chat",
    "@fixture_sut",
    "--record",
    join(root, "events.ndjson"),
    "--output",
    join(root, "summary.json"),
  ],
  { env: { TELEGRAM_USER_DRIVER_STATE_DIR: root }, open: () => client, clock: () => 1_000_000 },
);
assert.equal(result.actionError, undefined);
assert.equal(result.actions.length, actions.length);
assert(result.actions.every((action) => action.status === "completed"));
assert(closed);
assert.equal(client.listenerCount("update"), 0);
