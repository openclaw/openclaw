import assert from "node:assert/strict";
import { EventEmitter, on } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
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
  const env = { TELEGRAM_E2E_STATE_DIR: root, TELEGRAM_USER_DRIVER_STATE_DIR: root };
  const calls = [];
  const client = {
    signal: new AbortController().signal,
    closed: 0,
    returned: 0,
    auth: "authorizationStateReady",
    iterUpdates() {
      const queue = ["authorizationStateWaitTdlibParameters", client.auth].flat();
      return {
        async next() {
          if (!queue.length) {
            return { done: true };
          }
          const state = queue.shift();
          return {
            done: false,
            value: {
              _: "updateAuthorizationState",
              authorization_state: typeof state === "string" ? { _: state } : state,
            },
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
        case "requestQrCodeAuthentication":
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
          return {
            _: "chat",
            id: request.chat_id,
            type: { _: "chatTypePrivate", user_id: request.chat_id },
          };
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

test("doctor and the worker use the same saved or explicit local TDLib path", async (t) => {
  for (const explicit of [false, true]) {
    const { env, save, client } = fixture(t);
    const home = env.TELEGRAM_E2E_STATE_DIR;
    env.HOME = home;
    const library = join(home, explicit ? "selected.so" : "saved.so");
    writeFileSync(join(home, "saved.so"), "");
    if (explicit) {
      writeFileSync(library, "");
      env.TELEGRAM_USER_DRIVER_TDLIB_PATH = "~/selected.so";
    }
    save({ tdlibPath: "~/saved.so", defaultChatId: -71, sutUsername: "@robot" });
    const doctor = await runTelegramUserCommand(["doctor", "--json"], {
      env,
      probeRuntime: (path) => ({ path, version: "1.8.71" }),
    });
    assert.equal(doctor.tdjson, library);
    await runTelegramUserCommand(["status"], {
      env,
      open: (options) => {
        assert.equal(options.library, library);
        return client;
      },
    });
  }
});

test("doctor inspects the pinned runtime without opening a client or echoing configuration", async (t) => {
  const { env, save, path } = fixture(t);
  save({ defaultChatId: -77, sutUsername: "@robot", testerUsername: "tester" });
  const before = readFileSync(path, "utf8");
  const output = join(env.TELEGRAM_USER_DRIVER_STATE_DIR, "health.json");
  const check = (probeRuntime) =>
    runTelegramUserCommand(["doctor", "--json", "--output", output], {
      env,
      open: () => assert.fail("unexpected client"),
      probeRuntime,
    });
  const ok = await check(() => ({ path: process.execPath, version: "1.8.71" }));
  assert.equal(ok.ok, true);
  assert.equal(ok.tdjson, process.execPath);
  assert.equal(ok.testerUsername, "tester");
  assert.equal(ok.testDc, true);
  assert.deepEqual(ok, JSON.parse(readFileSync(output, "utf8")));
  const failure = await check(() => {
    throw new Error("synthetic");
  });
  assert.equal(failure.ok, false);
  assert.match(failure.next, /npm ci/u);
  assert.doesNotMatch(JSON.stringify([ok, failure]), /synthetic|databaseEncryptionKey/u);
  assert.equal(readFileSync(path, "utf8"), before);
  rmSync(path);
  const missing = await check(() => ({ path: process.execPath, version: "1.8.71" }));
  assert.equal(missing.ok, false);
  assert.equal(missing.hasApiId, false);
});

test("chats preserves the main order and includes a configured chat only once", async (t) => {
  for (const id of ["-77", "42", "-900"]) {
    const { client, run, save } = fixture(t);
    save({ defaultChatId: id });
    const invoke = client.invoke.bind(client);
    client.invoke = async (q) => {
      if (q._ === "getChats") {
        assert.deepEqual(q, { _: "getChats", chat_list: { _: "chatListMain" }, limit: 50 });
        return { chat_ids: [42] };
      }
      if (q._ === "getChat") {
        if (q.chat_id === -900) {
          throw Object.assign(new Error("Chat not found"), { code: 400 });
        }
        return {
          id: q.chat_id,
          title: "Example",
          type: { _: "chatTypeSupergroup" },
          unread_count: 4,
        };
      }
      return invoke(q);
    };
    const result = await run("chats", "--json");
    assert.equal(result.configuredChat, id);
    assert.deepEqual(
      result.chats.map((c) => [c.id, c.source]),
      id === "-77"
        ? [
            [42, "main"],
            [-77, "configured"],
          ]
        : [[42, "main"]],
    );
    assert.equal(result.chats[0].type, "chatTypeSupergroup");
    assert.equal(result.chats[0].unreadCount, 4);
    assert.equal(client.closed, 1);
  }
});

test("transcript binds the leased user and preserves TDLib order, native entities and output", async (t) => {
  const { client, run, env } = fixture(t);
  const output = join(env.TELEGRAM_USER_DRIVER_STATE_DIR, "history.json");
  const invoke = client.invoke.bind(client);
  const latest = delivered(83, "hello");
  latest.content.text.entities = [
    { _: "textEntity", offset: 0, length: 5, type: { _: "textEntityTypeCode" } },
  ];
  client.invoke = async (q) => {
    if (q._ === "getChatHistory") {
      assert.deepEqual(q, {
        _: "getChatHistory",
        chat_id: 42,
        from_message_id: 0,
        offset: 0,
        limit: 20,
        only_local: false,
      });
      return { messages: [latest, delivered(82, "prior")] };
    }
    return invoke(q);
  };
  const result = await run("transcript", "--chat", "42", "--output", output);
  assert.deepEqual(result, JSON.parse(readFileSync(output, "utf8")));
  assert.deepEqual(
    result.messages.map((m) => m.messageId),
    [83, 82],
  );
  assert.equal(result.messages[0].raw["@type"], "message");
  assert.equal(result.messages[0].entities[0].type["@type"], "textEntityTypeCode");
  assert.equal(client.closed, 1);
  await assert.rejects(run("transcript", "--limit", "101"), /limit/u);
  await assert.rejects(run("chats", "--limit", "0"), /limit/u);
});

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

test("QR repair requires an explicit interactive owner action", async (t) => {
  const { env, run, client, save, calls } = fixture(t);
  await assert.rejects(run("login"), /login --qr/u);
  const repair = () =>
    runTelegramUserCommand(["login", "--qr"], {
      env,
      open: () => client,
      diagnostics: { isTTY: false },
    });
  await assert.rejects(repair(), /interactive/u);
  save({ testerUserId: undefined });
  await assert.rejects(repair(), /existing Test Server tester/u);
  save({ testDc: false });
  await assert.rejects(repair(), /Test Server/u);
  assert.deepEqual(calls, []);
});

test(
  "only the owner sees refreshed QR codes and the tester must still match",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    const { env, run, client, save, path, calls } = fixture(t);
    const dir = env.TELEGRAM_USER_DRIVER_STATE_DIR;
    env.PATH = dir;
    env.TELEGRAM_USER_DRIVER_API_HASH = "synthetic";
    let display = "";
    const diagnostics = {
      isTTY: true,
      write: (text) => {
        display += text;
      },
    };
    const login = (input, signal) =>
      runTelegramUserCommand(["login", "--qr", "--json"], {
        env,
        open: () => client,
        diagnostics,
        input,
        signal,
      });
    await assert.rejects(login(), /qrencode/u);
    writeFileSync(
      join(dir, "qrencode"),
      [
        "#!/bin/sh",
        'test "$*" = "-t UTF8" || exit 3',
        'test -z "$TELEGRAM_USER_DRIVER_API_HASH" || exit 4',
        "read -r link || :",
        'case "$link" in tg://login?token=one|tg://login?token=two) echo rendered;; *) exit 5;; esac',
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    const first = {
      _: "authorizationStateWaitOtherDeviceConfirmation",
      link: "tg://login?token=one",
    };
    client.auth = first;
    assert.equal((await run("status")).authorized, false);
    assert.equal(display, "");
    client.auth = [
      "authorizationStateWaitPhoneNumber",
      first,
      first,
      { ...first, link: "tg://login?token=two" },
      "authorizationStateReady",
    ];
    const result = await login();
    assert.equal(result.ok, true);
    assert.equal(result.user.id, 43);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).testerUsername, "fixture");
    assert.equal(display.match(/rendered/gu)?.length, 2);
    assert.doesNotMatch(display + JSON.stringify(result) + readFileSync(path, "utf8"), /tg:\/\//u);
    assert.deepEqual(
      calls.filter((c) => c._ === "requestQrCodeAuthentication"),
      [{ _: "requestQrCodeAuthentication", other_user_ids: [] }],
    );
    save({ testerUserId: 79 });
    const saved = readFileSync(path);
    client.auth = "authorizationStateReady";
    await assert.rejects(login(), /identity/u);
    client.auth = "authorizationStateWaitPassword";
    assert.equal((await run("status")).authorized, false);
    await assert.rejects(login(new PassThrough()), /interactive/u);
    assert.deepEqual(readFileSync(path), saved);
    const sample = "  private fixture Ω  ";
    let submitted = 0;
    let rejected = false;
    const invoke = client.invoke.bind(client);
    client.invoke = async (request) => {
      if (request._ !== "checkAuthenticationPassword") {
        return await invoke(request);
      }
      submitted++;
      assert.equal(request.password, sample);
      if (rejected) {
        throw new Error("Rejected " + sample);
      }
      return { _: "ok" };
    };
    const type = async (line, cancel) => {
      const input = new PassThrough();
      input.isTTY = true;
      const state = [];
      const controller = new AbortController();
      input.setRawMode = (enabled) => {
        state.push(enabled);
        input.isRaw = enabled;
        if (enabled) {
          setImmediate().then(() => {
            if (cancel) {
              controller.abort(new Error("owner cancelled"));
            } else if (line === undefined) {
              input.end();
            } else {
              input.write(line);
            }
          });
        }
        return input;
      };
      try {
        return await login(input, controller.signal);
      } finally {
        assert.deepEqual(state, [true, false]);
        assert.equal(input.listenerCount("data"), 0);
      }
    };
    client.auth = [
      "authorizationStateWaitPhoneNumber",
      first,
      "authorizationStateWaitPassword",
      "authorizationStateReady",
    ];
    await assert.rejects(type(sample + "\r"), /identity/u);
    assert.deepEqual(readFileSync(path), saved);
    client.auth = ["authorizationStateWaitPassword", "authorizationStateReady"];
    await assert.rejects(type("\x03"), /cancel/u);
    await assert.rejects(type(undefined), /cancel/u);
    await assert.rejects(type("", true), /owner cancelled/u);
    assert.equal(submitted, 1);
    rejected = true;
    await assert.rejects(type(sample + "\r"), (error) => {
      assert.doesNotMatch(String(error), /private fixture/u);
      return /password/u.test(error.message);
    });
    assert.deepEqual(readFileSync(path), saved);
    rejected = false;
    save();
    const restored = await type(sample + "\r");
    assert.equal(restored.user.id, 43);
    assert.equal(submitted, 3);
    assert.doesNotMatch(
      display + JSON.stringify(restored) + readFileSync(path, "utf8"),
      /private fixture|tg:\/\//u,
    );
    assert.equal(client.closed, 11);
    assert.equal(client.returned, client.closed);
  },
);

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
  const invoke = f.client.invoke.bind(f.client);
  Object.assign(f.client, {
    isClosed: () => false,
    on: events.on.bind(events),
    off: events.off.bind(events),
    iterUpdates() {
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
      // Both the authorization and reply iterators see the same TDLib update stream.
      if (request._ === "getOption" || request._ === "setTdlibParameters") {
        events.emit("update", {
          _: "updateAuthorizationState",
          authorization_state: {
            _:
              request._ === "getOption"
                ? "authorizationStateWaitTdlibParameters"
                : "authorizationStateReady",
          },
        });
      }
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

test("implicit sends honor the restored lease group after all explicit chat settings", async (t) => {
  for (const [args, count, expected] of [
    [[], 0, -71],
    [[], 1, -72],
    [[], 2, -73],
    [[], 3, -74],
    [[], 4, -75],
    [["--chat", "-76"], 4, -76],
  ]) {
    const f = deliveryFixture(t, (q) => ({
      ...delivered(201, "seed", 43, null),
      chat_id: q.chat_id,
    }));
    f.save(count ? { defaultChatId: "-72" } : {});
    const state = mkdtempSync(join(f.root, "state-"));
    f.env.TELEGRAM_E2E_STATE_DIR = state;
    writeFileSync(join(state, "credentials.local.json"), JSON.stringify({ groupId: "-71" }));
    if (count >= 2) {
      f.env.OPENCLAW_QA_TELEGRAM_GROUP_ID = "-73";
    }
    if (count >= 3) {
      f.env.TELEGRAM_E2E_GROUP_ID = "-74";
    }
    if (count >= 4) {
      f.env.TELEGRAM_USER_DRIVER_CHAT_ID = "-75";
    }
    await f.run("send", "--text", "seed", ...args);
    assert.deepEqual(
      f.calls.filter((q) => q._ === "getChat" || q._ === "sendMessage").map((q) => q.chat_id),
      [expected, expected],
    );
  }
  const missing = deliveryFixture(t, () => assert.fail("unexpected send"));
  missing.save();
  await assert.rejects(missing.run("send", "--text", "seed"), /Missing chat/u);
  assert.equal(
    missing.calls.some((q) => q._ === "sendMessage"),
    false,
  );
});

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

test("direct photo albums preserve the caption and ordered sent IDs for the selected topic", async (t) => {
  const { run, root } = deliveryFixture(t, (q) => {
    assert.equal(q._, "sendMessageAlbum");
    assert.deepEqual(q.topic_id, { _: "messageTopicForum", forum_topic_id: 12 });
    assert.deepEqual(
      q.input_message_contents.map((m) => m.caption.text),
      ["literal {sut}", ""],
    );
    return {
      _: "messages",
      messages: [201, 202].map((id) =>
        Object.assign(delivered(id, "", 43, null), { topic_id: q.topic_id }),
      ),
    };
  });
  const file = join(root, "sample.jpg");
  writeFileSync(file, "sample");
  const result = await run(
    "send",
    "--photo",
    file,
    "--photo",
    file,
    "--caption",
    "literal {sut}",
    "--forum-topic-id",
    "12",
  );
  assert.deepEqual(result.sentMessageIds, [201, 202]);
  assert.deepEqual(
    result.sent.map((m) => m.messageId),
    [201, 202],
  );
  await assert.rejects(run("send", "--photo", file, "--text", "invalid"), /photo/u);
  await assert.rejects(
    run("send", "--text", "invalid", "--forum-topic-id", "4", "--thread-id", "12"),
    /thread/u,
  );
});

test("photo probe expands the caption and matches a reply inside the thread", async (t) => {
  const { run, root } = deliveryFixture(t, (q, emit) => {
    assert.deepEqual(q.topic_id, { _: "messageTopicThread", message_thread_id: 4 });
    assert.equal(q.input_message_content.caption.text, "target");
    emit({
      _: "updateNewMessage",
      message: {
        ...delivered(11, "done"),
        topic_id: { _: "messageTopicThread", message_thread_id: 3 },
      },
    });
    emit({ _: "updateNewMessage", message: { ...delivered(12, "done"), topic_id: q.topic_id } });
    return { ...delivered(10, "", 43, null), topic_id: q.topic_id };
  });
  const file = join(root, "test.png");
  writeFileSync(file, "sample");
  const result = await run(
    "probe",
    "--photo",
    file,
    "--caption",
    "{sut}",
    "--expect",
    "done",
    "--thread-id",
    "4",
    "--timeout-ms",
    "500",
  );
  assert.equal(result.reply.messageId, 12);
  assert.equal(result.sentMessages[0].threadId, 4);
});

test("wait keeps replies received during authorization, identity checks and chat resolution", async (t) => {
  const { run, client, emit } = deliveryFixture(t, () => assert.fail("unexpected send"));
  const invoke = client.invoke.bind(client);
  client.invoke = async (request) => {
    if (request._ === "setTdlibParameters") {
      emit({ _: "updateNewMessage", message: delivered(10, "before") });
    } else if (request._ === "getMe") {
      emit({ _: "updateNewMessage", message: delivered(11, "match", 99) });
    } else if (request._ === "getChat") {
      emit({ _: "updateNewMessage", message: { ...delivered(12, "match"), chat_id: 84 } });
      emit({ _: "updateNewMessage", message: delivered(13, "match") });
    }
    return invoke(request);
  };
  const result = await run("wait", "--expect", "match", "--timeout-ms", "500");
  assert.equal(result.ok, true);
  assert.equal(result.message.messageId, 13);
  assert.equal(result.observedCount, 3);
});

test("wait discards queued replies on a tester identity mismatch", async (t) => {
  const { run, client, emit } = deliveryFixture(t, () => assert.fail("unexpected send"));
  const invoke = client.invoke.bind(client);
  client.invoke = async (request) => {
    if (request._ === "getMe") {
      emit({ _: "updateNewMessage", message: delivered(13, "match") });
      return { ...(await invoke(request)), id: 44 };
    }
    return invoke(request);
  };
  await assert.rejects(run("wait", "--timeout-ms", "500"), /does not match the saved identity/);
  assert.equal(client.closed, 1);
});

test("wait and probe resolve an explicit sender or saved username without a bot id", async (t) => {
  for (const [command, from] of [
    ["wait", undefined],
    ["probe", undefined],
    ["wait", "42"],
    ["wait", "@TARGET"],
    ["probe", "alternate"],
  ]) {
    const f = deliveryFixture(t, (_, emit) => {
      emit({ _: "updateNewMessage", message: delivered(11, "ready", 99) });
      emit({ _: "updateNewMessage", message: delivered(12, "ready") });
      return delivered(10, "question", 43, null);
    });
    f.save({ sutId: undefined, sutUsername: "@target" });
    const filter = [
      ...(from ? ["--from-bot", from] : []),
      "--expect",
      "ready",
      "--timeout-ms",
      "500",
    ];
    if (command === "wait") {
      const pending = f.run("wait", "--chat", "-71", ...filter);
      const [result] = await Promise.all([
        pending,
        setImmediate().then(() => {
          for (const [id, sender] of [
            [11, 99],
            [12, 42],
          ]) {
            f.emit({
              _: "updateNewMessage",
              message: { ...delivered(id, "ready", sender, null), chat_id: -71 },
            });
          }
        }),
      ]);
      assert.equal(result.message.messageId, 12);
      assert.ok(!f.calls.some((q) => q._ === "sendMessage"));
    } else {
      const result = await f.run("probe", "--chat", "42", "--text", "question", ...filter);
      assert.equal(result.reply.messageId, 12);
    }
    assert.deepEqual(
      f.calls.filter((q) => q._ === "searchPublicChat").map((q) => q.username),
      from === "42" ? [] : [from?.replace(/^@/u, "") ?? "target"],
    );
  }
});

test("a sender selector cannot join a chat or send to an unverified target", async (t) => {
  const f = deliveryFixture(t, () => assert.fail("unexpected send"));
  f.save({ sutId: undefined, defaultChatId: "42" });
  const invoke = f.client.invoke.bind(f.client);
  f.client.invoke = (q) =>
    q._ === "searchPublicChat"
      ? Promise.resolve({
          _: "chat",
          id: -71,
          type: { _: "chatTypeBasicGroup", basic_group_id: 71 },
        })
      : invoke(q);
  for (const from of ["group", "https://t.me/+invite", "0"]) {
    await assert.rejects(f.run("probe", "--text", "hi", "--from-bot", from), /bot user id/u);
  }
  assert.ok(!f.calls.some((q) => q._ === "joinChatByInviteLink" || q._ === "sendMessage"));
});

test("wait filters a native reply by sender, thread and lower bound without sending", async (t) => {
  const { run, emit } = deliveryFixture(t, () => assert.fail("unexpected send"));
  const pending = run(
    "wait",
    "--expect",
    "match",
    "--thread-id",
    "4",
    "--after-message-id",
    "9",
    "--from-bot",
    "42",
    "--reply-to",
    "10",
    "--timeout-ms",
    "500",
  );
  await setImmediate();
  for (const [id, sender, thread] of [
    [9, 42, 4],
    [11, 10, 4],
    [12, 42, 6],
    [13, 42, 4],
  ]) {
    emit({
      _: "updateNewMessage",
      message: {
        ...delivered(id, "match", sender),
        topic_id: { _: "messageTopicThread", message_thread_id: thread },
      },
    });
  }
  const result = await pending;
  assert.equal(result.message.messageId, 13);
  assert.equal(result.observedCount, 4);
  assert.deepEqual(result.observed, []);
});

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
  const result = await run("send", "--text", "start {sut} {run}", "--output", output);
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

function readRecording(record) {
  return readFileSync(record, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

for (const source of ["saved", "explicit", "unset"]) {
  test(`observation-only recording captures the selected chat with ${source} attribution`, async (t) => {
    const { run, root, output, emit, save } = deliveryFixture(t, () =>
      assert.fail("observation must not send"),
    );
    if (source !== "saved") {
      save({ sutId: undefined });
    }
    const record = join(root, "events");
    const pending = run(
      "record",
      "--chat",
      "-71",
      "--seconds",
      "0.08",
      "--record",
      record,
      "--output",
      output,
      ...(source === "explicit" ? ["--sut-user-id", "42"] : []),
    );
    await setImmediate();
    for (const id of [42, -71]) {
      emit({
        _: "updateNewMessage",
        message: { ...delivered(17, id === 42 ? "other chat" : "observed", 42, null), chat_id: id },
      });
    }
    const result = await pending;
    assert.equal(result.chatId, "-71");
    assert.equal(result.recordingComplete, true);
    assert.equal(result.sentAction, null);
    assert.deepEqual(result.sentMessageIds, []);
    assert.deepEqual(result.actions, []);
    assert.deepEqual(result.revisionTexts, ["observed"]);
    assert.deepEqual(result.sutRevisionTexts, source === "unset" ? [] : ["observed"]);
    if (source === "unset") {
      assert.deepEqual(result.sutTotals, {});
    }
    const events = readRecording(record);
    assert.equal(events.find((event) => event.kind === "message").isSut, source !== "unset");
    assert.doesNotMatch(readFileSync(record, "utf8"), /other chat/u);
    assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), result);
  });
}

test("direct text, photo and album sends need a verified chat but no bot identity", async (t) => {
  for (const count of [0, 1, 2]) {
    const f = deliveryFixture(t, (query) => {
      assert.equal(query.chat_id, -71);
      assert.equal(query._, count === 2 ? "sendMessageAlbum" : "sendMessage");
      const first = { ...delivered(11, "hello", 43, null), chat_id: -71 };
      return count === 2 ? { _: "messages", messages: [first, { ...first, id: 12 }] } : first;
    });
    f.save({ sutId: undefined });
    const file = join(f.root, "photo.jpg");
    writeFileSync(file, "sample");
    const args = count
      ? Array.from({ length: count }, () => ["--photo", file]).flat()
      : ["--text", "hello"];
    const result = await f.run("send", "--chat", "-71", ...args);
    assert.equal(result.ok, true);
    assert.deepEqual(
      count ? result.sentMessageIds : [result.sent.messageId],
      count === 2 ? [11, 12] : [11],
    );
    assert.deepEqual(
      f.calls.filter((q) => ["getMe", "getChat", "searchPublicChat"].includes(q._)).map((q) => q._),
      ["getMe", "getChat"],
    );
  }
});

test("record preserves selected-chat updates across authorization, chat resolution and live capture", async (t) => {
  const { env, client, emit, root } = deliveryFixture(t, () => assert.fail("unexpected dispatch"));
  const invoke = client.invoke.bind(client);
  const record = join(root, "events");
  const ready = join(root, "ready");
  const captured = 2_000_000_000;
  let now = captured * 1000;
  client.invoke = async (q) => {
    if (q._ === "setTdlibParameters") {
      emit({ _: "updateNewMessage", message: { ...delivered(7, "early"), date: captured } });
      emit({ _: "updateNewMessage", message: { ...delivered(9, "stale"), date: captured - 3 } });
    } else if (q._ === "getMe") {
      emit({
        _: "updateMessageContent",
        chat_id: 42,
        message_id: 7,
        new_content: delivered(7, "edited").content,
      });
    } else if (q._ === "getChat") {
      now += 5_000;
      emit({ _: "updateNewMessage", message: { ...delivered(7, "foreign"), chat_id: -71 } });
      emit({ _: "updateDeleteMessages", chat_id: -71, message_ids: [7] });
      emit({ _: "updateNewMessage", message: delivered(8, "during selection") });
    }
    return invoke(q);
  };
  const capturing = runTelegramUserCommand(
    ["record", "--record", record, "--seconds", "0.08", "--ready-file", ready],
    { env, open: () => client, clock: () => now },
  );
  await setImmediate();
  assert.equal(JSON.parse(readFileSync(ready, "utf8")).startedAtUnixMs, captured * 1000 + 5_000);
  now += 79;
  emit({ _: "updateDeleteMessages", chat_id: 42, message_ids: [7], is_permanent: true });
  const summary = await capturing;
  assert.equal(summary.recordingComplete, true);
  assert.deepEqual(summary.sutRevisionTexts, ["early", "edited", "during selection"]);
  const rows = readRecording(record);
  assert.deepEqual(
    rows.map((e) => [e.kind, e.messageId, e.isSut]),
    [
      ["message", 7, true],
      ["edit", 7, true],
      ["message", 8, true],
      ["delete", 7, true],
    ],
  );
  assert.deepEqual(
    rows.map((row) => row.elapsedMs),
    [0, 0, 0, 79],
  );
  assert.doesNotMatch(JSON.stringify(rows), /foreign|stale/u);
});

for (const [selector, distinct] of [
  ["42", false],
  ["@target", false],
  ["@target", true],
]) {
  test(`record keeps a quiet target during startup backlog (${selector}, distinct chats ${distinct})`, async (t) => {
    const { run, client, root, emit } = deliveryFixture(t, () => assert.fail("unexpected send"));
    const record = join(root, "record");
    const invoke = client.invoke.bind(client);
    client.invoke = async (q) => {
      if (q._ === "getMe") {
        emit({ _: "updateNewMessage", message: delivered(11, "first") });
        for (let id = 1; id <= 1025; id++) {
          emit({ _: "updateNewMessage", message: { ...delivered(id, "stale"), date: 1 } });
        }
        for (let id = 1; id <= 1025; id++) {
          emit({
            _: "updateNewMessage",
            message: { ...delivered(id, "unrelated"), chat_id: distinct ? -id : -55 },
          });
        }
        emit({ _: "updateNewMessage", message: delivered(12, "last") });
      }
      return invoke(q);
    };
    const summary = await run(
      "record",
      "--chat",
      selector,
      "--record",
      record,
      "--seconds",
      "0.03",
    );
    assert.equal(summary.recordingComplete, true);
    assert.deepEqual(summary.sutRevisionTexts, ["first", "last"]);
    assert.doesNotMatch(readFileSync(record, "utf8"), /unrelated|stale/u);
  });
}

test("record fails before readiness or publication on a startup backlog or a wrong tester", async (t) => {
  for (const mode of ["selected", "unknown", "tester"]) {
    const { run, client, emit, root, output, save } = deliveryFixture(t, () =>
      assert.fail("unexpected dispatch"),
    );
    if (mode === "tester") {
      save({ testerUserId: 99, defaultChatId: "42" });
    }
    const invoke = client.invoke.bind(client);
    client.invoke = async (q) => {
      if (q._ === "getMe") {
        for (let id = 0; id < (mode === "tester" ? 1 : 1025); id++) {
          emit({
            _: "updateNewMessage",
            message: {
              ...delivered(id + 1, "queued"),
              chat_id: mode === "unknown" && id < 1024 ? -id - 1 : 42,
            },
          });
        }
      }
      return invoke(q);
    };
    const record = join(root, "events");
    const ready = join(root, "ready");
    await assert.rejects(
      run(
        "record",
        "--chat",
        mode === "unknown" ? "@target" : "42",
        "--record",
        record,
        "--output",
        output,
        "--ready-file",
        ready,
        "--seconds",
        "0.02",
      ),
      mode === "tester" ? /saved identity/u : /too many.*updates/iu,
    );
    for (const p of [ready, record, output]) {
      assert.equal(existsSync(p), false);
    }
  }
});

test("text, photos and timed recording sends work without a configured bot", async (t) => {
  for (const mode of ["text", "photo", "album", "timed"]) {
    const { run, root, save } = deliveryFixture(t, (q, emit) => {
      assert.equal(q.chat_id, -71);
      assert.equal(q._, mode === "album" ? "sendMessageAlbum" : "sendMessage");
      emit({ _: "updateNewMessage", message: { ...delivered(13, "reply"), chat_id: -71 } });
      const first = { ...delivered(10, "hello", 43, null), chat_id: -71 };
      return mode === "album" ? { _: "messages", messages: [first, { ...first, id: 11 }] } : first;
    });
    save({ sutId: undefined });
    const file = join(root, "photo.jpg");
    writeFileSync(file, "sample");
    const scenario = join(root, "scenario.json");
    writeFileSync(scenario, JSON.stringify({ actions: [{ type: "send", text: "hello" }] }));
    const modes = {
      text: ["--send", "hello"],
      photo: ["--send-photo", file],
      album: ["--send-photo", file, "--send-photo", file, "--send-caption", "hello"],
      timed: ["--scenario", scenario],
    };
    const record = join(root, "events");
    const result = await run(
      "record",
      "--chat",
      "-71",
      "--record",
      record,
      "--seconds",
      "0.08",
      ...modes[mode],
    );
    assert.equal(result.recordingComplete, true);
    assert.deepEqual(result.sentMessageIds, mode === "album" ? [10, 11] : [10]);
    assert.deepEqual(result.revisionTexts, ["reply"]);
    assert.deepEqual(result.sutTotals, {});
    assert.equal(readRecording(record).find((event) => event.kind === "message").isSut, false);
  }
});

test("reply checks and attributed recording actions still require bot identity", async (t) => {
  const { run, root, save, calls } = deliveryFixture(t, () =>
    assert.fail("missing identity must not send"),
  );
  save({ sutId: undefined, defaultChatId: "42" });
  const record = join(root, "events");
  const ready = join(root, "ready");
  const scenario = join(root, "scenario.json");
  writeFileSync(scenario, JSON.stringify({ actions: [{ type: "forwardBurst", text: "fixture" }] }));
  for (const argv of [
    ["probe", "--text", "hello"],
    ["wait", "--expect", "hello"],
    ["record", "--record", record, "--sut-user-id", "0"],
    ["record", "--record", record, "--scenario", scenario, "--ready-file", ready],
  ]) {
    await assert.rejects(run(...argv), /Invalid SUT user id/u);
  }
  for (const dependent of [
    { type: "click", messageText: "menu", buttonText: "open" },
    { type: "send", text: "second", replyToSut: { text: "reply" } },
    { type: "send", text: "second", awaitReply: { text: "reply" } },
  ]) {
    writeFileSync(
      scenario,
      JSON.stringify({ actions: [{ type: "send", text: "first" }, dependent] }),
    );
    await assert.rejects(
      run("record", "--record", record, "--scenario", scenario, "--ready-file", ready),
      /Invalid SUT user id/u,
    );
  }
  writeFileSync(scenario, JSON.stringify({ actions: [{ type: "send", text: "hello" }] }));
  await assert.rejects(
    run(
      "record",
      "--record",
      record,
      "--scenario",
      scenario,
      "--ready-file",
      ready,
      "--proof-dm-peer",
    ),
    /Invalid SUT user id/u,
  );
  assert.equal(
    calls.some((request) => request._.startsWith("send") || request._ === "forwardMessages"),
    false,
  );
  assert.equal(existsSync(ready), false);
  assert.equal(existsSync(record), false);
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

function burst(t, fault) {
  const start = 2_000_000_000_000;
  const { client, root, env, emit } = deliveryFixture(t, () => assert.fail("unexpected send"));
  env.TELEGRAM_E2E_STATE_DIR = root;
  const ready = join(root, "ready.json");
  const record = join(root, "events.ndjson");
  const scenario = join(root, "scenario.json");
  const photo = join(root, "source.png");
  writeFileSync(photo, "test bytes");
  writeFileSync(
    scenario,
    JSON.stringify({ actions: [{ type: "forwardBurst", text: " here ", photo }] }),
  );
  writeFileSync(join(root, "credentials.local.json"), JSON.stringify({ sutBotToken: "synthetic" }));
  const calls = [];
  const forwarded = [];
  const invoke = client.invoke.bind(client);
  client.invoke = async (request) => {
    if (request._ === "getChat" && fault === "wrong-peer") {
      return { _: "chat", id: 42, type: { _: "chatTypePrivate", user_id: 99 } };
    }
    if (request._ !== "forwardMessages") {
      return await invoke(request);
    }
    forwarded.push(request.message_ids);
    return {
      _: "messages",
      messages: [51, 52].map((id) =>
        Object.assign(delivered(id, "", 43, null), {
          is_outgoing: true,
          forward_info: { _: "messageForwardInfo" },
        }),
      ),
    };
  };
  const run = (...args) =>
    runTelegramUserCommand(
      [
        "record",
        "--scenario",
        scenario,
        "--record",
        record,
        "--ready-file",
        ready,
        "--chat",
        "42",
        "--seconds",
        "0.12",
        ...args,
      ],
      {
        env,
        open: () => client,
        clock: () => start + (fault === "expired" && existsSync(ready) ? 120 : 0),
        fetchImpl: async (url, init) => {
          if (typeof url !== "string") {
            throw new TypeError("expected a string Bot API URL");
          }
          const method = url.split("/").at(-1);
          calls.push(method);
          assert.equal(url, "https://api.telegram.org/botsynthetic/test/" + method);
          assert.equal(init.redirect, "error");
          assert.equal(init.method, "POST");
          assert.equal(init.signal.aborted, false);
          const ok = (result) => Response.json({ ok: true, result });
          if (method === "getMe") {
            assert.equal(existsSync(ready), false);
            return ok({ id: fault === "bot" ? 44 : 42 });
          }
          assert.equal(existsSync(ready), true);
          const date = Math.floor(start / 1000);
          const result = {
            chat: { type: "private", id: fault === "wrong-recipient" ? 42 : 43 },
            from: { id: 42 },
            date,
          };
          if (method === "sendMessage") {
            assert.deepEqual(JSON.parse(init.body), {
              chat_id: 43,
              text: " here ",
              disable_notification: true,
            });
            emit({ _: "updateNewMessage", message: { ...delivered(35, "here"), date: date - 1 } });
            emit({ _: "updateNewMessage", message: { ...delivered(37, "here"), date } });
            return ok({ ...result, text: "here", message_id: 501 });
          }
          assert.equal(method, "sendPhoto");
          assert.equal(init.body.get("chat_id"), "43");
          assert.equal(init.body.get("disable_notification"), "true");
          assert.equal(await init.body.get("photo").text(), "test bytes");
          if (fault === "network") {
            throw new Error("failed " + url);
          }
          for (const [id, unique_id] of [
            [38, "old"],
            [39, "expected"],
          ]) {
            emit({
              _: "updateNewMessage",
              message: {
                ...delivered(id, ""),
                date,
                content: {
                  _: "messagePhoto",
                  photo: { sizes: [{ photo: { remote: { unique_id } } }] },
                },
              },
            });
          }
          return ok({ ...result, message_id: 502, photo: [{ file_unique_id: "expected" }] });
        },
      },
    );
  return { run, ready, record, calls, forwarded };
}

test("forwardBurst uses the leased private peer and tester-side IDs for the posted text and photo", async (t) => {
  const f = burst(t);
  const result = await f.run();
  assert.equal(result.actionError, undefined);
  assert.deepEqual(f.calls, ["getMe", "sendMessage", "sendPhoto"]);
  assert.deepEqual(f.forwarded, [[37, 39]]);
  assert.deepEqual(result.sentMessageIds, [51, 52]);
  assert.doesNotMatch(readFileSync(f.record, "utf8"), /synthetic/u);
});

test("forwardBurst reports an in-window action missed while publishing readiness", async (t) => {
  const f = burst(t, "expired");
  const result = await f.run();
  assert.deepEqual(f.calls, ["getMe"]);
  assert.deepEqual(f.forwarded, []);
  assert.deepEqual(result.sentMessageIds, []);
  assert.match(result.actionError, /deadline/u);
  const [failure] = readRecording(f.record);
  assert.equal(failure.actionType, "forwardBurst");
  assert.equal(failure.actionIndex, 0);
  assert.equal(failure.sendOutcome, "not-sent");
  assert.equal(failure.error, result.actionError);
});

test("forwardBurst checks both identities before readiness and never forwards an unverified pair", async (t) => {
  for (const fault of ["wrong-peer", "bot", "override", "network", "wrong-recipient"]) {
    const f = burst(t, fault);
    if (["wrong-peer", "bot", "override"].includes(fault)) {
      await assert.rejects(
        f.run(...(fault === "override" ? ["--sut-user-id", "99"] : [])),
        /private chat|bot identity|leased bot/u,
      );
      assert.equal(existsSync(f.ready), false);
      assert.equal(
        f.calls.some((method) => method.startsWith("send")),
        false,
      );
    } else {
      const result = await f.run();
      assert.match(result.actionError, /sendPhoto failed|forward source/u);
      assert.doesNotMatch(JSON.stringify(result) + readFileSync(f.record, "utf8"), /synthetic/u);
      if (fault === "wrong-recipient") {
        assert.deepEqual(f.calls, ["getMe", "sendMessage"]);
      }
    }
    assert.deepEqual(f.forwarded, []);
  }
});

function liveDriver(t) {
  const input = new PassThrough();
  const output = new PassThrough();
  const diagnostics = new PassThrough();
  const rows = [];
  const log = [];
  output.on("data", (chunk) => rows.push(JSON.parse(chunk)));
  diagnostics.on("data", (chunk) => log.push(JSON.parse(chunk)));
  const f = deliveryFixture(t, (q, emit) => {
    const message = {
      ...delivered(2 ** 43, q.input_message_content.text.text, 43, q.reply_to?.message_id ?? null),
      chat_id: q.chat_id,
      topic_id: q.topic_id,
      date: 150,
    };
    if (message.reply_to) {
      message.reply_to.chat_id = q.chat_id;
    }
    emit({ _: "updateMessageSendSucceeded", old_message_id: 7, message });
    return { ...message, id: 7, sending_state: { _: "messageSendingStatePending" } };
  });
  const invoke = f.client.invoke.bind(f.client);
  const seen = new Set();
  const handle = {
    getMessage: (q) => ({
      ...delivered(q.message_id, "target"),
      chat_id: q.chat_id,
      topic_id: { _: "messageTopicForum", forum_topic_id: 56 },
    }),
    getMessageProperties: () => ({ can_be_replied: true }),
    getChat: (q) =>
      q.chat_id > 0
        ? { id: q.chat_id, type: { _: "chatTypePrivate", user_id: q.chat_id } }
        : {
            id: q.chat_id,
            type: { _: "chatTypeSupergroup", is_channel: false },
            permissions: { can_send_basic_messages: true },
          },
    getChatMember: (q) => {
      seen.add(q.chat_id);
      return { status: { _: "chatMemberStatusMember" } };
    },
  };
  f.client.invoke = async (q) => {
    if (!Object.hasOwn(handle, q._)) {
      return await invoke(q);
    }
    f.calls.push(q);
    return await handle[q._](q);
  };
  const done = Promise.withResolvers();
  output.once("data", done.resolve);
  const run = (...args) =>
    runTelegramUserCommand(["serve", "--chat", "-100", "--observe-chat", "-201", ...args], {
      input,
      output,
      diagnostics,
      env: f.env,
      open: () => f.client,
    });
  const send = (id, text, extra) =>
    input.write(JSON.stringify({ id, method: "send", text, ...extra }) + "\n");
  t.after(() => assert.equal(f.client.closed, 1));
  return { ...f, handle, seen, rows, log, run, send, input, ready: done.promise };
}

test("serve keeps temporary sends and stale rich updates out of the transcript", async (t) => {
  const f = liveDriver(t);
  f.handle.getFullRichMessage = () => {
    throw Object.assign(new Error("Message not found"), { code: 400 });
  };
  const running = f.run();
  await f.ready;
  function add(message) {
    f.emit({ _: "updateNewMessage", message: { ...message, chat_id: -100 } });
  }
  add({
    ...delivered(7, "pending"),
    is_outgoing: true,
    sending_state: { _: "messageSendingStatePending" },
  });
  add({
    ...delivered(8, "failed"),
    is_outgoing: true,
    sending_state: { _: "messageSendingStateFailed" },
  });
  add({
    ...delivered(9, "gone"),
    content: { _: "messageRichMessage", message: { _: "richMessage", is_full: false } },
  });
  add(delivered(11, "next"));
  f.send("ok", "still active");
  f.input.end();
  await running;
  assert.deepEqual(
    f.rows.filter((row) => row.type === "update").map((row) => row.update.messageId),
    [11],
  );
  assert.equal(f.rows.at(-1).result.text, "still active");
});

test("serve rejects an unavailable reply target before dispatch and a dropped reply after delivery", async (t) => {
  const f = liveDriver(t);
  const running = f.run();
  await f.ready;
  const sent = [];
  f.handle.getMessage = (q) => ({
    ...delivered(q.message_id, "target"),
    chat_id: q.chat_id,
    topic_id: { _: "messageTopicForum", forum_topic_id: q.message_id === 11 ? 8 : 9 },
  });
  f.handle.getMessageProperties = (q) => ({ can_be_replied: q.message_id !== 12 });
  f.handle.sendMessage = (q) => {
    sent.push(q.reply_to.message_id);
    return {
      ...delivered(q.reply_to.message_id + 100, "body", 43, null),
      chat_id: q.chat_id,
      topic_id: q.topic_id,
    };
  };
  for (const id of [11, 12, 13]) {
    f.send(String(id), "body", { replyToMessageId: id, forumTopicId: 9 });
  }
  f.input.end();
  await running;
  assert.deepEqual(sent, [13]);
  assert.match(f.rows[1].error, /target/u);
  assert.match(f.rows[2].error, /target/u);
  assert.match(f.rows[3].error, /reply/u);
});

test("serve preserves real TDLib failures while dropping a deleted rich message", async (t) => {
  const f = liveDriver(t);
  f.handle.getFullRichMessage = () => {
    throw Object.assign(new Error("unrelated error"), { code: 400 });
  };
  const running = f.run();
  await f.ready;
  f.emit({
    _: "updateNewMessage",
    message: {
      ...delivered(13, ""),
      chat_id: -100,
      content: { _: "messageRichMessage", message: { _: "richMessage", is_full: false } },
    },
  });
  f.input.end();
  await assert.rejects(running, /unrelated error/u);
  assert.equal(f.rows.length, 1);
});

test("serve uses one leased client for DM, group and forum sends through EOF", async (t) => {
  const f = liveDriver(t);
  const running = f.run("--observe-chat", "-202");
  await f.ready;
  assert.equal(f.rows[0].type, "ready");
  assert.equal(f.rows[0].user.id, 43);
  assert.deepEqual([...f.seen], [-100, -201, -202]);
  f.send("1", "@{sut} literal", { chatId: "42" });
  f.send("2", "group");
  f.send("3", "invalid", { forumTopicId: true });
  f.send("4", "forum", { chatId: "-201", replyToMessageId: 2 ** 42, forumTopicId: 56 });
  f.send("5", "other", { chatId: "-301" });
  f.input.end();
  assert.equal(await running, undefined);
  const responses = f.rows.slice(1);
  assert.deepEqual(
    responses.map((r) => [r.type, r.id]),
    ["1", "2", "3", "4", "5"].map((id) => ["response", id]),
  );
  assert.match(responses[2].error, /positive integer/u);
  assert.deepEqual(
    responses.filter((r) => r.result).map((r) => r.result.chatId),
    [42, -100, -201, -301],
  );
  assert.equal(responses[0].result.text, "@{sut} literal");
  assert.deepEqual([...f.seen], [-100, -201, -202, -301]);
  const sent = f.calls.filter((q) => q._ === "sendMessage");
  assert.equal(sent.length, 4);
  assert.equal(sent[2].reply_to.message_id, 2 ** 42);
  assert.equal(sent[2].topic_id.forum_topic_id, 56);
  assert.equal(responses[3].result.botApiMessageId, 2 ** 23);
  assert.equal(responses[3].result.timestamp, 150000);
  assert.equal(responses[3].result.forumTopicId, 56);
});

test("serve hydrates complete rich messages in order and isolates edits by native chat and message IDs", async (t) => {
  const f = liveDriver(t);
  const running = f.run();
  await f.ready;
  const partial = { _: "messageRichMessage", message: { _: "richMessage", is_full: false } };
  const text = {
    _: "messageText",
    text: {
      text: "😀 plain",
      entities: [{ offset: 3, length: 5, type: { _: "textEntityTypeBold" } }],
    },
  };
  const original = {
    ...delivered(2 ** 42, "", 42),
    date: 50,
    chat_id: -201,
    content: partial,
    topic_id: { _: "messageTopicForum", forum_topic_id: 36 },
  };
  let next = 0;
  const edit = (chat, content) =>
    f.emit({
      _: "updateMessageContent",
      chat_id: chat,
      message_id: original.id,
      new_content: content,
    });
  f.handle.getFullRichMessage = async (q) => {
    assert.equal(q.chat_id, -201);
    if (!next) {
      edit(-100, text);
      edit(-201, partial);
      edit(-201, text);
    }
    await delay(2);
    return {
      _: "richMessage",
      is_full: true,
      is_rtl: false,
      blocks: [
        { _: "richMessageBlockParagraph", text: { _: "richTextPlain", text: "part" + ++next } },
      ],
    };
  };
  f.emit({ _: "updateNewMessage", message: { ...original, chat_id: -999 } });
  f.emit({ _: "updateNewMessage", message: original });
  await setImmediate();
  f.input.end();
  await running;
  const updates = f.rows.slice(1).map((item) => item.update);
  assert.deepEqual(
    updates.map((m) => [m.kind, m.text]),
    [
      ["message", "part1"],
      ["edit", "part2"],
      ["edit", "😀 plain"],
    ],
  );
  assert.equal(updates[0].richMessage["@type"], "richMessage");
  assert.equal(updates[1].richMessage.is_full, true);
  assert.equal(updates[2].richMessage, null);
  assert.equal(updates[2].entities[0].type["@type"], "textEntityTypeBold");
  assert.equal(updates[2].entities[0].offset, 3);
  for (const update of updates) {
    assert.equal(update.senderId, 42);
    assert.equal(update.forumTopicId, 36);
    assert.equal(update.timestamp, 50000);
    assert.equal(update.chatId, -201);
  }
});

test("serve waits for archived observers and rejects missing membership before readiness", async (t) => {
  const f = liveDriver(t);
  let archived = false;
  const get = f.handle.getChat;
  f.handle.getChat = (q) => {
    if (q.chat_id === -201 && !archived) {
      throw Object.assign(new Error("Chat not found"), { code: 400 });
    }
    return get(q);
  };
  f.handle.loadChats = (q) => {
    if (q.chat_list._ === "chatListMain") {
      throw Object.assign(new Error("end"), { code: 404 });
    }
    archived = true;
    return { _: "ok" };
  };
  f.handle.getChatMember = (q) => ({
    status: { _: q.chat_id === -201 ? "chatMemberStatusLeft" : "chatMemberStatusMember" },
  });
  await assert.rejects(f.run(), /group access failed/u);
  assert(archived);
  assert.deepEqual(f.rows, []);
  assert.equal(f.log.at(-1).phase, "observer-chat-access");
  assert.doesNotMatch(JSON.stringify(f.log), /synthetic|-201|-100/u);
});

test("serve reports only fixed startup diagnostics on a stalled cold chat", async (t) => {
  const f = liveDriver(t);
  f.handle.getChat = () => {
    throw Object.assign(new Error("Chat not found"), { code: 400 });
  };
  f.handle.loadChats = () => {
    f.emit({ _: "updateConnectionState", state: { _: "connectionStateConnecting" } });
    return new Promise(() => {});
  };
  await assert.rejects(f.run("--timeout-ms", "125"), /Timed out waiting for loadChats/u);
  assert.deepEqual(f.rows, []);
  const last = f.log.at(-1);
  assert.equal(last.method, "loadChats");
  assert.equal(last.phase, "selected-chat");
  assert.equal(last.outcome, "timeout");
  assert.equal(last.connectionState, "connectionStateConnecting");
  assert.equal(f.log.at(-2).outcome, "chat-not-found");
  assert.doesNotMatch(JSON.stringify(f.log), /synthetic|-201|-100/u);
});

test("an idle serve loop exits on client failure without needing stdin", async (t) => {
  const f = liveDriver(t);
  const stop = new AbortController();
  f.client.signal = stop.signal;
  const running = f.run();
  await f.ready;
  stop.abort(new Error("native failure"));
  await assert.rejects(running, /native failure/u);
  assert.equal(f.rows.length, 1);
});
