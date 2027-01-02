import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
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
  const invoke = client.invoke;
  client.invoke = async (request) => {
    const response = await invoke(request);
    if (request._ === "getChat") {
      await new Promise((resolve) => setTimeout(resolve, 200));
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
