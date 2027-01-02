import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTelegramUserCommand } from "./telegram-user-command.mjs";

const ok = { _: "ok" };
const privateSut = { _: "chat", id: 42, type: { _: "chatTypePrivate", user_id: 42 } };
const basic = {
  _: "chat",
  id: -71,
  type: { _: "chatTypeBasicGroup", basic_group_id: 71 },
  can_be_deleted_for_all_users: true,
};
const created = {
  _: "createdBasicGroupChat",
  chat_id: -71,
  failed_to_add_members: { _: "failedToAddMembers", failed_to_add_members: [] },
};
const refused = (code, message) => Object.assign(new Error(message), { name: "TDLibError", code });
const identity = { testerUserId: "100", sutBotId: "42", sutUsername: "target" };

function lease(t, kind = "group") {
  const root = mkdtempSync(join(tmpdir(), "telegram-fixture-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const state = join(root, "user-driver");
  const env = {
    TELEGRAM_E2E_STATE_DIR: root,
    TELEGRAM_USER_DRIVER_STATE_DIR: state,
    TELEGRAM_USER_DRIVER_SUT_USERNAME: "target",
    TELEGRAM_USER_DRIVER_SUT_ID: "42",
  };
  const manifest = join(state, "owned-test-" + kind + ".json");
  const write = (name, value) => writeFileSync(name, JSON.stringify(value), { mode: 0o600 });
  const config = (overrides = {}) =>
    write(join(state, "config.local.json"), {
      testDc: true,
      apiId: 123,
      apiHash: "synthetic",
      databaseEncryptionKey: Buffer.alloc(32, 12).toString("base64"),
      testerUserId: 100,
      ...overrides,
    });
  mkdirSync(state, { mode: 0o700 });
  config();
  const calls = [];
  const actions = {
    getOption: () => ({ _: "optionValueString", value: "1.8.71" }),
    setTdlibParameters: () => ok,
    getMe: () => ({ _: "user", id: 100, type: { _: "userTypeRegular" } }),
    searchPublicChat: () => privateSut,
  };
  const updates = new EventEmitter();
  const account = { opens: 0, closed: 0 };
  function open() {
    account.opens++;
    return {
      signal: new AbortController().signal,
      on: updates.on.bind(updates),
      off: updates.off.bind(updates),
      async *iterUpdates() {
        for (const name of ["authorizationStateWaitTdlibParameters", "authorizationStateReady"]) {
          yield { _: "updateAuthorizationState", authorization_state: { _: name } };
        }
      },
      async invoke(query) {
        calls.push(query);
        const action = actions[query._];
        assert(action, "Unexpected call to " + query._);
        return action(query);
      },
      async close() {
        account.closed++;
      },
    };
  }
  const run = (mode, ...args) =>
    runTelegramUserCommand([mode + "-" + kind, "--json", ...args], {
      env,
      open,
      setThreadedMode: (input) => actions.setThreadedMode(input),
      fetchImpl: (...values) => actions.fetch(...values),
    });
  const save = (fields) => write(manifest, { ...identity, ...fields });
  t.after(() => assert.equal(account.opens, account.closed));
  return {
    root,
    state,
    env,
    calls,
    actions,
    account,
    updates,
    open,
    config,
    manifest,
    save,
    run,
    read: () => JSON.parse(readFileSync(manifest, "utf8")),
    count: (op) => calls.filter(({ _ }) => _ === op).length,
  };
}

test("absent cleanup evidence is a no-op before opening TDLib, and setup requires leased Test DC state", async (t) => {
  const f = lease(t);
  assert.deepEqual(await f.run("cleanup"), { ok: true, status: "not-created" });
  f.config({ testDc: false });
  await assert.rejects(f.run("prepare"), /Test Server/u);
  delete f.env.TELEGRAM_USER_DRIVER_STATE_DIR;
  await assert.rejects(f.run("cleanup"), /runner-owned/u);
  assert.equal(f.account.opens, 0);
});

test("new groups persist the returned chat before validation, and only delete that basic group", async (t) => {
  const f = lease(t);
  f.actions.createNewBasicGroupChat = (q) => {
    assert.deepEqual(q.user_ids, [42]);
    assert.equal(q.title, f.read().title);
    assert.equal(f.read().status, "creating");
    return created;
  };
  let allowed = false;
  f.actions.getChat = ({ chat_id }) => {
    assert.equal(chat_id, -71);
    return { ...basic, can_be_deleted_for_all_users: allowed };
  };
  f.actions.deleteChat = () => ok;
  const receipt = await f.run("prepare");
  assert.equal(receipt.groupId, "-71");
  assert.equal(f.read().creation["@type"], "createdBasicGroupChat");
  assert.equal(statSync(f.manifest).mode & 0o777, 0o600);
  await assert.rejects(f.run("prepare"), /already/u);
  await assert.rejects(f.run("cleanup"), /delete/u);
  assert.equal(f.read().status, "created");
  allowed = true;
  assert.equal((await f.run("cleanup")).status, "deleted");
  assert.equal((await f.run("cleanup")).status, "deleted");
  assert.equal(f.count("deleteChat"), 1);
  assert.deepEqual(f.read().deletion, { "@type": "ok" });
});

test("failed group bot additions do not discard a created chat", async (t) => {
  const f = lease(t);
  f.actions.createNewBasicGroupChat = () => ({
    ...created,
    failed_to_add_members: { failed_to_add_members: [{ user_id: 42 }] },
  });
  await assert.rejects(f.run("prepare"), /could not add/u);
  assert.equal(f.read().groupId, "-71");
  f.actions.getChat = () => basic;
  f.actions.deleteChat = () => ok;
  assert.equal((await f.run("cleanup")).status, "deleted");
});

test("a refusal needs a clean server search and cannot erase earlier positive or unreadable evidence", async (t) => {
  for (const evidence of ["absent", "present", "unreadable"]) {
    const f = lease(t);
    f.actions.createNewBasicGroupChat = () => {
      throw refused(429, "Too Many Requests: retry after 60");
    };
    await assert.rejects(f.run("prepare"), /retry after 60/u);
    f.actions.searchChatsOnServer = () => ({ chat_ids: evidence === "absent" ? [] : [-71] });
    f.actions.getChat = () => {
      if (evidence === "unreadable") {
        throw new Error("unknown chat");
      }
      return { ...basic, title: f.read().title };
    };
    if (evidence === "absent") {
      assert.equal((await f.run("cleanup")).status, "create-failed");
    } else {
      await assert.rejects(f.run("cleanup"), /unconfirmed|unknown chat/u);
      f.actions.searchChatsOnServer = () => ({ chat_ids: [] });
      await assert.rejects(f.run("cleanup"), /unconfirmed/u);
    }
    assert.equal(f.count("deleteChat"), 0);
  }
});

test("ambiguous responses keep the original intent without repeating creation", async (t) => {
  for (const error of [
    new Error("timeout"),
    refused(400, "RANDOM_ID_DUPLICATE"),
    refused(400, "Invalid result received"),
    refused(429, "retry after 64"),
    refused(500, "failed"),
  ]) {
    const f = lease(t);
    f.actions.createNewBasicGroupChat = () => {
      throw error;
    };
    await assert.rejects(f.run("prepare"), (e) => e === error);
    await assert.rejects(f.run("cleanup"), /unconfirmed/u);
    assert.equal(f.count("createNewBasicGroupChat"), 1);
    assert.equal(f.count("searchChatsOnServer"), 0);
  }
});

test("membership repair never alters bans, restrictions, existing members or channels", async (t) => {
  const f = lease(t);
  f.actions.getChat = () => ({ ...basic, type: { _: "chatTypeSupergroup", is_channel: true } });
  await assert.rejects(f.run("prepare", "--chat", "-71"), /must be a group/u);
  f.actions.getChat = () => basic;
  for (const role of ["Banned", "Restricted", "Administrator", "Creator", "Member"]) {
    f.actions.getChatMember = () => ({ status: { _: "chatMemberStatus" + role } });
    const attempt = f.run("prepare", "--chat", "-71");
    if (["Banned", "Restricted"].includes(role)) {
      await assert.rejects(attempt, /ban or restriction/u);
    } else {
      assert.equal((await attempt).status, "existing");
    }
  }
  assert.equal(f.count("addChatMember"), 0);
  assert.equal(existsSync(f.manifest), false);
  assert.equal((await f.run("cleanup")).status, "not-created");
});

test("only a bot added by this run leaves the selected group through the Test Server", async (t) => {
  const f = lease(t);
  f.actions.getChat = () => basic;
  f.actions.getChatMember = () => ({ status: { _: "chatMemberStatusLeft" } });
  f.actions.addChatMember = (q) => {
    assert.equal(f.read().status, "adding-member");
    assert.equal(q.user_id, 42);
    return { _: "failedToAddMembers", failed_to_add_members: [] };
  };
  assert.equal((await f.run("prepare", "--chat", "-71")).status, "membership-added");
  writeFileSync(
    join(f.root, "credentials.local.json"),
    JSON.stringify({ sutBotToken: "synthetic" }),
    { mode: 0o600 },
  );
  const methods = [];
  let id = 43;
  f.actions.fetch = async (url, options) => {
    assert.equal(options.redirect, "error");
    assert.match(url, /^https:\/\/api\.telegram\.org\/botsynthetic\/test\//u);
    const method = url.split("/").at(-1);
    methods.push(method);
    if (method === "getMe") {
      return Response.json({ ok: true, result: { id } });
    }
    assert.equal(method, "leaveChat");
    assert.deepEqual(JSON.parse(options.body), { chat_id: "-71" });
    return Response.json({ ok: true, result: true });
  };
  await assert.rejects(f.run("cleanup"), /bot identity/u);
  assert.equal(f.read().status, "membership-added");
  id = 42;
  assert.equal((await f.run("cleanup")).status, "membership-removed");
  assert.equal((await f.run("cleanup")).status, "membership-removed");
  assert.deepEqual(methods, ["getMe", "getMe", "leaveChat"]);
  assert.equal(f.count("deleteChat"), 0);
  assert.doesNotMatch(readFileSync(f.manifest, "utf8"), /synthetic/u);
});

test("cleanup enforces the saved tester and SUT before touching a group", async (t) => {
  const f = lease(t);
  for (const change of [{ testerUserId: "99" }, { sutBotId: "76" }]) {
    f.save({ status: "created", groupId: "-71", ...change });
    await assert.rejects(f.run("cleanup"), /different lease/u);
  }
  assert.equal(f.count("getChat"), 0);
  assert.equal(f.count("deleteChat"), 0);
});

const supergroup = {
  _: "chat",
  id: -100080,
  type: { _: "chatTypeSupergroup", supergroup_id: 80, is_channel: false },
};
function forum(t) {
  const f = lease(t, "forum");
  Object.assign(f.actions, {
    createNewBasicGroupChat: (q) => {
      assert.deepEqual(q.user_ids, []);
      assert.equal(f.read().title, q.title);
      return created;
    },
    searchChatsOnServer: () => ({ chat_ids: [-71] }),
    getBasicGroup: () => ({ id: 71, is_active: true, upgraded_to_supergroup_id: 0 }),
    upgradeBasicGroupChatToSupergroupChat: (q) => {
      assert.equal(f.read().basicGroupId, "-71");
      assert.equal(q.chat_id, -71);
      return supergroup;
    },
    setChatMemberStatus: (q) => {
      assert.equal(f.read().groupId, "-100080");
      assert.equal(q.member_id.user_id, 42);
      return ok;
    },
    toggleSupergroupIsForum: (q) => {
      assert.equal(q.supergroup_id, 80);
      assert.equal(q.is_forum, true);
      assert.equal(q.has_forum_tabs, true);
      return ok;
    },
    createForumTopic: (q) => {
      assert.equal(q.chat_id, -100080);
      assert.equal(q.name, f.read().topicTitle);
      return { _: "forumTopicInfo", forum_topic_id: 31 };
    },
    getChat: ({ chat_id }) => ({
      ...(chat_id === -71 ? basic : supergroup),
      title: f.read().title,
    }),
    getChatMember: (q) => {
      assert.equal(q.member_id.user_id, 100);
      return { status: { _: "chatMemberStatusCreator" } };
    },
    deleteChat: () => ok,
  });
  return f;
}

test("Test DC forum records the basic, supergroup and topic IDs in order without inviting anyone", async (t) => {
  const f = forum(t);
  const result = await f.run("prepare");
  assert.equal(result.ok, true);
  assert.equal(result.groupId, "-100080");
  assert.equal(result.forumTopicId, 31);
  assert.equal(f.read().supergroupId, "80");
  assert.equal(result.testerUserId, undefined);
  assert.equal((await f.run("cleanup")).status, "deleted");
  assert.equal((await f.run("cleanup")).status, "deleted");
  assert.equal(f.count("deleteChat"), 1);
});

test("setup interruption after basic creation retains only that group's cleanup authority", async (t) => {
  const f = forum(t);
  f.actions.upgradeBasicGroupChatToSupergroupChat = () => {
    throw new Error("upgrade interrupted");
  };
  await assert.rejects(f.run("prepare"), /upgrade interrupted/u);
  assert.equal(f.read().basicGroupId, "-71");
  f.actions.getChatMember = () => ({ status: { _: "chatMemberStatusMember" } });
  await assert.rejects(f.run("cleanup"), /creator/u);
  assert.equal(f.count("deleteChat"), 0);
  f.actions.getChatMember = () => ({ status: { _: "chatMemberStatusCreator" } });
  f.actions.deleteChat = ({ chat_id }) => {
    assert.equal(chat_id, -71);
    return ok;
  };
  assert.equal((await f.run("cleanup")).status, "deleted");
});

test("a reconciled forum requires readback, repeated cleanup cannot delete it twice", async (t) => {
  const f = forum(t);
  f.actions.createNewBasicGroupChat = () => {
    throw new Error("interrupted");
  };
  await assert.rejects(f.run("prepare"), /interrupted/u);
  f.actions.searchChatsOnServer = () => ({ chat_ids: [-100080] });
  f.actions.getSupergroup = () => ({ status: { _: "chatMemberStatusCreator" } });
  const pending = await f.run("cleanup");
  assert.equal(pending.ok, false);
  assert.equal(pending.status, "deletion-pending-verification");
  assert.deepEqual(pending.deletion, { "@type": "ok" });
  assert.match(pending.error, /still active/u);
  f.actions.getSupergroup = () => ({ status: { _: "chatMemberStatusLeft" } });
  const verified = await f.run("cleanup");
  assert.equal(verified.deletionReadback, true);
  assert.equal(verified.ok, true);
  assert.equal(verified.status, "deleted");
  assert.equal(f.count("deleteChat"), 1);
  assert.equal(f.count("getChatMember"), 1);
});

test("multiple exact forums invalidate a prior refusal even after results disappear", async (t) => {
  const f = forum(t);
  f.actions.createNewBasicGroupChat = () => {
    throw refused(403, "forbidden");
  };
  await assert.rejects(f.run("prepare"), /forbidden/u);
  f.actions.searchChatsOnServer = () => ({ chat_ids: [-71, -100080] });
  assert.equal((await f.run("cleanup")).status, "uncertain-creation");
  f.actions.searchChatsOnServer = () => ({ chat_ids: [] });
  const pending = await f.run("cleanup");
  assert.equal(pending.ok, false);
  assert.equal(pending.status, "uncertain-creation");
  assert.equal(pending.testerUserId, "100");
  assert.equal(f.count("deleteChat"), 0);
});

test("only a clean search after a definite refusal confirms no forum exists", async (t) => {
  for (const code of [400, 500]) {
    const f = forum(t);
    f.actions.createNewBasicGroupChat = () => {
      throw refused(code, "denied");
    };
    await assert.rejects(f.run("prepare"), /denied/u);
    f.actions.searchChatsOnServer = () => ({ chat_ids: [] });
    assert.equal(
      (await f.run("cleanup")).status,
      code === 400 ? "not-created" : "uncertain-creation",
    );
  }
});

function direct(t) {
  const f = lease(t, "dm-topic");
  const modes = [];
  let current = false;
  Object.assign(f.actions, {
    getOwnedBots: () => ({ _: "users", user_ids: [42] }),
    getUser: () => ({
      _: "user",
      id: 42,
      type: { _: "userTypeBot" },
      usernames: { active_usernames: ["Target"] },
    }),
    setThreadedMode: async ({ enabled, username }) => {
      assert.equal(username, "target");
      modes.push(enabled);
      const before = current;
      current = enabled;
      return { before, after: current };
    },
    getUserFullInfo: (q) => {
      assert.equal(q.user_id, 42);
      return { _: "userFullInfo" };
    },
    createForumTopic: (q) => {
      assert.equal(q.chat_id, 42);
      assert.equal(q.name, f.read().topicTitle);
      return { _: "forumTopicInfo", forum_topic_id: 37 };
    },
    deleteForumTopic: (q) => {
      assert.equal(q.chat_id, 42);
      assert.equal(q.forum_topic_id, 37);
      assert.equal(current, true);
      return ok;
    },
  });
  return { ...f, modes };
}

test("direct topic cleanup disables threaded mode and is idempotent", async (t) => {
  const f = direct(t);
  const setup = await f.run("prepare");
  assert.equal(setup.chatId, "42");
  assert.equal(setup.forumTopicId, 37);
  assert.equal(setup.status, "ready");
  f.env.TELEGRAM_USER_DRIVER_SUT_ID = "43";
  await assert.rejects(f.run("cleanup"), /different lease/u);
  f.env.TELEGRAM_USER_DRIVER_SUT_ID = "42";
  const result = await f.run("cleanup");
  assert.equal(result.status, "restored");
  assert.deepEqual(result.threadedMode, { before: true, after: false });
  await f.run("cleanup");
  assert.deepEqual(f.modes, [true, false]);
  assert.equal(f.count("deleteForumTopic"), 1);
});

test("a failed topic lookup still disables threaded mode and retains the pending deletion", async (t) => {
  const f = direct(t);
  await f.run("prepare");
  const lookup = f.actions.searchPublicChat;
  f.actions.searchPublicChat = () => {
    throw new Error("lookup timed out");
  };
  await assert.rejects(f.run("cleanup"), /lookup timed out/u);
  assert.deepEqual(f.modes, [true, false]);
  assert.equal(f.read().ok, false);
  assert.equal(f.read().status, "mode-disabled");
  assert.equal(f.count("deleteForumTopic"), 0);
  f.actions.searchPublicChat = lookup;
  assert.equal((await f.run("cleanup")).status, "restored");
  await f.run("cleanup");
  assert.deepEqual(f.modes, [true, false, true, false]);
  assert.equal(f.count("deleteForumTopic"), 1);
});

test("only pending deletion re-enables threaded mode during recovery", async (t) => {
  for (const failure of ["delete", "disable"]) {
    const f = direct(t);
    await f.run("prepare");
    const key = failure === "delete" ? "deleteForumTopic" : "setThreadedMode";
    const original = f.actions[key];
    f.actions[key] = () => {
      throw new Error("interrupted");
    };
    await assert.rejects(f.run("cleanup"), /interrupted/u);
    f.actions[key] = original;
    assert.equal(f.read().topicDeleted === true, failure === "disable");
    assert.equal((await f.run("cleanup")).status, "restored");
    assert.deepEqual(f.modes, failure === "delete" ? [true, false, true, false] : [true, false]);
    assert.equal(f.count("deleteForumTopic"), failure === "delete" ? 2 : 1);
  }
});

test("reconcile exactly the recorded topic before releasing a refused or interrupted creation", async (t) => {
  for (const [code, ids, expected] of [
    [400, [], 0],
    [403, [], 0],
    [429, [37], 1],
    [500, [37], 1],
    [500, [], 0],
    [429, [37, 38], 0],
  ]) {
    const f = direct(t);
    f.actions.createForumTopic = () => {
      throw refused(code, code === 429 ? "retry after 60" : "unavailable");
    };
    await assert.rejects(f.run("prepare"));
    f.actions.getForumTopics = (q) => ({
      topics: ids.map((id) => ({ info: { name: q.query, forum_topic_id: id } })),
    });
    if (ids.length > 1 || (code === 500 && !ids.length)) {
      await assert.rejects(f.run("cleanup"), /uncertain/u);
      f.actions.getForumTopics = () => ({ topics: [] });
      await assert.rejects(f.run("cleanup"), /uncertain/u);
    } else {
      assert.equal((await f.run("cleanup")).status, "restored");
    }
    assert.equal(f.count("deleteForumTopic"), expected);
    assert.equal(f.count("getForumTopics") === 0, code === 400);
    assert.equal(f.modes.at(-1), false);
  }
});

test("failure before topic creation still restores the verified bot without a second chat lookup", async (t) => {
  const f = direct(t);
  f.actions.getUserFullInfo = () => {
    throw new Error("capability refresh failed");
  };
  await assert.rejects(f.run("prepare"), /refresh failed/u);
  assert.equal(f.read().status, "enabling");
  f.actions.searchPublicChat = () => {
    throw new Error("chat lookup unavailable");
  };
  assert.equal((await f.run("cleanup")).status, "restored");
  assert.equal(f.count("searchPublicChat"), 1);
  assert.equal(f.count("deleteForumTopic"), 0);
  assert.deepEqual(f.modes, [true, false]);
});

test("a renamed lease cannot silently change which bot is restored", async (t) => {
  const f = direct(t);
  await f.run("prepare");
  f.env.TELEGRAM_USER_DRIVER_SUT_USERNAME = "other";
  await assert.rejects(f.run("cleanup"), /lease/u);
  assert.equal(f.count("deleteForumTopic"), 0);
  assert.deepEqual(f.modes, [true]);
  assert.equal(f.read().status, "ready");
});

test("a stale basic-group cache cannot authorize deletion after a lost migration reply", async (t) => {
  const f = forum(t);
  f.actions.upgradeBasicGroupChatToSupergroupChat = () => {
    throw new Error("reply lost");
  };
  await assert.rejects(f.run("prepare"), /reply lost/u);
  for (const chat_ids of [[], [-100080], [-71, -100080]]) {
    f.actions.searchChatsOnServer = ({ query }) => {
      assert.equal(query, f.read().title);
      return { chat_ids };
    };
    await assert.rejects(f.run("cleanup"), /migration/u);
    assert.equal(f.count("deleteChat"), 0);
    assert.equal(f.read().status, "setup-failed");
  }
  assert.equal(f.count("upgradeBasicGroupChatToSupergroupChat"), 1);
});

test("a lost upgrade reply follows the server migration before deleting a forum", async (t) => {
  const f = forum(t);
  f.actions.upgradeBasicGroupChatToSupergroupChat = () => {
    throw new Error("no reply");
  };
  await assert.rejects(f.run("prepare"), /no reply/u);
  f.actions.searchChatsOnServer = () => ({ chat_ids: [-100080] });
  let successor = 0;
  f.actions.getBasicGroup = ({ basic_group_id }) => {
    assert.equal(basic_group_id, 71);
    return { _: "basicGroup", id: 71, is_active: false, upgraded_to_supergroup_id: successor };
  };
  await assert.rejects(f.run("cleanup"), /migration/u);
  successor = 80;
  let next = { ...supergroup, type: { ...supergroup.type, supergroup_id: 81 } };
  f.actions.createSupergroupChat = (q) => {
    assert.equal(q.supergroup_id, 80);
    assert.equal(q.force, false);
    return next;
  };
  await assert.rejects(f.run("cleanup"), /migration/u);
  next = { ...supergroup, title: "foreign" };
  await assert.rejects(f.run("cleanup"), /title/u);
  next = { ...supergroup, title: f.read().title };
  f.actions.getChatMember = () => ({ status: { _: "chatMemberStatusMember" } });
  await assert.rejects(f.run("cleanup"), /creator/u);
  assert.equal(f.count("deleteChat"), 0);
  assert.equal(f.read().groupId, undefined);
  f.actions.getChatMember = ({ chat_id }) => {
    assert.equal(chat_id, -100080);
    return { status: { _: "chatMemberStatusCreator" } };
  };
  f.actions.deleteChat = ({ chat_id }) => {
    assert.equal(chat_id, -100080);
    assert.equal(f.read().groupId, "-100080");
    assert.equal(f.read().supergroupId, "80");
    return ok;
  };
  assert.equal((await f.run("cleanup")).status, "deleted");
  assert.equal(f.count("deleteChat"), 1);
  assert.equal(f.count("upgradeBasicGroupChatToSupergroupChat"), 1);
});

test("a disable-only retry requires current bot ownership and primary username", async (t) => {
  const f = direct(t);
  await f.run("prepare");
  const change = f.actions.setThreadedMode;
  f.actions.setThreadedMode = () => {
    throw new Error("interrupted");
  };
  await assert.rejects(f.run("cleanup"), /interrupted/u);
  assert.equal(f.read().topicDeleted, true);
  f.actions.setThreadedMode = change;
  const original = f.actions.getUser;
  f.actions.getUser = () => ({
    ...original(),
    usernames: { active_usernames: ["renamed", "target"] },
  });
  await assert.rejects(f.run("cleanup"), /leased SUT/u);
  f.actions.getUser = original;
  f.actions.getOwnedBots = () => ({ user_ids: [88] });
  await assert.rejects(f.run("cleanup"), /leased SUT/u);
  assert.deepEqual(f.modes, [true]);
  f.actions.getOwnedBots = () => ({ user_ids: [42] });
  assert.equal((await f.run("cleanup")).status, "restored");
  assert.equal(f.count("deleteForumTopic"), 1);
  assert.deepEqual(f.modes, [true, false]);
});

test("a cached absence needs matching evidence from the leased bot after a lost add", async (t) => {
  const f = lease(t);
  const member_id = { _: "messageSenderUser", user_id: 42 };
  f.actions.getChat = () => basic;
  f.actions.getChatMember = () => ({ member_id, status: { _: "chatMemberStatusLeft" } });
  f.actions.addChatMember = () => {
    throw new Error("reply lost");
  };
  await assert.rejects(f.run("prepare", "--chat", "-71"), /reply lost/u);
  writeFileSync(
    join(f.root, "credentials.local.json"),
    JSON.stringify({ sutBotToken: "synthetic" }),
    { mode: 0o600 },
  );
  const actions = [];
  let result;
  f.actions.fetch = async (url, options) => {
    const name = url.split("/").at(-1);
    actions.push(name);
    assert.match(url, /^https:\/\/api\.telegram\.org\/botsynthetic\/test\//u);
    if (name === "getMe") {
      return Response.json({ ok: true, result: { id: 42 } });
    }
    assert.equal(name, "getChatMember");
    assert.deepEqual(JSON.parse(options.body), { chat_id: -71, user_id: 42 });
    if (!result) {
      throw new Error(url);
    }
    return Response.json({ ok: true, result });
  };
  for (result of [
    undefined,
    { status: "member", user: { id: 42 } },
    { status: "left", user: { id: 43 } },
  ]) {
    await assert.rejects(f.run("cleanup"), /unconfirmed|Test Server getChatMember failed/u);
    assert.equal(f.read().status, "adding-member");
    assert.equal(f.read().removal, undefined);
  }
  result = { status: "left", user: { id: 42 } };
  assert.equal((await f.run("cleanup")).status, "membership-removed");
  assert.equal(f.read().removal, false);
  assert.equal(f.count("addChatMember"), 1);
  assert.deepEqual(actions, Array.from({ length: 4 }, () => ["getMe", "getChatMember"]).flat());
});

test("a released failed invitation preserves an independent membership after both accounts agree", async (t) => {
  const f = lease(t);
  const member_id = { _: "messageSenderUser", user_id: 42 };
  f.save({
    status: "membership-add-failed",
    groupId: "-71",
    chatType: { "@type": "chatTypeBasicGroup", basic_group_id: 71 },
    previousMembership: {
      "@type": "chatMember",
      member_id: { "@type": "messageSenderUser", user_id: 42 },
      status: { "@type": "chatMemberStatusLeft" },
    },
  });
  f.actions.getChat = () => basic;
  let inviter = 0;
  f.actions.getChatMember = () => ({
    _: "chatMember",
    member_id,
    status: { _: "chatMemberStatusMember" },
    inviter_user_id: inviter,
    joined_chat_date: Math.floor(Date.now() / 1000),
  });
  writeFileSync(
    join(f.root, "credentials.local.json"),
    JSON.stringify({ sutBotToken: "synthetic" }),
    { mode: 0o600 },
  );
  const methods = [];
  let current = "left";
  f.actions.fetch = async (url) => {
    const name = url.split("/").at(-1);
    methods.push(name);
    if (name === "getMe") {
      return Response.json({ ok: true, result: { id: 42 } });
    }
    assert.equal(name, "getChatMember");
    return Response.json({ ok: true, result: { status: current, user: { id: 42 } } });
  };
  for (inviter of [0, 42, 100, 99]) {
    await assert.rejects(f.run("cleanup"), /unconfirmed/u);
    assert.equal(f.read().removal, undefined);
  }
  current = "member";
  const result = await f.run("cleanup");
  assert.equal(result.ok, true);
  assert.equal(result.removal, false);
  assert.equal(result.additionReadback.inviter_user_id, 99);
  assert.equal((await f.run("cleanup")).removal, false);
  assert.deepEqual(methods, ["getMe", "getChatMember", "getMe", "getChatMember"]);
  assert.equal(f.count("addChatMember"), 0);
});

test("an interrupted add needs an attributable join or confirmed absence", async (t) => {
  for (const legacy of [false, true]) {
    const f = lease(t);
    const member_id = { _: "messageSenderUser", user_id: 42 };
    const membership = (status, inviter_user_id = 0, joined_chat_date = 0) => ({
      _: "chatMember",
      member_id,
      status: { _: "chatMemberStatus" + status },
      inviter_user_id,
      joined_chat_date,
    });
    let live = membership("Left");
    f.actions.getChat = () => basic;
    f.actions.getChatMember = () => live;
    f.actions.addChatMember = () => {
      throw new Error("reply lost");
    };
    await assert.rejects(f.run("prepare", "--chat", "-71"), /reply lost/u);
    const record = f.read();
    if (legacy) {
      delete record.addStartedAt;
      f.save({ ...record, status: "membership-add-failed" });
    }
    const now = Math.floor(Date.now() / 1000);
    for (const cmp of [
      membership("Administrator", 100, now),
      membership("Member", legacy ? 0 : 99, now),
      membership("Member", 100, 1),
    ]) {
      live = cmp;
      await assert.rejects(f.run("cleanup"), /unconfirmed/u);
    }
    let lostLeaveReply = true;
    const methods = [];
    writeFileSync(
      join(f.root, "credentials.local.json"),
      JSON.stringify({ sutBotToken: "synthetic" }),
      { mode: 0o600 },
    );
    f.actions.fetch = async (url) => {
      const name = url.split("/").at(-1);
      methods.push(name);
      if (name === "leaveChat" && lostLeaveReply) {
        lostLeaveReply = false;
        throw new Error("reply lost");
      }
      if (name === "getChatMember") {
        return Response.json({
          ok: true,
          result: { status: legacy ? "left" : "member", user: { id: 42 } },
        });
      }
      return Response.json({ ok: true, result: name === "getMe" ? { id: 42 } : true });
    };
    live = membership("Member", 100, now);
    if (legacy) {
      await assert.rejects(f.run("cleanup"), /unconfirmed/u);
      live = membership("Left");
    } else {
      await assert.rejects(f.run("cleanup"), /leaveChat failed/u);
      assert.equal(f.read().status, "adding-member");
      live = membership("Member", 99, now);
      await assert.rejects(f.run("cleanup"), /unconfirmed/u);
      live = membership("Member", 100, now);
    }
    assert.equal((await f.run("cleanup")).status, "membership-removed");
    assert.equal((await f.run("cleanup")).status, "membership-removed");
    assert.deepEqual(
      methods,
      legacy
        ? ["getMe", "getChatMember"]
        : ["getMe", "getChatMember", "leaveChat", "getMe", "getChatMember", "leaveChat"],
    );
    assert.equal(f.count("addChatMember"), 1);
  }
});

test("a stopped fixture write stays outside the retained driver directory", async (t) => {
  const f = lease(t);
  f.actions.createNewBasicGroupChat = () => {
    writeFileSync(join(f.root, "runtime"), "unavailable", { flag: "wx" });
    return created;
  };
  await assert.rejects(f.run("prepare"), /runtime|EEXIST|ENOTDIR/u);
  assert.equal(f.read().status, "creating");
  assert.deepEqual(readdirSync(f.state).toSorted(), ["config.local.json", "owned-test-group.json"]);
});

test("a stale cleanup cannot overwrite a newer receipt", async (t) => {
  const f = lease(t);
  f.actions.createNewBasicGroupChat = () => created;
  await f.run("prepare");
  f.actions.getChat = () => basic;
  f.actions.deleteChat = () => {
    f.save({ status: "deleted", groupId: "-71", revision: "newer" });
    return ok;
  };
  await assert.rejects(f.run("cleanup"), /changed/u);
  assert.equal(f.read().revision, "newer");
});

test("a mismatched selected SUT cannot change any threaded settings", async (t) => {
  const f = direct(t);
  f.actions.searchPublicChat = () => ({ ...privateSut, id: 88 });
  await assert.rejects(f.run("prepare"), /leased SUT/u);
  assert.equal(existsSync(f.manifest), false);
  assert.deepEqual(f.modes, []);
});

function bindingFixture(t, owned = true) {
  const f = lease(t);
  const path = join(f.root, "fixture.json");
  const runId = "upgrade-123456abcdef";
  const spec = {
    runId,
    owned,
    chatId: owned ? null : "-200",
    topicId: owned ? null : 55,
    userTexts: ["@target TELEGRAM_BINDING_SPAWN_" + runId + "."],
    notBeforeUnixSeconds: 100,
    eventsPath: join(f.root, "events.ndjson"),
    summaryPath: join(f.root, "summary.json"),
  };
  const receipt = join(f.root, "owned-forum.json");
  const read = () => JSON.parse(readFileSync(receipt, "utf8"));
  const run = (mode, signal) => {
    writeFileSync(path, JSON.stringify(spec));
    return runTelegramUserCommand(["binding-forum", "--mode", mode, "--fixture", path], {
      env: f.env,
      open: f.open,
      signal,
    });
  };
  const chat = {
    _: "chat",
    id: -200,
    type: { _: "chatTypeSupergroup", supergroup_id: 45, is_channel: false },
    title: "shared",
    permissions: { can_send_basic_messages: true },
    can_be_deleted_for_all_users: true,
  };
  const topic = { _: "forumTopicInfo", forum_topic_id: 55, name: "topic", is_closed: false };
  Object.assign(f.actions, {
    createNewSupergroupChat(q) {
      assert.equal(read().pending, q._);
      assert.equal(q.is_channel, false);
      chat.title = q.title;
      return chat;
    },
    getChat: () => chat,
    getSupergroup: () => ({ id: 45, is_forum: true, is_channel: false }),
    getChatMember: (q) => ({
      status:
        q.member_id.user_id === 100
          ? { _: "chatMemberStatusCreator", is_member: true }
          : { _: "chatMemberStatusMember" },
    }),
    addChatMember(q) {
      assert.equal(read().creationReceipt.type["@type"], "chatTypeSupergroup");
      assert.equal(q.user_id, 42);
      return { _: "failedToAddMembers", failed_to_add_members: [] };
    },
    toggleSupergroupIsForum(q) {
      assert.equal(q.supergroup_id, 45);
      assert.equal(q.has_forum_sidebar, false);
      return ok;
    },
    createForumTopic(q) {
      assert.equal(read().pending, q._);
      assert.equal(q.chat_id, chat.id);
      assert.equal(q.icon.custom_emoji_id, "0");
      topic.name = q.name;
      return topic;
    },
    getForumTopic: () => ({ _: "forumTopic", info: topic }),
    deleteChat(q) {
      assert.equal(q.chat_id, chat.id);
      assert.equal(read().pending, "deleteChat");
      return ok;
    },
  });
  return { ...f, run, spec, receipt, read, chat, topic };
}

test("published upgrade creates a separate forum, verifies ownership and records deletion exactly once", async (t) => {
  const f = bindingFixture(t);
  const ready = await f.run("prepare");
  assert.deepEqual(ready, { ok: true, owned: true, chatId: "-200", topicId: 55 });
  Object.assign(f.spec, ready);
  assert.equal(f.read().status, "ready");
  assert.equal(f.read().topicReceipt["@type"], "forumTopicInfo");
  assert.equal((await f.run("verify")).cleanupPermissionVerified, true);
  assert.equal((await f.run("prepare")).ok, false);
  assert.equal(f.count("createNewSupergroupChat"), 1);
  f.topic.is_closed = true;
  assert.equal((await f.run("verify")).code, "LEASED_TOPIC_CLOSED");
  f.topic.is_closed = false;
  const title = f.chat.title;
  f.chat.title = "reused";
  assert.equal((await f.run("cleanup")).ok, false);
  f.chat.title = title;
  f.chat.can_be_deleted_for_all_users = false;
  assert.equal((await f.run("cleanup")).ok, false);
  f.chat.can_be_deleted_for_all_users = true;
  assert.equal(f.count("deleteChat"), 0);
  assert.equal((await f.run("cleanup")).topicRemovedWithGroup, true);
  assert.equal(f.read().deletionReceipt["@type"], "ok");
  assert.equal((await f.run("cleanup")).alreadyConfirmed, true);
  assert.equal(f.count("deleteChat"), 1);
});

test("interrupted binding operations cannot be replayed or treated as successful cleanup", async (t) => {
  for (const op of ["createNewSupergroupChat", "createForumTopic", "deleteChat"]) {
    const f = bindingFixture(t);
    f.actions[op] = () => {
      throw new Error("sensitive driver message");
    };
    const prepared = await f.run("prepare");
    if (op === "deleteChat") {
      Object.assign(f.spec, prepared);
      assert.equal((await f.run("cleanup")).ok, false);
    } else {
      assert.equal(prepared.ok, false);
    }
    assert.equal(f.read().pending, op);
    assert.equal(
      (await f.run("cleanup")).code,
      "OWNED_FORUM_UNCERTAIN_OPERATION_REQUIRES_RECONCILIATION",
    );
    assert.equal(f.count(op), 1);
    assert.equal(JSON.stringify(f.read()).includes("sensitive"), false);
  }
});

test("a refused binding forum must also be absent on the server", async (t) => {
  const f = bindingFixture(t);
  f.actions.createNewSupergroupChat = () => {
    throw refused(400, "refused");
  };
  f.actions.searchChatsOnServer = () => ({ chat_ids: [] });
  assert.equal((await f.run("prepare")).ok, false);
  assert.equal((await f.run("cleanup")).reason, "creation-refused");
  assert.equal(f.count("searchChatsOnServer"), 1);
  assert.equal(f.count("deleteChat"), 0);
  const partial = bindingFixture(t);
  writeFileSync(partial.receipt + ".next", "{}");
  assert.equal((await partial.run("cleanup")).code, "OWNED_FORUM_INTENT_WRITE_UNCONFIRMED");
  assert.equal((await partial.run("prepare")).ok, false);
  assert.equal(partial.count("createNewSupergroupChat"), 0);
});

function sharedBinding(t) {
  const f = bindingFixture(t, false);
  const [first, last] = [2 ** 42, 2 ** 42 + 2 ** 20];
  const ack = "TELEGRAM_BINDING_ACK_AFTER_" + f.spec.runId;
  const events = [
    {
      kind: "action",
      actionType: "send",
      messageId: first,
      text: f.spec.userTexts[0],
      status: "completed",
    },
    {
      kind: "message",
      messageId: last,
      isSut: true,
      topicType: "messageTopicForum",
      topicId: 55,
      text: "draft",
    },
    {
      kind: "edit",
      messageId: last,
      isSut: true,
      topicType: "messageTopicForum",
      topicId: 55,
      text: ack,
    },
    {
      kind: "message",
      messageId: 22,
      isSut: true,
      topicType: "messageTopicForum",
      topicId: 56,
      text: "other topic",
    },
  ];
  const save = () =>
    writeFileSync(f.spec.eventsPath, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  save();
  writeFileSync(f.spec.summaryPath, JSON.stringify({ recordingComplete: true }));
  const update = {
    _: "updateDeleteMessages",
    chat_id: -200,
    message_ids: [first, last],
    is_permanent: true,
    from_cache: false,
  };
  const message = (id) => ({
    id,
    chat_id: -200,
    date: 101,
    sender_id: { _: "messageSenderUser", user_id: id === first ? 100 : 42 },
    topic_id: { _: "messageTopicForum", forum_topic_id: 55 },
    content: { _: "messageText", text: { text: id === first ? f.spec.userTexts[0] : ack } },
  });
  f.actions.getMessage = (q) => {
    if (f.count("deleteMessages")) {
      throw refused(404, "gone");
    }
    return message(q.message_id);
  };
  f.actions.getMessageProperties = () => ({ can_be_deleted_for_all_users: true });
  f.actions.deleteMessages = (q) => {
    assert.equal(q.revoke, true);
    assert.deepEqual(q.message_ids, [first, last]);
    assert.equal(f.count("getMessageProperties"), 2);
    f.updates.emit("update", update);
    return ok;
  };
  return { ...f, update, message, events, save, first, last };
}

test("shared cleanup validates every receipt, collects early updates and requires individual 404s", async (t) => {
  const f = sharedBinding(t);
  assert.equal((await f.run("verify")).ok, true);
  assert.equal((await f.run("prepare")).ok, false);
  assert.deepEqual(await f.run("cleanup"), {
    ok: true,
    deleted: 2,
    permanentDeletionObserved: true,
    readback404: true,
  });
  assert.equal(f.count("getMessage"), 4);
  assert.equal(f.count("deleteMessages"), 1);
  assert.equal(f.count("deleteChat"), 0);
  assert.equal(f.updates.listenerCount("update"), 0);
});

test("one unconfirmed shared receipt stops the entire revoke batch", async (t) => {
  const f = sharedBinding(t);
  const actual = f.actions.getMessage;
  for (const changes of [
    { id: 22 },
    { chat_id: 0 },
    { sender_id: { user_id: 55 } },
    { date: 1 },
    { topic_id: { _: "messageTopicForum", forum_topic_id: 56 } },
    { content: {} },
  ]) {
    f.actions.getMessage = (q) =>
      q.message_id === f.last ? { ...actual(q), ...changes } : actual(q);
    assert.equal((await f.run("cleanup")).code, "RUN_RECEIPT_OWNERSHIP_MISMATCH");
  }
  f.actions.getMessage = actual;
  f.actions.getMessageProperties = (q) => ({
    can_be_deleted_for_all_users: q.message_id !== f.last,
  });
  assert.equal((await f.run("cleanup")).code, "RUN_RECEIPT_NOT_DELETABLE");
  f.events[0].status = "uncertain";
  f.save();
  assert.equal((await f.run("cleanup")).code, "UNCERTAIN_SEND_REQUIRES_RECONCILIATION");
  writeFileSync(f.spec.summaryPath, "{}");
  assert.equal((await f.run("cleanup")).code, "INCOMPLETE_RECORDING_REQUIRES_RECONCILIATION");
  assert.equal(f.count("deleteMessages"), 0);
  assert.equal(f.count("deleteChat"), 0);
});

test("shared cleanup fails on cached, partial, foreign or reversible updates and on readable IDs", async (t) => {
  const f = sharedBinding(t);
  const stop = new AbortController();
  f.actions.deleteMessages = () => {
    for (const change of [
      { from_cache: true },
      { message_ids: [f.first] },
      { chat_id: -201 },
      { is_permanent: false },
    ]) {
      f.updates.emit("update", { ...f.update, ...change });
    }
    setImmediate(() => stop.abort());
    return ok;
  };
  assert.equal((await f.run("cleanup", stop.signal)).ok, false);
  assert.equal(f.count("getMessage"), 2);
  assert.equal(f.updates.listenerCount("update"), 0);
  const readable = sharedBinding(t);
  readable.actions.getMessage = (q) => readable.message(q.message_id);
  assert.equal((await readable.run("cleanup")).code, "DELETED_MESSAGE_STILL_READABLE");
});
