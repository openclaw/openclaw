import assert from "node:assert/strict";
import { EventEmitter, on } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
  client.isClosed = () => false;
  client.iterUpdates = () => {
    const updates = on(client, "update", { close: ["close"] });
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

const pending = (id) => message(id, "", { sending_state: { _: "messageSendingStatePending" } });

test("an already closed client cannot publish readiness or a completed recording", async (t) => {
  const options = fixture(t);
  options.client.isClosed = () => true;
  await assert.rejects(
    recordSelectedChat({ ...options, requireDmPeer: false }),
    /closed before recording began/u,
  );
  for (const path of [options.readyPath, options.recordPath, options.outputPath]) {
    assert.equal(existsSync(path), false);
  }
  assert.equal(options.client.listenerCount("update"), 0);
  assert.equal(options.client.listenerCount("close"), 0);
});
const success = (oldId, finalId) => ({
  _: "updateMessageSendSucceeded",
  old_message_id: oldId,
  message: message(finalId, ""),
});

test("TDLib closure settles the active action and saves an incomplete observation", async (t) => {
  for (const phase of [
    "submission",
    "confirmation",
    "reply",
    "scheduled",
    "observation",
    "complete",
  ]) {
    const options = fixture(t);
    const dispatched = Promise.withResolvers();
    const getChat = options.client.invoke;
    const sends = [];
    let now = startedAt;
    options.client.invoke = async (request) => {
      if (request._ === "getChat") {
        return getChat(request);
      }
      sends.push(request.input_message_content.text.text);
      dispatched.resolve();
      if (phase === "submission") {
        return new Promise((_, reject) => {
          options.client.once("close", () => reject(new Error("Client was closed")));
        });
      }
      return phase === "confirmation" ? pending(15) : message(baseId, "");
    };
    const first = { type: "send", text: "first", atMs: 0 };
    if (phase === "reply") {
      first.awaitReply = { text: "answer" };
    }
    const later = { type: "send", text: "later", atMs: phase === "scheduled" ? 5_000 : 0 };
    const observing = phase === "observation" || phase === "complete";
    const run = recordSelectedChat({
      ...options,
      seconds: 30,
      clock: () => now,
      actions: observing ? [first] : [first, later],
    });
    await dispatched.promise;
    await setImmediate();
    options.client.emit("update", {
      _: "updateNewMessage",
      message: message(baseId + 1, "before close"),
    });
    if (phase === "complete") {
      now += 30_000;
    }
    // tdl emits close before broadcasting the terminal authorization update.
    options.client.emit("close");
    options.client.emit("update", {
      _: "updateAuthorizationState",
      authorization_state: { _: "authorizationStateClosed" },
    });
    const result = await run;
    const reason = "TDLib closed before the recording window ended";
    assert.deepEqual(sends, ["first"]);
    const pendingSend = phase === "submission" || phase === "confirmation";
    assert.deepEqual(result.sentMessageIds, pendingSend ? [] : [baseId]);
    assert.deepEqual(result.sutRevisionTexts, ["before close"]);
    assert.equal(result.recordingComplete, phase === "complete");
    assert.equal(result.recordingError, phase === "complete" ? undefined : reason);
    assert.deepEqual(json(options.outputPath), result);
    const failurePath = join(options.root, "action-failure.json");
    if (observing) {
      assert.equal(existsSync(failurePath), false);
      assert.equal(result.actionError, undefined);
    } else {
      const failure = json(failurePath);
      assert.equal(failure.actionIndex, phase === "scheduled" ? 1 : 0);
      assert.equal(failure.status, "failed");
      assert.equal(failure.error, reason);
      assert.equal(result.actionError, reason);
      if (pendingSend || phase === "scheduled") {
        assert.equal(failure.actionType, "send");
        assert.equal(failure.sendOutcome, phase === "scheduled" ? "not-sent" : "unknown");
      } else {
        assert.equal(failure.actionType, "awaitReply");
        assert.equal(failure.sentMessageId, baseId);
      }
      assert.equal(existsSync(join(options.root, "0")), false);
      const rows = readFileSync(options.recordPath, "utf8").trim().split("\n").map(JSON.parse);
      assert.deepEqual(
        rows.filter((e) => e.status === "failed"),
        [{ ...failure, raw: null }],
      );
    }
    assert.equal(options.client.listenerCount("close"), 0);
    assert.equal(options.client.listenerCount("update"), 0);
  }
});

test("dispatches a templated text action once and records the exact submitted text", async (t) => {
  const options = fixture(t);
  const action = { type: "send", atMs: 0, text: "🦊 /help@{sut} @{sut} {run}" };
  const expected = "🦊 /help@FixtureBot @FixtureBot USER-E2E-1234567890";
  const getChat = options.client.invoke;
  const requests = [];
  let now = 1_234_567_890_999;
  options.client.invoke = async (request) => {
    if (request._ === "getChat") {
      return getChat(request);
    }
    requests.push(request);
    now += 2; // The receipt arrives in the next second.
    options.client.emit("update", success(99, baseId + 1));
    options.client.emit("update", success(15, baseId));
    return pending(15);
  };
  const result = await recordSelectedChat({
    ...options,
    actions: [action],
    sutUsername: "@FixtureBot",
    clock: () => now,
  });
  assert.deepEqual(requests, [
    {
      _: "sendMessage",
      chat_id: chatId,
      topic_id: null,
      reply_to: null,
      reply_markup: null,
      options: {
        _: "messageSendOptions",
        disable_notification: true,
        from_background: false,
        scheduling_state: null,
      },
      input_message_content: {
        _: "inputMessageText",
        disable_web_page_preview: false,
        clear_draft: true,
        text: {
          _: "formattedText",
          text: expected,
          entities: [
            { _: "textEntity", offset: 3, length: 16, type: { _: "textEntityTypeBotCommand" } },
            { _: "textEntity", offset: 20, length: 11, type: { _: "textEntityTypeMention" } },
          ],
        },
      },
    },
  ]);
  assert.deepEqual(result.sentMessageIds, [baseId]);
  const row = JSON.parse(readFileSync(options.recordPath, "utf8"));
  assert.equal(row.status, "completed");
  assert.equal(row.messageId, baseId);
  assert.equal(row.text, requests[0].input_message_content.text.text);
  assert.equal(action.text, "🦊 /help@{sut} @{sut} {run}");
});

test("a native pending send that times out leaves an unknown outcome and never resends", async (t) => {
  const options = fixture(t);
  const getChat = options.client.invoke;
  const requests = [];
  options.client.invoke = async (request) => {
    if (request._ === "getChat") {
      return getChat(request);
    }
    requests.push(request);
    return pending(15);
  };
  const result = await recordSelectedChat({
    ...options,
    actions: [
      { type: "send", text: "first", atMs: 0 },
      { type: "send", text: "second", atMs: 0 },
    ],
  });
  options.client.emit("update", success(15, baseId));
  assert.equal(result.actionError, "Timed out waiting for Telegram message send confirmation");
  assert.deepEqual(result.sentMessageIds, []);
  assert.deepEqual(
    requests.map((r) => r.input_message_content.text),
    [{ _: "formattedText", text: "first", entities: [] }],
  );
  assert.equal(json(join(options.root, "action-failure.json")).sendOutcome, "unknown");
  assert.equal(options.client.listenerCount("update"), 0);
});

test("native text replies select the previous confirmed ID and the requested forum topic", async (t) => {
  const options = fixture(t);
  const getChat = options.client.invoke;
  const requests = [];
  options.client.invoke = async (request) => {
    if (request._ === "getChat") {
      return getChat(request);
    }
    requests.push(request);
    return message(baseId + requests.length, "", { topic_id: request.topic_id });
  };
  const result = await recordSelectedChat({
    ...options,
    actions: [
      { type: "send", text: "\u0085/İLGİ@FİXTUREBOT", atMs: 0, forumTopicId: 7 },
      {
        type: "send",
        text: "é/file@fixTUREbot @FixtureBotα",
        atMs: 0,
        forumTopicId: 7,
        replyToPrevious: true,
      },
    ],
    sutUsername: "FixtureBot",
  });
  assert.deepEqual(result.sentMessageIds, [baseId + 1, baseId + 2]);
  assert.deepEqual(
    requests.map((r) => r.input_message_content.text.entities),
    [
      [{ _: "textEntity", offset: 1, length: 16, type: { _: "textEntityTypeBotCommand" } }],
      [{ _: "textEntity", offset: 6, length: 11, type: { _: "textEntityTypeMention" } }],
    ],
  );
  assert.deepEqual(requests[1].topic_id, { _: "messageTopicForum", forum_topic_id: 7 });
  assert.deepEqual(requests[1].reply_to, {
    _: "inputMessageReplyToMessage",
    message_id: baseId + 1,
    quote: null,
    checklist_task_id: 0,
    poll_option_id: "",
  });
});

test("preflights the entire scenario before admitting a first native send", async (t) => {
  const options = fixture(t);
  for (const { fields, failure } of [
    { fields: { photo: options.root }, failure: /photo file/u },
    { fields: { photos: ["one"] }, failure: /2-10/u },
    { fields: { photos: [join(options.root, "missing"), "two"] }, failure: /ENOENT/u },
    { fields: { photo: "image.png", replyToSut: { text: "pick" } }, failure: /text sends only/u },
    { fields: { type: "forwardBurst", photo: "image.png" }, failure: /private peer/u },
    { fields: { type: "unsupported" }, failure: /supported scenario action/u },
  ]) {
    await assert.rejects(
      recordSelectedChat({
        ...options,
        actions: [
          { type: "send", text: "first", atMs: 0 },
          { type: "send", text: "second", atMs: 0, ...fields },
        ],
      }),
      failure,
    );
  }
  assert.equal(existsSync(options.readyPath), false);
});

test("drains pre-deadline updates if send confirmation expires and excludes later updates", async (t) => {
  const options = fixture(t);
  let now = startedAt;
  const outcome = await recordSelectedChat({
    ...options,
    clock: () => now,
    seconds: 1,
    actions: [{ type: "send", atMs: 0, text: "pending" }],
    async send() {
      now += 500;
      options.client.emit("update", {
        _: "updateNewMessage",
        message: message(baseId + 1, "in window"),
      });
      now += 500;
      options.client.emit("update", {
        _: "updateNewMessage",
        message: message(baseId + 2, "too late"),
      });
      return pending(15);
    },
  });
  assert.equal(outcome.actionError, "Timed out waiting for Telegram message send confirmation");
  assert.deepEqual(outcome.sutRevisionTexts, ["in window"]);
  assert.deepEqual(
    outcome.timeline.map((e) => e.kind),
    ["action", "message"],
  );
  assert.deepEqual(outcome.sentMessageIds, []);
  assert.equal(options.client.listenerCount("close"), 0);
});

test("a deleted pending message terminates confirmation while a cache eviction does not", async (t) => {
  const options = fixture(t);
  const outcome = await recordSelectedChat({
    ...options,
    actions: [{ type: "send", atMs: 0, text: "pending" }],
    async send() {
      for (const cached of [true, false]) {
        options.client.emit("update", {
          _: "updateDeleteMessages",
          chat_id: chatId,
          message_ids: [15],
          from_cache: cached,
          is_permanent: true,
        });
      }
      options.client.emit("update", success(15, baseId));
      return pending(15);
    },
  });
  assert.equal(outcome.actionError, "Telegram deleted a message before confirming its send");
  assert.deepEqual(outcome.sentMessageIds, []);
  assert.deepEqual(
    outcome.timeline.map((e) => e.kind),
    ["action", "delete"],
  );
  const cached = fixture(t);
  const confirmed = await recordSelectedChat({
    ...cached,
    actions: [{ type: "send", atMs: 0, text: "cache eviction" }],
    async send() {
      cached.client.emit("update", {
        _: "updateDeleteMessages",
        chat_id: chatId,
        message_ids: [15],
        from_cache: true,
        is_permanent: false,
      });
      cached.client.emit("update", success(15, baseId));
      return pending(15);
    },
  });
  assert.deepEqual(confirmed.sentMessageIds, [baseId]);
});

test("settles early and out-of-order album updates without consuming the recorder's reply", async (t) => {
  const options = fixture(t);
  const album = { type: "send", atMs: 0, text: "", photos: ["first", "second", "third"] };
  const next = {
    type: "send",
    atMs: 0,
    text: "next",
    replyToPrevious: true,
    awaitReply: { text: "answer", requireQuote: true },
  };
  const targets = [];
  const result = await recordSelectedChat({
    ...options,
    actions: [album, next],
    async send(action, target) {
      targets.push(target);
      assert.equal(options.client.listenerCount("update"), 2);
      if (action.photos) {
        options.client.emit("update", success(13, baseId + 2));
        options.client.emit("update", {
          _: "updateNewMessage",
          message: message(baseId + 10, "between"),
        });
        const otherChat = success(11, baseId + 20);
        otherChat.message.chat_id = chatId + 1;
        options.client.emit("update", otherChat);
        setImmediate().then(() => options.client.emit("update", success(11, baseId)));
        return { _: "messages", messages: [pending(11), message(baseId + 1, ""), pending(13)] };
      }
      options.client.emit("update", {
        _: "updateNewMessage",
        message: message(baseId + 4, "answer", {
          reply_to: { _: "messageReplyToMessage", chat_id: chatId, message_id: baseId + 3 },
        }),
      });
      options.client.emit("update", success(14, baseId + 3));
      return pending(14);
    },
  });
  assert.deepEqual(targets, [undefined, baseId + 2]);
  assert.deepEqual(result.sentMessageIds, [baseId, baseId + 1, baseId + 2, baseId + 3]);
  assert.deepEqual(
    result.timeline.map((e) => [e.kind, e.messageId]),
    [
      ["action", baseId],
      ["message", baseId + 10],
      ["action", baseId + 3],
      ["message", baseId + 4],
      ["action", baseId + 4],
    ],
  );
  assert.deepEqual(result.sutRevisionTexts, ["between", "answer"]);
  const receipt = json(join(options.root, "1"));
  assert.equal(receipt.sentMessageId, baseId + 3);
  assert.equal(receipt.replyToMessageId, baseId + 3);
  assert.equal(options.client.listenerCount("update"), 0);
});

test("a failed or incomplete album has no completed IDs and stops later actions", async (t) => {
  for (const mode of ["failed", "incomplete", "non-displayable"]) {
    const options = fixture(t);
    let calls = 0;
    const result = await recordSelectedChat({
      ...options,
      actions: [
        { type: "send", atMs: 0, photos: ["a", "b"] },
        { type: "send", atMs: 0, text: "later" },
      ],
      async send() {
        calls++;
        options.client.emit("update", success(15, baseId));
        options.client.emit("update", {
          _: "updateMessageSendFailed",
          old_message_id: 16,
          message: message(17, ""),
          error: { code: mode === "non-displayable" ? 406 : 400, message: "synthetic failure" },
        });
        return {
          _: "messages",
          messages: mode === "incomplete" ? [pending(15)] : [pending(15), pending(16)],
        };
      },
    });
    assert.equal(calls, 1);
    assert.deepEqual(result.sentMessageIds, []);
    const expected = {
      failed: "synthetic failure",
      incomplete: "Telegram did not return every requested message",
      "non-displayable": "Telegram message send failed",
    };
    assert.equal(result.actionError, expected[mode]);
    assert.equal(json(join(options.root, "action-failure.json")).status, "failed");
    assert.equal(existsSync(join(options.root, "0")), false);
    assert.equal(options.client.listenerCount("update"), 0);
  }
});

test("an overdue send can only bind a reply first received after its dispatch", async (t) => {
  for (const fresh of [false, true]) {
    const options = fixture(t);
    const getChat = options.client.invoke;
    const first = Promise.withResolvers();
    const calls = [];
    let now = startedAt;
    const receive = (id) =>
      options.client.emit("update", {
        _: "updateNewMessage",
        message: message(id, "answer"),
      });
    options.client.invoke = async (request) => {
      if (request._ === "getChat") {
        return getChat(request);
      }
      calls.push(request.input_message_content.text.text);
      if (calls.length === 1) {
        first.resolve();
        return pending(15);
      }
      options.client.emit("update", {
        _: "updateMessageContent",
        chat_id: chatId,
        message_id: baseId + 3,
        new_content: message(0, "answer").content,
      });
      if (fresh) {
        receive(baseId + 4);
      }
      return message(baseId + 2, "");
    };
    const run = recordSelectedChat({
      ...options,
      clock: () => now,
      actions: [
        { type: "send", text: "first", atMs: 0 },
        { type: "send", text: "second", atMs: 2, awaitReply: { text: "answer" } },
      ],
    });
    await first.promise;
    now += 10;
    receive(baseId + 3);
    options.client.emit("update", success(15, baseId + 1));
    const result = await run;
    assert.deepEqual(calls, ["first", "second"]);
    assert.deepEqual(result.sentMessageIds, [baseId + 1, baseId + 2]);
    assert.ok(result.timeline.some((e) => e.kind === "message" && e.messageId === baseId + 3));
    assert.ok(result.timeline.some((e) => e.kind === "edit" && e.messageId === baseId + 3));
    if (fresh) {
      assert.equal(json(join(options.root, "1")).messageId, baseId + 4);
      assert.equal(result.actionError, undefined);
    } else {
      assert.equal(result.actionError, "No matching visible reply before the recording deadline");
      assert.equal(json(join(options.root, "action-failure.json")).actionIndex, 1);
      assert.equal(existsSync(join(options.root, "1")), false);
    }
  }
});

test("rejected final receipts preserve the first barrier, failure diagnostics and remaining updates", async (t) => {
  for (const invalid of ["topic", "nonpositive", "prior", "duplicate"]) {
    const options = fixture(t);
    const album = invalid === "duplicate";
    let calls = 0;
    const result = await recordSelectedChat({
      ...options,
      actions: [
        { type: "send", atMs: 0, text: "first", awaitReply: { text: "ok" } },
        {
          type: "send",
          atMs: 0,
          text: "second",
          forumTopicId: 7,
          ...(album ? { photos: ["a", "b"] } : {}),
        },
        { type: "send", atMs: 0, text: "third" },
      ],
      async send() {
        calls++;
        if (calls === 1) {
          options.client.emit("update", {
            _: "updateNewMessage",
            message: message(baseId + 1, "ok"),
          });
          return message(baseId, "");
        }
        const id = invalid === "nonpositive" ? 0 : invalid === "prior" ? baseId : baseId + 2;
        const final = message(id, "", {
          topic_id: { _: "messageTopicForum", forum_topic_id: invalid === "topic" ? 8 : 7 },
        });
        for (const oldId of album ? [16, 15] : [15]) {
          options.client.emit("update", {
            _: "updateMessageSendSucceeded",
            old_message_id: oldId,
            message: final,
          });
        }
        setImmediate().then(() =>
          options.client.emit("update", {
            _: "updateNewMessage",
            message: message(baseId + 3, "still observed"),
          }),
        );
        return album ? { _: "messages", messages: [pending(15), pending(16)] } : pending(15);
      },
    });
    assert.equal(calls, 2);
    assert.equal(json(join(options.root, "0")).messageId, baseId + 1);
    const failure = json(join(options.root, "action-failure.json"));
    assert.equal(failure.actionType, "send");
    assert.equal(failure.actionIndex, 1);
    assert.equal(failure.status, "failed");
    assert.equal(failure.sendOutcome, "unknown");
    assert.equal(failure.error, "Cannot bind visible reply to an invalid native send receipt");
    assert.equal(existsSync(join(options.root, "1")), false);
    assert.deepEqual(result.sentMessageIds, [baseId]);
    assert.equal(result.actionError, failure.error);
    assert.equal(result.recordingComplete, true);
    assert.deepEqual(json(options.outputPath), result);
    const rows = readFileSync(options.recordPath, "utf8").trim().split("\n").map(JSON.parse);
    assert.deepEqual(
      rows.filter((e) => e.status === "failed"),
      [{ ...failure, raw: null }],
    );
    assert.equal(rows.at(-1).text, "still observed");
    assert.equal(options.client.listenerCount("update"), 0);
  }
});

test("an action due after the recording window has no send and reports any unfulfilled reply barrier", async (t) => {
  for (const awaitReply of [undefined, { text: "later" }]) {
    const options = fixture(t);
    const getChat = options.client.invoke;
    const requests = [];
    options.client.invoke = (request) => {
      requests.push(request._);
      return getChat(request);
    };
    const result = await recordSelectedChat({
      ...options,
      seconds: 0.01,
      clock: Date.now,
      actions: [{ type: "send", text: "outside window", atMs: 20, awaitReply }],
    });
    assert.deepEqual(requests, ["getChat"]);
    assert.deepEqual(result.sentMessageIds, []);
    assert.deepEqual(json(options.outputPath), result);
    const failurePath = join(options.root, "action-failure.json");
    if (awaitReply) {
      const failure = json(failurePath);
      assert.equal(failure.actionType, "awaitReply");
      assert.equal(failure.sentMessageId, null);
      assert.equal(failure.error, "Scenario ended before the next send and visible reply");
      assert.equal(result.actionError, failure.error);
    } else {
      assert.equal(result.actionError, undefined);
      assert.equal(existsSync(failurePath), false);
    }
    assert.equal(existsSync(join(options.root, "0")), false);
  }
});

test("releases confirmation and recorder listeners after interruption or recording timeout", async (t) => {
  for (const interrupt of [true, false]) {
    const options = fixture(t);
    const controller = new AbortController();
    let calls = 0;
    const run = recordSelectedChat({
      ...options,
      signal: controller.signal,
      seconds: interrupt ? 30 : 0.025,
      actions: [{ type: "send", atMs: 0, text: "sample" }],
      async send() {
        calls++;
        if (interrupt) {
          options.client.emit("update", {
            _: "updateNewMessage",
            message: message(baseId + 1, "before interruption"),
          });
          setImmediate().then(() => {
            controller.abort();
            options.client.emit("update", {
              _: "updateNewMessage",
              message: message(baseId + 2, "after interruption"),
            });
          });
        }
        return pending(17);
      },
    });
    if (interrupt) {
      await assert.rejects(run, { name: "AbortError" });
      assert.equal(existsSync(options.outputPath), false);
      assert.equal(
        JSON.parse(readFileSync(options.recordPath, "utf8").trim()).text,
        "before interruption",
      );
    } else {
      const summary = await run;
      assert.equal(summary.actionError, "Timed out waiting for Telegram message send confirmation");
      assert.deepEqual(summary.sentMessageIds, []);
    }
    assert.equal(calls, 1);
    assert.equal(existsSync(join(options.root, "0")), false);
    assert.equal(options.client.listenerCount("update"), 0);
  }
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
      if (action.photos) {
        return { _: "messages", messages: [message(baseId, ""), message(baseId + 1, "")] };
      }
      const reply = { _: "messageReplyToMessage", message_id: baseId + 2, chat_id: chatId };
      for (const candidate of [
        message(baseId + 3, "answer"),
        message(baseId + 4, "answer", { reply_to: reply, sender_id: { user_id: 99 } }),
        message(baseId + 5, "draft🍊", { reply_to: reply }),
      ]) {
        options.client.emit("update", { _: "updateNewMessage", message: candidate });
      }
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
      return message(baseId + 2, "question", {
        reply_to: {
          _: "messageReplyToMessage",
          message_id: replyTo,
          chat_id: chatId,
        },
      });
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
      return message(baseId, "question");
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
    send: async () => message(baseId, "question"),
  });
  assert.equal(result.recordingComplete, true);
  assert.match(result.actionError, /No matching visible reply/u);
  assert.deepEqual(result.sentMessageIds, [baseId]);
  assert.deepEqual(json(join(options.root, "action-failure.json")), result.actions.at(-1));
  assert.equal(existsSync(join(options.root, "0")), false);
});

function nativeFixture(t) {
  const options = fixture(t);
  const requests = [];
  const { client, root } = options;
  const getChat = client.invoke;
  const add = (m) => client.emit("update", { _: "updateNewMessage", message: m });
  const edit = (id, content) =>
    client.emit("update", {
      _: "updateMessageContent",
      chat_id: chatId,
      message_id: id,
      new_content: content,
    });
  const invoke = (run) => {
    client.invoke = async (request) => {
      if (request._ === "getChat") {
        return getChat(request);
      }
      requests.push(request);
      return run(request, requests.length);
    };
  };
  const photo = join(root, "photo.png");
  writeFileSync(photo, "local fixture");
  return { options, requests, add, edit, invoke, photo };
}

test("builds native photo and album requests and binds the next reply to the final album member", async (t) => {
  const { options, requests, invoke, photo } = nativeFixture(t);
  const second = join(options.root, "second.png");
  writeFileSync(second, "second fixture");
  const topic = { _: "messageTopicForum", forum_topic_id: 19 };
  invoke((request, n) => {
    if (request._ === "sendMessageAlbum") {
      options.client.emit("update", {
        ...success(12, baseId + 2),
        message: message(baseId + 2, "", { topic_id: topic }),
      });
      options.client.emit("update", {
        ...success(11, baseId + 1),
        message: message(baseId + 1, "", { topic_id: topic }),
      });
      return { _: "messages", messages: [pending(11), pending(12)] };
    }
    return message(n === 1 ? baseId : baseId + 3, "");
  });
  const result = await recordSelectedChat({
    ...options,
    sutUsername: "@testbot",
    actions: [
      { type: "send", photo },
      {
        type: "send",
        photos: [photo, second],
        text: "🦊 @{sut}",
        forumTopicId: 19,
        replyToPrevious: true,
      },
      { type: "send", text: "done", replyToPrevious: true },
    ],
  });
  assert.deepEqual(result.sentMessageIds, [baseId, baseId + 1, baseId + 2, baseId + 3]);
  const [first, album, last] = requests;
  assert.equal(first._, "sendMessage");
  assert.equal(first.input_message_content._, "inputMessagePhoto");
  assert.equal(first.input_message_content.caption.text, "");
  assert.deepEqual(album.topic_id, topic);
  assert.equal(album._, "sendMessageAlbum");
  assert.equal(album.reply_to.message_id, baseId);
  assert.equal(album.options.disable_notification, true);
  const [captioned, plain] = album.input_message_contents;
  assert.equal(captioned.photo._, "inputPhoto");
  assert.equal(captioned.photo.photo._, "inputFileLocal");
  assert.equal(captioned.photo.photo.path, first.input_message_content.photo.photo.path);
  assert.equal(readFileSync(plain.photo.photo.path, "utf8"), "second fixture");
  assert.equal(captioned.caption.text, "🦊 @testbot");
  assert.deepEqual(
    captioned.caption.entities.map(({ offset, length }) => [offset, length]),
    [[3, 8]],
  );
  assert.equal(plain.caption.text, "");
  assert.equal(last.reply_to.message_id, baseId + 2);
  assert.deepEqual(result.actions[1].messageIds, [baseId + 1, baseId + 2]);
});

test("quotes the latest edited SUT text in UTF-16, excluding outgoing and deleted matches", async (t) => {
  const { options, requests, invoke, add, edit } = nativeFixture(t);
  invoke((request, n) => {
    if (n === 1) {
      add(message(7, "old"));
      add(message(8, "draft"));
      edit(8, message(8, "🐾 hi 🐶 dog").content);
      add(message(9, "hi 🐶 dog"));
      options.client.emit("update", {
        _: "updateDeleteMessages",
        chat_id: chatId,
        message_ids: [9],
      });
      add(message(10, "hi 🐶 dog", { is_outgoing: true }));
      add(
        message(11, "hi 🐶 dog", { sender_id: { _: "messageSenderUser", user_id: sutUserId + 1 } }),
      );
    }
    return message(baseId + n, "");
  });
  const result = await recordSelectedChat({
    ...options,
    actions: [
      { type: "send", text: "start" },
      {
        type: "send",
        text: "respond",
        replyToSut: { text: "hi", quote: "hi 🐶 dog", quoteBold: ["dog", "🐶"] },
      },
    ],
  });
  assert.equal(result.actions[1].replyToMessageId, 8);
  const target = requests[1].reply_to;
  assert.equal(target.message_id, 8);
  assert.equal(target.quote.position, 3);
  assert.equal(target.quote.text.text, "hi 🐶 dog");
  assert.deepEqual(
    target.quote.text.entities.map(({ offset, length, type }) => [offset, length, type._]),
    [
      [3, 2, "textEntityTypeBold"],
      [6, 3, "textEntityTypeBold"],
    ],
  );
});

test("preserves rich quote blocks and fails before a missing selection can send", async (t) => {
  const { options, requests, invoke, add } = nativeFixture(t);
  const rich = {
    _: "messageRichMessage",
    message: { is_full: true, blocks: [{ _: "richTextPlain", text: "pick one 👋 now" }] },
  };
  invoke((request, n) => {
    if (n === 1) {
      add(message(8, "", { content: rich }));
    }
    return message(baseId + n, "");
  });
  const result = await recordSelectedChat({
    ...options,
    actions: [
      { type: "send", text: "start" },
      {
        type: "send",
        text: "yes",
        replyToSut: { text: "pick", quote: "one 👋 now", quoteBold: ["👋"] },
      },
      { type: "send", text: "no", replyToSut: { text: "pick", quote: "missing" } },
      { type: "send", text: "never" },
    ],
  });
  assert.equal(requests.length, 2);
  const { quote } = requests[1].reply_to;
  assert.equal(quote.position, 5);
  assert.deepEqual(quote.text, { _: "formattedText", text: "", entities: [] });
  assert.deepEqual(quote.rich_texts, [
    {
      _: "richTexts",
      texts: [
        { _: "richTextPlain", text: "one " },
        { _: "richTextBold", text: { _: "richTextPlain", text: "👋" } },
        { _: "richTextPlain", text: " now" },
      ],
    },
  ]);
  assert.match(result.actionError, /quote is not in/u);
  assert.equal(json(join(options.root, "action-failure.json")).sendOutcome, "not-sent");
});
const click = { type: "click", messageText: "pick", buttonText: "Yes", timeoutMs: 10 };
const keyboard = (data) => ({
  _: "replyMarkupInlineKeyboard",
  rows: [
    [
      { text: "Yes", type: { _: "inlineKeyboardButtonTypeUrl", url: "https://example.org" } },
      { text: "Yes", type: { _: "inlineKeyboardButtonTypeCallback", data } },
    ],
  ],
});

test("clicks the edited inline callback and stores the answer only in the private raw artifact", async (t) => {
  const { options, requests, invoke, add, edit } = nativeFixture(t);
  invoke((request, n) => {
    if (n === 1) {
      add(message(8, "draft", { reply_markup: keyboard("b2xk") }));
      edit(8, message(8, "pick").content);
      add(message(7, "pick", { reply_markup: keyboard("b2xk") }));
      options.client.emit("update", {
        _: "updateMessageEdited",
        chat_id: chatId,
        message_id: 8,
        reply_markup: keyboard("bmV3"),
      });
      add(message(9, "pick", { reply_markup: keyboard("b2xk") }));
      options.client.emit("update", {
        _: "updateMessageEdited",
        chat_id: chatId,
        message_id: 9,
        reply_markup: null,
      });
      return message(baseId, "");
    }
    return { _: "callbackQueryAnswer", text: "private answer" };
  });
  const result = await recordSelectedChat({
    ...options,
    actions: [{ type: "send", text: "open" }, click],
  });
  assert.deepEqual(requests[1], {
    _: "getCallbackQueryAnswer",
    chat_id: chatId,
    message_id: 8,
    payload: { _: "callbackQueryPayloadData", data: "bmV3" },
  });
  assert.equal(result.actions[1].status, "completed");
  assert.equal(result.actions[1].durationMs, 0);
  assert.doesNotMatch(JSON.stringify(result), /private answer|bmV3/u);
  const row = JSON.parse(readFileSync(options.recordPath, "utf8").trimEnd().split("\n").at(-1));
  assert.deepEqual(row.raw, { "@type": "callbackQueryAnswer", text: "private answer" });
});

test("rechecks eligible buttons after an earlier send outlasts the wait", async (t) => {
  const target = { chat_id: chatId, message_id: 8 };
  const edit = { _: "updateMessageEdited", ...target, edit_date: 123 };
  const remove = { _: "updateDeleteMessages", chat_id: chatId, message_ids: [8] };
  const cases = [
    [{ ...edit, reply_markup: keyboard("bmV3") }, "bmV3"],
    [{ ...edit, reply_markup: null }, null],
    [edit, null],
    [{ ...remove, is_permanent: true }, null],
    [{ ...remove, from_cache: true }, "b2xk"],
    [{ _: "updateMessageContent", ...target, new_content: message(8, "changed").content }, null],
  ];
  for (const [update, expected] of cases) {
    const { options, requests, invoke, add } = nativeFixture(t);
    let now = startedAt;
    invoke((request, n) => {
      if (n === 1) {
        add(message(8, "pick", { reply_markup: keyboard("b2xk") }));
        now += click.timeoutMs;
        add(message(9, "pick", { reply_markup: keyboard("bGF0ZQ==") }));
        options.client.emit("update", update);
        return message(baseId, "");
      }
      return { _: "callbackQueryAnswer" };
    });
    const result = await recordSelectedChat({
      ...options,
      clock: () => now,
      actions: [{ type: "send", text: "slow" }, click],
    });
    assert.equal(
      result.actions[1].status,
      expected ? "completed" : "failed",
      JSON.stringify(update),
    );
    assert.equal(requests.length, expected ? 2 : 1);
    if (expected) {
      assert.equal(requests[1].message_id, 8);
      assert.equal(requests[1].payload.data, expected);
    }
  }
});

test("waits for a new button and records missing, failed and timed-out clicks without retrying", async (t) => {
  for (const phase of ["absent", "error", "expired"]) {
    const { options, requests, invoke, add } = nativeFixture(t);
    invoke((request, n) => {
      if (request._ === "getCallbackQueryAnswer") {
        if (phase === "expired") {
          return new Promise(() => {});
        }
        throw Object.assign(new Error("must not display"), { code: 406 });
      }
      return message(baseId + n, "");
    });
    const result = recordSelectedChat({
      ...options,
      actions: [click, { type: "send", text: "after" }],
    });
    if (phase !== "absent") {
      await setImmediate();
      add(message(8, "pick", { reply_markup: keyboard("YQ==") }));
    }
    const summary = await result;
    assert.equal(requests.length, phase === "absent" ? 1 : 2);
    assert.equal(summary.actions[0].status, "failed");
    assert.doesNotMatch(summary.actions[0].error, /must not display/u);
    assert.match(
      summary.actions[0].error,
      phase === "absent" ? /No matching/u : phase === "expired" ? /timed out/u : /failed/u,
    );
    assert.equal(summary.actions[1].status, "completed");
    assert.equal(summary.actionError, undefined);
  }
});

test("respects parent restart and patch barriers without losing observations or original indexes", async (t) => {
  const { options, add, invoke, requests } = nativeFixture(t);
  const barrier = (n) => join(options.root, String(n));
  invoke((request, n) => message(baseId + n, ""));
  // Test barrier order independently of fsync and watcher delivery latency.
  // A separate case advances past the deadline before the last marker.
  let now = startedAt;
  const result = recordSelectedChat({
    ...options,
    clock: () => now,
    seconds: 0.18,
    actions: [
      { type: "patchConfig", patch: {}, atMs: 0 },
      { type: "restartGateway" },
      { type: "send", text: "second", atMs: 1 },
      { type: "systemEvent", text: "parent only" },
      { type: "send", text: "first" },
    ],
  });
  await setImmediate();
  add(message(9, "during restart"));
  writeFileSync(barrier(1), "");
  await setImmediate();
  assert.equal(requests.length, 0);
  now += 1;
  writeFileSync(barrier(0), "");
  const summary = await result;
  assert.deepEqual(
    requests.map((r) => r.input_message_content.text.text),
    ["first", "second"],
  );
  assert.deepEqual(
    summary.actions.map((a) => a.actionIndex),
    [4, 2],
  );
  assert.deepEqual(summary.sutRevisionTexts, ["during restart"]);
});

test("does not dispatch when the last parent barrier arrives after the recording deadline", async (t) => {
  const { options, requests, invoke } = nativeFixture(t);
  let now = startedAt;
  invoke(() => message(6, "late"));
  const result = recordSelectedChat({
    ...options,
    clock: () => now,
    actions: [{ type: "restartGateway" }, { type: "send", text: "blocked" }],
  });
  await setImmediate();
  now += options.seconds * 1000 + 1;
  writeFileSync(join(options.root, "0"), "");
  const summary = await result;
  assert.equal(requests.length, 0);
  assert.deepEqual(summary.sentMessageIds, []);
  const missed = json(join(options.root, "action-failure.json"));
  assert.equal(missed.actionIndex, 1);
  assert.equal(missed.sendOutcome, "not-sent");
  assert.equal(missed.error, summary.actionError);
  assert.equal(existsSync(join(options.root, "1")), false);
});

test("a late restart keeps the failed click in an observation-only recording", async (t) => {
  const { options, requests, add } = nativeFixture(t);
  let now = startedAt;
  const run = recordSelectedChat({
    ...options,
    clock: () => now,
    actions: [{ type: "restartGateway" }, click],
  });
  await setImmediate();
  add(message(baseId, "pick", { reply_markup: keyboard("bmV3") }));
  now += options.seconds * 1000 + 1;
  writeFileSync(join(options.root, "0"), "");
  const summary = await run;
  assert.deepEqual(requests, []);
  assert.equal(summary.recordingComplete, true);
  assert.equal(summary.actionError, undefined);
  assert.deepEqual(
    summary.actions.map(({ actionType, status }) => [actionType, status]),
    [["click", "failed"]],
  );
  assert.equal(existsSync(join(options.root, "action-failure.json")), false);
});

for (const [phase, timeoutMs] of [
  ["late restart", 75],
  ["missing button", 75],
  ["simultaneous deadlines", 50],
  ["earlier button timeout", 25],
]) {
  test(`reply-gated scenario with a pending click at recording expiry, ${phase}`, async (t) => {
    const { options, requests, invoke, add } = nativeFixture(t);
    let now = startedAt;
    invoke(() => {
      add(message(baseId + 1, "answer"));
      return message(baseId, "question");
    });
    const run = recordSelectedChat({
      ...options,
      seconds: 0.1,
      clock: () => now,
      actions: [
        { type: "send", text: "question", awaitReply: { text: "answer" } },
        { type: "restartGateway" },
        { ...click, atMs: 50, timeoutMs },
      ],
    });
    await setImmediate();
    assert.equal(json(join(options.root, "0")).status, "completed");
    const late = phase === "late restart";
    const barrier = join(options.root, "1");
    if (!late) {
      writeFileSync(barrier, "");
    }
    now += 50;
    add(message(baseId + 2, "pick", late ? { reply_markup: keyboard("bmV3") } : {}));
    await setImmediate();
    if (timeoutMs < 50) {
      now += timeoutMs;
      add(message(baseId + 3, "no keyboard"));
      await setImmediate();
    }
    now = startedAt + 100;
    if (late) {
      writeFileSync(barrier, "");
    }
    add(message(baseId + 4, "pick", { reply_markup: keyboard("bmV3") }));
    const summary = await run;
    assert.deepEqual(
      requests.map((request) => request._),
      ["sendMessage"],
    );
    assert.deepEqual(summary.sentMessageIds, [baseId]);
    assert.equal(summary.recordingComplete, true);
    assert.deepEqual(json(options.outputPath), summary);
    if (timeoutMs < 50) {
      assert.equal(summary.actions.at(-1).actionType, "click");
      assert.equal(summary.actions.at(-1).status, "failed");
      assert.equal(summary.actionError, undefined);
      assert.equal(existsSync(join(options.root, "action-failure.json")), false);
      return;
    }
    assert.match(summary.actionError, /Scenario ended/u);
    const failure = json(join(options.root, "action-failure.json"));
    assert.equal(failure.actionIndex, 2);
    assert.equal(failure.actionType, "awaitReply");
    assert.equal(failure.error, summary.actionError);
    assert.equal(failure.sendOutcome, undefined);
    const { summarizeScenarioCompletion } = await import("./run-mock-sut-user-e2e.mjs");
    const restart = [{ type: "restartGateway", status: "completed" }];
    assert.deepEqual(summarizeScenarioCompletion(0, failure, restart), {
      exitCode: 1,
      completed: false,
    });
  });
}

test("cancelling a parent wait releases the recorder without a late send", async (t) => {
  const { options, requests, invoke } = nativeFixture(t);
  const stop = new AbortController();
  invoke(() => message(baseId, ""));
  const result = recordSelectedChat({
    ...options,
    seconds: 30,
    signal: stop.signal,
    actions: [{ type: "restartGateway" }, { type: "send", text: "blocked" }],
  });
  await setImmediate();
  stop.abort(new Error("parent stopped"));
  await assert.rejects(result, /parent stopped/u);
  writeFileSync(join(options.root, "0"), "");
  await setImmediate();
  assert.equal(requests.length, 0);
  assert.equal(options.client.listenerCount("update"), 0);
  assert.equal(options.client.listenerCount("close"), 0);
});

test("rejects parent actions before readiness or a first send without a barrier directory", async (t) => {
  for (const parent of [{ type: "restartGateway" }, { type: "patchConfig", patch: {} }]) {
    const { options, invoke, requests } = nativeFixture(t);
    invoke(() => message(6, ""));
    await assert.rejects(
      recordSelectedChat({
        ...options,
        barrierDir: undefined,
        actions: [{ type: "send", text: "never" }, parent],
      }),
      /barrier directory/u,
    );
    assert.equal(existsSync(options.readyPath), false);
    assert.equal(requests.length, 0);
    assert.equal(options.client.listenerCount("update"), 0);
  }
});

test("records a missing parent barrier without dispatch", async (t) => {
  const { options, requests, invoke } = nativeFixture(t);
  invoke(() => message(6, ""));
  const result = await recordSelectedChat({
    ...options,
    actions: [{ type: "restartGateway" }, { type: "send", text: "blocked" }],
  });
  assert.match(result.actionError, /parent action/u);
  assert.equal(requests.length, 0);
  const failure = json(join(options.root, "action-failure.json"));
  assert.equal(failure.actionIndex, 1);
  assert.equal(failure.sendOutcome, "not-sent");
});
const sourceDate = startedAt / 1000;
function burstPhoto(id, unique_id = "upload") {
  return message(id, "", {
    date: sourceDate,
    content: { _: "messagePhoto", photo: { sizes: [{ photo: { remote: { unique_id } } }] } },
  });
}
function burstReceipt() {
  return {
    chatId,
    text: "here",
    textDate: sourceDate,
    photoDate: sourceDate,
    photoIds: new Set(["upload"]),
  };
}

test("forwards only the published pair despite delayed SUT messages and confirms both origins", async (t) => {
  const { options, invoke, add, photo, requests } = nativeFixture(t);
  const image = { content: { _: "messagePhoto" } };
  invoke((request, n) => {
    if (n === 1) {
      add(message(5, "here"));
    }
    if (request._ === "forwardMessages") {
      const forwarded = (id) => message(id, "", { forward_info: { _: "messageForwardInfo" } });
      return { _: "messages", messages: [forwarded(baseId + 2), forwarded(baseId + 3)] };
    }
    return message(baseId + n + (n === 1 ? 0 : 1), "");
  });
  const result = await recordSelectedChat({
    ...options,
    actions: [
      { type: "send", text: "start" },
      { type: "forwardBurst", text: "here", photo },
      { type: "send", text: "later", replyToPrevious: true },
    ],
    postForwardSources: async ({ text, photo: path, signal }) => {
      assert.equal(text, "here");
      assert.equal(readFileSync(path, "utf8"), "local fixture");
      assert.equal(signal.aborted, false);
      add(
        message(6, "", { content: { _: "messagePhoto", caption: { _: "formattedText", text } } }),
      );
      add(message(7, "here", { chat_id: chatId + 1 }));
      add(message(8, "", image));
      add(message(9, "here"));
      add(message(10, "", { ...image, is_outgoing: true }));
      add(message(11, "", image));
      add(message(12, "here", { date: sourceDate }));
      add(burstPhoto(13, "different"));
      add(burstPhoto(14));
      return burstReceipt();
    },
  });
  assert.equal(result.actionError, undefined);
  assert.deepEqual(result.sentMessageIds, [baseId + 1, baseId + 2, baseId + 3, baseId + 4]);
  assert.deepEqual(requests[1], {
    _: "forwardMessages",
    chat_id: chatId,
    from_chat_id: chatId,
    topic_id: null,
    message_ids: [12, 14],
    options: {
      _: "messageSendOptions",
      disable_notification: true,
      from_background: false,
      scheduling_state: null,
    },
    send_copy: false,
    remove_caption: false,
  });
  assert.deepEqual(result.actions[1].sourceMessageIds, [12, 14]);
  assert.deepEqual(result.actions[1].messageIds, [baseId + 2, baseId + 3]);
  assert.equal(requests[2].reply_to.message_id, baseId + 3);
});

test("distinguishes missing forward sources from an uncertain receipt and keeps earlier ids", async (t) => {
  for (const phase of [
    "publish",
    "missing",
    "absent",
    "wrong-chat",
    "duplicate",
    "unknown",
    "ambiguous",
    "partial",
    "copy",
  ]) {
    const { options, invoke, add, photo, requests } = nativeFixture(t);
    invoke((request, n) => {
      if (n === 1) {
        return message(baseId, "");
      }
      add(message(14, "late"));
      return {
        _: "messages",
        messages: [message(baseId + 1, ""), phase === "partial" ? null : message(baseId + 2, "")],
      };
    });
    const result = await recordSelectedChat({
      ...options,
      actions: [
        { type: "send", text: "start" },
        { type: "forwardBurst", text: "here", photo },
        { type: "send", text: "never" },
      ],
      postForwardSources: async () => {
        if (phase === "publish") {
          throw new Error("publisher unavailable");
        }
        add(message(9, "here", { date: sourceDate }));
        if (phase === "ambiguous") {
          add(message(10, "here", { date: sourceDate }));
        }
        if (phase !== "missing") {
          add(burstPhoto(phase === "duplicate" ? 9 : 11, phase === "unknown" ? "late" : "upload"));
        }
        if (phase === "absent") {
          return undefined;
        }
        return {
          ...burstReceipt(),
          chatId: phase === "wrong-chat" ? chatId + 1 : chatId,
        };
      },
    });
    const sent = ["partial", "copy"].includes(phase);
    assert.equal(requests.length, sent ? 2 : 1);
    assert.deepEqual(result.sentMessageIds, [baseId]);
    assert.equal(result.actions[1].sendOutcome, sent ? "unknown" : "not-sent");
    assert.equal(result.actions[1].actionType, "forwardBurst");
    if (sent) {
      assert.equal(result.sutRevisionTexts.at(-1), "late");
    }
    assert.equal(options.client.listenerCount("update"), 0);
    assert.equal(json(join(options.root, "action-failure.json")).error, result.actionError);
  }
});
