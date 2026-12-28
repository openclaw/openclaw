import assert from "node:assert/strict";
import { EventEmitter, on } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { recordSelectedChat } from "./telegram-recorder.mjs";

const chatId = 707;
const sutUserId = 42;
const baseId = 3_000_000_001 * 2 ** 20;
const startedAt = 2_000_000_000_000;
const json = (path) => JSON.parse(readFileSync(path, "utf8"));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "telegram-recorder-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const client = new EventEmitter();
  client.iterUpdates = () => {
    const updates = on(client, "update");
    return {
      async next() {
        const { done, value } = await updates.next();
        return { done, value: value?.[0] };
      },
      return: () => updates.return(),
    };
  };
  client.invoke = async (request) => {
    assert.deepEqual(request, { _: "getChat", chat_id: chatId });
    return { _: "chat", type: { _: "chatTypePrivate", user_id: sutUserId } };
  };
  return {
    root,
    client,
    chatId,
    sutUserId,
    readyPath: join(root, "ready.json"),
    requireDmPeer: true,
    outputPath: join(root, "summary.json"),
    recordPath: join(root, "events.ndjson"),
    barrierDir: root,
    clock: () => startedAt,
    seconds: 0.05,
  };
}

const message = (id, text, extra = {}) => ({
  _: "message",
  id,
  chat_id: chatId,
  sender_id: { _: "messageSenderUser", user_id: sutUserId },
  content: { _: "messageText", text: { _: "formattedText", text, entities: [] } },
  ...extra,
});

test("records every album receipt and waits for a fresh, quoted reply before publishing its barrier", async (t) => {
  const options = fixture(t);
  const album = { type: "send", atMs: 0, text: "album", photos: ["a.png", "b.png"] };
  const followup = {
    type: "send",
    atMs: 0,
    text: "question",
    replyToPrevious: true,
    awaitReply: { text: "answer", requireQuote: true },
  };
  const sent = [];
  const result = await recordSelectedChat({
    ...options,
    actions: [album, followup],
    async send(action, replyTo) {
      assert.deepEqual(json(options.readyPath), {
        schemaVersion: 1,
        chatId,
        startedAtUnixMs: startedAt,
        chatType: "private",
        peerUserId: sutUserId,
      });
      assert.equal(existsSync(join(options.root, "1")), false);
      sent.push(replyTo);
      if (action === album) return [message(baseId, ""), message(baseId + 1, "")];
      const reply = { _: "messageReplyToMessage", message_id: baseId + 2, chat_id: chatId };
      for (const candidate of [
        message(baseId + 3, "answer"),
        message(baseId + 4, "answer", { reply_to: reply, sender_id: { user_id: 99 } }),
        message(baseId + 5, "draft🍊", { reply_to: reply }),
      ])
        options.client.emit("update", { _: "updateNewMessage", message: candidate });
      options.client.emit("update", {
        _: "updateMessageContent",
        chat_id: chatId,
        message_id: baseId + 5,
        new_content: {
          _: "messageRichMessage",
          message: {
            _: "richMessage",
            is_full: true,
            blocks: [{ _: "pageBlockParagraph", text: { _: "richTextPlain", text: "answer" } }],
          },
        },
      });
      return [
        message(baseId + 2, "question", {
          reply_to: {
            _: "messageReplyToMessage",
            message_id: replyTo,
            chat_id: chatId,
          },
        }),
      ];
    },
  });
  assert.deepEqual(sent, [undefined, baseId + 1]);
  assert.deepEqual(result.sentMessageIds, [baseId, baseId + 1, baseId + 2]);
  assert.deepEqual(result.actions[0].messageIds, [baseId, baseId + 1]);
  assert.deepEqual(result.sutRevisionTexts, ["answer", "draft🍊", "answer"]);
  assert.equal(result.timeline.find((e) => e.messageId === baseId + 5).textLen, 6);
  const barrier = json(join(options.root, "1"));
  assert.deepEqual(barrier, result.actions.at(-1));
  assert.equal(barrier.sentMessageId, baseId + 2);
  assert.equal(barrier.messageId, baseId + 5);
  assert.equal(barrier.replyToMessageId, baseId + 2);
  const rows = readFileSync(options.recordPath, "utf8").trimEnd().split("\n").map(JSON.parse);
  assert.equal(
    rows.find((row) => row.kind === "edit").raw.new_content.message["@type"],
    "richMessage",
  );
  assert.deepEqual(json(options.outputPath), result);
  assert.equal(
    readdirSync(options.root).some((f) => f.endsWith(".tmp")),
    false,
  );
  assert.equal(options.client.listenerCount("update"), 0);
});

test("interruption preserves delivered events and leaves the confirmation and completion absent", async (t) => {
  const options = fixture(t);
  const controller = new AbortController();
  const result = recordSelectedChat({
    ...options,
    seconds: 30,
    signal: controller.signal,
    actions: [
      {
        type: "send",
        atMs: 0,
        text: "question",
        awaitReply: { text: "answer", requireQuote: true },
      },
    ],
    async send() {
      options.client.emit("update", {
        _: "updateNewMessage",
        message: message(baseId + 1, "unrelated"),
      });
      return [message(baseId, "question")];
    },
  });
  await setImmediate();
  controller.abort();
  await assert.rejects(result, { name: "AbortError" });
  assert.equal(options.client.listenerCount("update"), 0);
  assert.deepEqual(
    readFileSync(options.recordPath, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line).kind),
    ["action", "message"],
  );
  assert.equal(existsSync(join(options.root, "0")), false);
  assert.equal(existsSync(options.outputPath), false);
});

test("cancels a pending peer check before publishing readiness", async (t) => {
  const options = fixture(t);
  const check = Promise.withResolvers();
  options.client.invoke = () => check.promise;
  const controller = new AbortController();
  const result = recordSelectedChat({ ...options, signal: controller.signal });
  controller.abort();
  await assert.rejects(result, { name: "AbortError" });
  check.resolve({ type: { _: "chatTypePrivate", user_id: sutUserId } });
  await setImmediate();
  assert.equal(existsSync(options.readyPath), false);
  assert.equal(existsSync(options.outputPath), false);
  assert.equal(options.client.listenerCount("update"), 0);
});

test("reports a missing reply after a confirmed send and leaves the success barrier absent", async (t) => {
  const options = fixture(t);
  const result = await recordSelectedChat({
    ...options,
    actions: [{ type: "send", atMs: 0, text: "question", awaitReply: { text: "answer" } }],
    send: async () => [message(baseId, "question")],
  });
  assert.equal(result.recordingComplete, true);
  assert.match(result.actionError, /No matching visible reply/u);
  assert.deepEqual(result.sentMessageIds, [baseId]);
  assert.deepEqual(json(join(options.root, "action-failure.json")), result.actions.at(-1));
  assert.equal(existsSync(join(options.root, "0")), false);
});
