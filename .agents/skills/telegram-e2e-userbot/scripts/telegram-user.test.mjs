import assert from "node:assert/strict";
import { EventEmitter, on } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runTelegramUserCommand } from "./telegram-user-command.mjs";
import { resolveTelegramChat, telegramRequest, telegramStatus } from "./telegram-user.mjs";

function fixture(t, active = ["fixture", "second"]) {
  const root = mkdtempSync(join(tmpdir(), "telegram-user-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "config.local.json");
  const config = {
    apiId: 101,
    apiHash: "synthetic",
    databaseEncryptionKey: Buffer.alloc(32, 127).toString("base64"),
    testerUserId: 43,
    testDc: true,
    sutId: 42,
    untouched: true,
  };
  const save = (overrides = {}) =>
    writeFileSync(path, JSON.stringify({ ...config, ...overrides }), { mode: 0o600 });
  save();
  const env = { TELEGRAM_USER_DRIVER_STATE_DIR: root };
  const calls = [];
  const client = {
    signal: new AbortController().signal,
    closed: 0,
    returned: 0,
    auth: "authorizationStateReady",
    iterUpdates() {
      const queue = ["authorizationStateWaitTdlibParameters", client.auth];
      return {
        async next() {
          if (!queue.length) {
            return { done: true };
          }
          return {
            done: false,
            value: { _: "updateAuthorizationState", authorization_state: { _: queue.shift() } },
          };
        },
        async return() {
          client.returned++;
          return { done: true };
        },
      };
    },
    async invoke(request) {
      calls.push(request);
      switch (request._) {
        case "getOption":
          return { _: "optionValueString", value: "1.8.71" };
        case "setTdlibParameters":
          return { _: "ok" };
        case "getMe":
          return {
            _: "user",
            id: 43,
            first_name: "Example",
            last_name: "Tester",
            usernames:
              active === null
                ? null
                : { _: "usernames", active_usernames: active, disabled_usernames: ["disabled"] },
            type: { _: "userTypeRegular" },
          };
        case "getChat":
        case "searchPublicChat":
          return { _: "chat", id: 42, type: { _: "chatTypePrivate", user_id: 42 } };
        default:
          throw new Error("Unexpected TDLib operation");
      }
    },
    async close() {
      this.closed++;
    },
  };
  const run = (...args) => runTelegramUserCommand(args, { env, open: () => client });
  return { client, config, env, calls, path, save, run };
}

test("the tester must be a person before status, chat selection or a send", async (t) => {
  for (const args of [
    ["status", "--require-chat", "42"],
    ["resolve-chat", "--chat", "42"],
  ]) {
    const { run, client, calls, path } = fixture(t);
    const data = readFileSync(path, "utf8");
    const invoke = client.invoke.bind(client);
    client.invoke = (q) =>
      q._ === "getMe" ? { _: "user", id: 43, type: { _: "userTypeBot" } } : invoke(q);
    await assert.rejects(run(...args), /saved identity/u);
    assert.equal(
      calls.some((q) => q._ === "getChat"),
      false,
    );
    assert.equal(client.closed, 1);
    assert.equal(readFileSync(path, "utf8"), data);
  }
});

test("restores the tester database once and keeps the public status contract", async (t) => {
  const { config, client, path, run, calls, env } = fixture(t);
  const status = await run("status", "--json", "--require-chat", "42");
  assert.deepEqual(status, {
    ok: true,
    authorized: true,
    testDc: true,
    tdlibVersion: "1.8.71",
    testerGroupWriteAccess: null,
    chatId: 42,
    user: { id: 43, firstName: "Example", lastName: "Tester", username: "fixture", isBot: false },
  });
  assert.deepEqual(
    calls.map((r) => r._),
    ["getOption", "setTdlibParameters", "getMe", "getChat"],
  );
  assert.equal(calls[1].database_encryption_key, config.databaseEncryptionKey);
  assert.equal(calls[1].database_directory, join(env.TELEGRAM_USER_DRIVER_STATE_DIR, "db"));
  assert.equal(calls[1].files_directory, join(env.TELEGRAM_USER_DRIVER_STATE_DIR, "files"));
  assert.equal(calls[1].use_secret_chats, false);
  assert.equal(client.closed, 1);
  assert.equal(client.returned, 1);
  const stored = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(stored.testerUsername, "fixture");
  assert.equal(stored.untouched, true);
  assert.equal(stored.databaseEncryptionKey, config.databaseEncryptionKey);
});

test("does not expose inactive usernames when the tester has no primary name", async (t) => {
  for (const active of [null, []]) {
    const { run, path } = fixture(t, active);
    assert.equal((await run("status", "--json")).user.username, null);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).testerUsername, "");
  }
});

test("rejects broken or wrong-account state before it can be rewritten", async (t) => {
  for (const [change, message] of [
    [{ testDc: false }, /Test Server/u],
    [{ testerUserId: 88 }, /identity/u],
    [{ databaseEncryptionKey: "invalid" }, /database key/u],
    [{ apiHash: "" }, /configuration/u],
  ]) {
    const { save, path, run, calls } = fixture(t);
    save(change);
    const before = readFileSync(path);
    await assert.rejects(run("status", "--json"), message);
    assert.deepEqual(readFileSync(path), before);
    assert.equal(calls.length, change.testerUserId ? 3 : 0);
  }
});

test("preserves negative group ids supplied as separate doctor arguments", async (t) => {
  for (const name of ["--chat", "--check-chat", "--require-chat"]) {
    const { run, calls } = fixture(t);
    await run(name === "--chat" ? "resolve-chat" : "status", name, "-10042", "--json");
    assert.equal(calls.find((call) => call._ === "getChat").chat_id, -10042);
  }
});

test("a logged-out lease cannot prompt, declare readiness or send", async (t) => {
  const { client, run, calls } = fixture(t);
  client.auth = "authorizationStateWaitPhoneNumber";
  assert.deepEqual(await run("status", "--json"), {
    ok: false,
    authorized: false,
    next: "login --qr",
  });
  assert.equal(client.closed, 1);
  assert.equal(client.returned, 1);
  assert.deepEqual(
    calls.map((r) => r._),
    ["getOption", "setTdlibParameters"],
  );
});

test("startup timeout closes the client and detaches its authorization stream", async (t) => {
  const { client, run } = fixture(t);
  client.invoke = () => new Promise(() => {});
  await assert.rejects(run("status", "--timeout-ms", "25"), /timed out/u);
  assert.equal(client.closed, 1);
  assert.equal(client.returned, 1);
});

test("resolve-chat uses the remaining startup budget for chat lookup", async (t) => {
  const { client, run, calls } = fixture(t);
  const invoke = client.invoke.bind(client);
  client.invoke = async (request) => {
    const response = await invoke(request);
    if (request._ === "getChat") {
      await delay(200);
    }
    return response;
  };
  await assert.rejects(
    run("resolve-chat", "--chat", "@fixture", "--timeout-ms", "50"),
    /timed out/u,
  );
  assert.equal(calls.at(-1)._, "getChat");
  assert.equal(client.closed, 1);
  assert.equal(client.returned, 1);
});

test("resolve-chat keeps string chat ids and TDLib wire discriminators for the doctor", async (t) => {
  const { calls, run } = fixture(t);
  assert.deepEqual(await run("resolve-chat", "--chat", "@fixture", "--json"), {
    ok: true,
    chatId: "42",
    type: { "@type": "chatTypePrivate", user_id: 42 },
    isForum: false,
  });
  assert.deepEqual(calls.at(-2), { _: "searchPublicChat", username: "fixture" });
  assert.equal(calls.at(-1).chat_id, 42);
});

const fail = (code, message) => {
  throw Object.assign(new Error(message), { code });
};
test("the ordinary missing-chat path refreshes the main list exactly once", async () => {
  const seen = [];
  const id = await resolveTelegramChat(async (request, timeout) => {
    seen.push([request._, timeout]);
    if (seen.length === 1) {
      fail(400, "Chat not found");
    }
    if (seen.length === 2) {
      assert.deepEqual(request.chat_list, { _: "chatListMain" });
      fail(404, "end");
    }
    return { id: -7 };
  }, "-7");
  assert.equal(id, -7);
  assert.deepEqual(seen, [
    ["getChat", 10000],
    ["loadChats", 30000],
    ["getChat", 10000],
  ]);
});

test("credential lookup exhausts real pages on both lists before reporting a missing group", async () => {
  for (const found of [true, false]) {
    const seen = [];
    let page = 0;
    const result = resolveTelegramChat(
      async (request) => {
        if (request._ === "getChat") {
          if (page === 4 && found) {
            return { id: -9 };
          }
          fail(400, "Chat not found");
        }
        assert.equal(request._, "loadChats");
        assert.equal(request.limit, 100);
        seen.push(request.chat_list._);
        page++;
        if (page === 3 || page === 5) {
          fail(404, "end of list");
        }
        return { _: "ok" };
      },
      "-9",
      true,
    );
    if (found) {
      assert.equal(await result, -9);
    } else {
      await assert.rejects(result, /\[credential_state_missing_group\]/u);
    }
    assert.deepEqual(seen, [
      "chatListMain",
      "chatListMain",
      "chatListMain",
      "chatListArchive",
      ...(found ? [] : ["chatListArchive"]),
    ]);
  }
});

test("never mislabels TDLib errors or expiration as a missing test group", async () => {
  for (const [code, message] of [
    [400, "Bad parameter"],
    [404, "Chat not found"],
    [429, "Wait"],
  ]) {
    let calls = 0;
    await assert.rejects(
      resolveTelegramChat(
        async () => {
          calls++;
          fail(code, message);
        },
        "-7",
        true,
      ),
      (error) => error.code === code && error.message === message,
    );
    assert.equal(calls, 1);
  }
  let invoked = false;
  const request = telegramRequest(
    {
      invoke() {
        invoked = true;
      },
    },
    new AbortController().signal,
    performance.now() - 1,
  );
  await assert.rejects(resolveTelegramChat(request, "-7", true), /timed out/u);
  assert.equal(invoked, false);
});

test("group writes require active membership and text access, without a probe send", async (t) => {
  const { path, config } = fixture(t);
  for (const [kind, member, expected] of [
    ["chatTypePrivate", "chatMemberStatusMember", false],
    ["chatTypeSupergroup", "chatMemberStatusMember", true],
    ["chatTypeSupergroup", "chatMemberStatusBanned", null],
    ["chatTypeSupergroup", "chatMemberStatusRestricted", null],
    ["chatTypeBasicGroup", "chatMemberStatusAdministrator", null],
  ]) {
    const run = telegramStatus(
      async (request) => {
        switch (request._) {
          case "getMe":
            return { id: 43 };
          case "getChat":
            return {
              id: -10,
              type: { _: kind, supergroup_id: 9, basic_group_id: 7 },
              permissions: { can_send_basic_messages: false },
            };
          case "getChatMember":
            return {
              status: {
                _: member,
                is_member: true,
                permissions: { can_send_basic_messages: false },
              },
            };
          case "getSupergroupFullInfo":
            return { unrestrict_boost_count: 2, my_boost_count: 2 };
          case "getBasicGroup":
            return { is_active: false };
          default:
            throw new Error("Unexpected probe");
        }
      },
      { configPath: path, config, parameters: { use_test_dc: true } },
      "1.8.71",
      { checkChat: "-10" },
    );
    if (expected === null) {
      await assert.rejects(run, /group access failed/u);
    } else {
      assert.equal((await run).testerGroupWriteAccess, expected);
    }
  }
});

function deliveryFixture(t, dispatch) {
  const f = fixture(t);
  const events = new EventEmitter();
  const iterUpdates = f.client.iterUpdates.bind(f.client);
  const invoke = f.client.invoke.bind(f.client);
  let first = true;
  Object.assign(f.client, {
    isClosed: () => false,
    on: events.on.bind(events),
    off: events.off.bind(events),
    iterUpdates() {
      if (first) {
        first = false;
        return iterUpdates();
      }
      const stream = on(events, "update", { close: ["close"] });
      return {
        async next() {
          const { value, done } = await stream.next();
          return { value: value?.[0], done };
        },
        return: () => stream.return(),
      };
    },
    async invoke(request) {
      if (!["sendMessage", "sendMessageAlbum"].includes(request._)) {
        return invoke(request);
      }
      f.calls.push(request);
      return dispatch(request, (update) => events.emit("update", update));
    },
  });
  f.save({ defaultChatId: "42", sutUsername: "@target" });
  const root = f.env.TELEGRAM_USER_DRIVER_STATE_DIR;
  t.after(() => {
    assert.equal(events.listenerCount("update"), 0);
    assert.equal(events.listenerCount("close"), 0);
  });
  return {
    ...f,
    root,
    emit: (value) => events.emit("update", value),
    output: join(root, "results", "result.json"),
  };
}

function delivered(id, text, sender = 42, reply = 10) {
  return {
    _: "message",
    id,
    chat_id: 42,
    sender_id: { _: "messageSenderUser", user_id: sender },
    reply_to: reply ? { _: "messageReplyToMessage", chat_id: 42, message_id: reply } : null,
    content: { _: "messageText", text: { _: "formattedText", text, entities: [] } },
  };
}

test("pre-send expands the template once and publishes the settled message", async (t) => {
  const { run, output, client } = deliveryFixture(t, (query, emit) => {
    const { text } = query.input_message_content.text;
    assert.match(text, /^start target USER-E2E-\d+$/u);
    emit({
      _: "updateMessageSendSucceeded",
      old_message_id: 3,
      message: delivered(10, text, 43, null),
    });
    return { ...delivered(3, text, 43, null), sending_state: { _: "messageSendingStatePending" } };
  });
  const result = await run(
    "send",
    "--text",
    "start {sut} {run}",
    "--chat",
    "42",
    "--output",
    output,
  );
  assert.equal(result.ok, true);
  assert.equal(result.sent.messageId, 10);
  assert.equal(result.sent.raw.content["@type"], "messageText");
  assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), result);
  assert.equal(client.closed, 1);
});

test("probe keeps an early reply through confirmation and binds sender, chat, request and every expectation", async (t) => {
  const { run, output } = deliveryFixture(t, (_, emit) => {
    const ok = delivered(16, "alpha beta");
    emit({
      _: "updateUser",
      user: { _: "user", id: 42, usernames: { _: "usernames", active_usernames: ["target"] } },
    });
    for (const message of [
      { ...ok, chat_id: 17 },
      { ...ok, id: 9 },
      delivered(11, "alpha beta", 99),
      delivered(12, "alpha beta", 42, 8),
      delivered(13, "alpha"),
      { ...ok, id: 14, reply_to: { ...ok.reply_to, chat_id: 90 } },
      delivered(15, "beta"),
      ok,
    ]) {
      emit({ _: "updateNewMessage", message });
    }
    emit({
      _: "updateMessageSendSucceeded",
      old_message_id: 1,
      message: delivered(10, "question", 43, null),
    });
    return {
      ...delivered(1, "pending", 43, null),
      sending_state: { _: "messageSendingStatePending" },
    };
  });
  const result = await run(
    "probe",
    "--text",
    "question",
    "--expect",
    "alpha",
    "--expect",
    "beta",
    "--timeout-ms",
    "500",
    "--output",
    output,
  );
  assert.equal(result.ok, true);
  assert.equal(result.chatId, 42);
  assert.equal(result.sent.messageId, 10);
  assert.deepEqual(result.sentMessages, [result.sent]);
  assert.equal(result.reply.messageId, 16);
  assert.equal(result.reply.replyToMessageId, 10);
  assert.equal(result.reply.senderUsername, "target");
  assert.equal(result.observedCount, 7);
  assert.deepEqual(result.observed, []);
  assert.match(result.run, /^USER-E2E-\d+$/u);
  assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), result);
});

test("probe uses the active username TDLib supplied during setup even without later user updates", async (t) => {
  const { run, client, emit } = deliveryFixture(t, (_, send) => {
    send({ _: "updateNewMessage", message: delivered(11, "reply") });
    return delivered(10, "question", 43, null);
  });
  const invoke = client.invoke.bind(client);
  client.invoke = (request) => {
    if (request._ === "getMe") {
      emit({
        _: "updateUser",
        user: { id: 42, usernames: { active_usernames: ["renamed", "alias"] } },
      });
    }
    return invoke(request);
  };
  const result = await run("probe", "--text", "question", "--timeout-ms", "500");
  assert.equal(result.reply.senderUsername, "renamed");
});

test("any-SUT-reply relaxes only the reply requirement", async (t) => {
  const { run } = deliveryFixture(t, (_, emit) => {
    for (const sender of [99, 42]) {
      emit({ _: "updateNewMessage", message: delivered(sender, "answer", sender, null) });
    }
    return delivered(10, "question", 43, null);
  });
  const result = await run("probe", "--text", "question", "--any-sut-reply", "--timeout-ms", "300");
  assert.equal(result.reply.senderId, 42);
  assert.equal(result.reply.replyToMessageId, null);
  assert.equal(result.observedCount, 2);
});

test("a probe miss returns a bounded diagnostic and closes all subscriptions", async (t) => {
  const { run, client, output } = deliveryFixture(t, (_, emit) => {
    for (let id = 11; id <= 23; id++) {
      emit({ _: "updateNewMessage", message: delivered(id, "unrelated") });
    }
    return delivered(10, "question", 43, null);
  });
  const result = await run(
    "probe",
    "--text",
    "question",
    "--expect",
    "must match",
    "--timeout-ms",
    "75",
    "--output",
    output,
  );
  assert.equal(result.ok, false);
  assert.equal(result.reply, null);
  assert.equal(result.observedCount, 13);
  assert.equal(result.observed.length, 10);
  assert.equal(result.observed[0].messageId, 14);
  assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), result);
  assert.equal(client.closed, 1);
});

test("direct text and album recordings keep the non-scenario receipt shape", async (t) => {
  for (const album of [false, true]) {
    const { run, root, output } = deliveryFixture(t, (query, emit) => {
      const first = delivered(10, "hello target", 43, null);
      emit({ _: "updateNewMessage", message: delivered(13, "reply") });
      if (album) {
        assert.equal(query._, "sendMessageAlbum");
        assert.equal(query.input_message_contents[0].caption.text, "hello target");
        return { _: "messages", messages: [first, delivered(11, "", 43, null)] };
      }
      assert.equal(query.input_message_content.text.text, "hello target");
      return first;
    });
    const args = album
      ? [
          "--send-photo",
          join(root, "one"),
          "--send-photo",
          join(root, "two"),
          "--send-caption",
          "hello {sut}",
        ]
      : ["--send", "hello {sut}"];
    if (album) {
      for (const name of ["one", "two"]) {
        writeFileSync(join(root, name), "fixture");
      }
    }
    const result = await run(
      "record",
      ...args,
      "--seconds",
      "0.04",
      "--record",
      join(root, "events"),
      "--output",
      output,
    );
    assert.equal(result.recordingComplete, true);
    assert.deepEqual(
      result.sentAction,
      album
        ? { type: "photoAlbum", count: 2, messageIds: [10, 11] }
        : { type: "text", messageId: 10 },
    );
    assert.deepEqual(result.actions, []);
    assert.deepEqual(result.sutRevisionTexts, ["reply"]);
    assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), result);
  }
});

test("ambiguous or invalid turns fail before opening the account or publishing evidence", async (t) => {
  const { run, root, output, client, calls } = deliveryFixture(t, () =>
    assert.fail("invalid turn dispatched"),
  );
  const record = join(root, "events");
  const photo = join(root, "fixture");
  writeFileSync(photo, "fixture");
  for (const args of [
    ["--send", " "],
    ["--send", "text", "--send-caption", "caption"],
    ["--send", "", "--send-photo", photo],
    ["--scenario", "", "--send", "text"],
    Array.from({ length: 11 }, () => ["--send-photo", photo]).flat(),
  ]) {
    await assert.rejects(
      run("record", ...args, "--record", record, "--output", output, "--seconds", "0.001"),
      /Recording requires/u,
    );
  }
  assert.equal(client.closed, 0);
  assert.deepEqual(calls, []);
  assert.equal(existsSync(record), false);
  assert.equal(existsSync(output), false);
});

test("failed or cancelled sends never publish a successful receipt", async (t) => {
  for (const mode of ["failed", "cancelled", "wrong tester"]) {
    const cancel = new AbortController();
    const { run, output, client, calls, save } = deliveryFixture(t, () => {
      if (mode === "cancelled") {
        cancel.abort(new Error("lease expired"));
      }
      return {
        ...delivered(10, "question", 43, null),
        sending_state: { _: "messageSendingStateFailed", error: { code: 406, message: "hidden" } },
      };
    });
    client.signal = cancel.signal;
    if (mode === "wrong tester") {
      save({ testerUserId: 99, defaultChatId: "42" });
    }
    await assert.rejects(
      run("probe", "--text", "question", "--output", output),
      mode === "failed"
        ? /^Error: Telegram message send failed$/u
        : mode === "cancelled"
          ? /lease expired/u
          : /saved identity/u,
    );
    assert.equal(
      calls.filter((call) => call._ === "sendMessage").length,
      mode === "wrong tester" ? 0 : 1,
    );
    assert.equal(existsSync(output), false);
    assert.equal(client.closed, 1);
  }
});
