import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rmSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { sendFailure } from "./telegram-delivery.mjs";
import { toTdJson } from "./telegram-message.mjs";
import { publishState } from "./telegram-recorder.mjs";
import { telegramTestApiPath } from "./telegram-test-api-proxy.mjs";

// TDLib retries rate-limited creation internally for up to a minute. Never
// reissue an uncertain request, even if the caller's deadline expires.
const creationTimeout = 75_000;

function refused(error) {
  if (error.name !== "TDLibError") {
    return false;
  }
  if (error.code === 429) {
    // The native client's synthetic backoff for a lost response looks like 429.
    const seconds = error.message.match(/retry after (\d+)$/u)?.[1];
    return Boolean(seconds) && ![1, 2, 4, 8, 16, 32, 64].includes(Number(seconds));
  }
  return (
    [400, 403].includes(error.code) &&
    !/Invalid result received|RANDOM_ID_DUPLICATE/u.test(error.message)
  );
}

function groupId(value) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n >= 0 || String(n) !== String(value)) {
    throw new Error("Invalid Telegram group ID");
  }
  return n;
}

function groupChat(chat, id) {
  if (
    chat.id !== id ||
    !["chatTypeBasicGroup", "chatTypeSupergroup"].includes(chat.type?._) ||
    chat.type.is_channel
  ) {
    throw new Error("The selected Telegram chat must be a group");
  }
}

function member(chatId, userId) {
  return { chat_id: chatId, member_id: { _: "messageSenderUser", user_id: Number(userId) } };
}

// These are the named fixtures used by the retained-lease recovery command.
// Claim the first intent exclusively. Never overwrite an unresolved operation.
export function ownedFixture(command, env) {
  const dir = env.TELEGRAM_USER_DRIVER_STATE_DIR;
  if (!dir) {
    throw new Error("Test fixture commands require runner-owned state");
  }
  const kind = command.slice(command.indexOf("-") + 1);
  const path = join(dir, "owned-test-" + kind + ".json");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  const cleanup = command.startsWith("cleanup-");
  if (!stat && cleanup) {
    return null;
  }
  if (stat && !cleanup) {
    throw new Error("This lease already has a fixture record. Run cleanup first.");
  }
  if (stat && (!stat.isFile() || stat.nlink !== 1)) {
    throw new Error("Invalid Telegram fixture record");
  }
  const record = cleanup ? JSON.parse(readFileSync(path, "utf8")) : {};
  function start(identity, data) {
    Object.assign(record, identity, data);
    writeFileSync(path, JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600, flush: true });
  }
  function save(changes) {
    Object.assign(record, changes);
    publishState(path, record);
  }
  return { record, start, save, cleanup, kind };
}

async function searchGroups(request, title, observed) {
  const chats = await request({ _: "searchChatsOnServer", query: title, limit: 100 });
  const matches = [];
  for (const id of chats.chat_ids) {
    let chat;
    try {
      chat = await request({ _: "getChat", chat_id: id });
    } catch (error) {
      observed();
      throw error;
    }
    if (chat.title === title) {
      // Remember this before the next request. A later empty result can no
      // longer prove that Telegram never created the group.
      observed();
      matches.push(chat);
    }
  }
  return matches;
}

async function addMember({ fixture: { start, save, record }, identity, request }, chat) {
  const id = groupId(chat);
  const selected = await request({ _: "getChat", chat_id: id });
  groupChat(selected, id);
  const before = await request({ _: "getChatMember", ...member(id, identity.sutBotId) });
  const role = before.status._;
  if (
    ["chatMemberStatusMember", "chatMemberStatusCreator", "chatMemberStatusAdministrator"].includes(
      role,
    )
  ) {
    return { ok: true, ...identity, groupId: String(id), status: "existing" };
  }
  if (role !== "chatMemberStatusLeft") {
    throw new Error("Membership repair will not change an existing ban or restriction");
  }
  start(identity, {
    status: "adding-member",
    groupId: String(id),
    previousMembership: toTdJson(before),
    chatType: toTdJson(selected.type),
  });
  let added;
  try {
    added = await request({
      _: "addChatMember",
      chat_id: id,
      user_id: Number(identity.sutBotId),
      forward_limit: 0,
    });
  } catch (error) {
    if (refused(error)) {
      save({ status: "membership-add-failed" });
    }
    throw error;
  }
  const failed = added.failed_to_add_members.length > 0;
  save({
    status: failed ? "membership-add-failed" : "membership-added",
    addition: toTdJson(added),
  });
  if (failed) {
    throw new Error("The leased tester could not add the SUT to the selected group");
  }
  return { ok: true, ...record };
}

async function prepareGroup(ctx, chat) {
  if (chat !== undefined) {
    return addMember(ctx, chat);
  }
  const {
    identity,
    request,
    fixture: { record, start, save },
  } = ctx;
  const botId = await selectedBot(ctx);
  start(identity, { status: "creating", title: "OpenClaw QA " + randomBytes(8).toString("hex") });
  let creation;
  try {
    creation = await request(
      {
        _: "createNewBasicGroupChat",
        user_ids: [botId],
        title: record.title,
        message_auto_delete_time: 0,
      },
      creationTimeout,
    );
  } catch (error) {
    save({
      status: refused(error) ? "create-refused" : "creating",
      creationError: sendFailure(error),
    });
    throw error;
  }
  // A group can exist even when adding the bot failed. Preserve the native
  // chat_id for cleanup before checking the nested membership result.
  save({
    status: "created",
    groupId: String(groupId(creation.chat_id)),
    creation: toTdJson(creation),
  });
  if (creation.failed_to_add_members.failed_to_add_members.length) {
    throw new Error("Telegram could not add the SUT to the new group");
  }
  return { ok: true, ...record };
}

async function removeMembership({ env, signal, identity, fetchImpl }, group) {
  const { sutBotToken: token } = JSON.parse(
    readFileSync(join(env.TELEGRAM_E2E_STATE_DIR, "credentials.local.json"), "utf8"),
  );
  if (!token) {
    throw new Error("Membership cleanup requires the leased bot");
  }
  async function call(method, body) {
    signal.throwIfAborted();
    try {
      const url = "https://api.telegram.org" + telegramTestApiPath("/bot" + token + "/" + method);
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        redirect: "error",
      });
      const payload = await response.json();
      if (response.ok && payload.ok === true) {
        return payload.result;
      }
    } catch {
      // A transport error can contain the private URL. Only report the stage.
      signal.throwIfAborted();
    }
    throw new Error("Telegram Test Server " + method + " failed");
  }
  const me = await call("getMe", {});
  if (String(me.id) !== identity.sutBotId) {
    throw new Error("Membership cleanup bot identity does not match the lease");
  }
  if ((await call("leaveChat", { chat_id: group })) !== true) {
    throw new Error("The SUT did not confirm leaving its temporary membership");
  }
}

async function cleanupGroup(ctx) {
  const {
    request,
    fixture: { record, save },
  } = ctx;
  if (record.status === "create-refused") {
    const exact = await searchGroups(request, record.title, () =>
      save({ status: "create-unconfirmed" }),
    );
    if (!exact.length) {
      save({ status: "create-failed" });
    }
  }
  if (record.status === "membership-added") {
    groupId(record.groupId);
    await removeMembership(ctx, record.groupId);
    save({ status: "membership-removed", removal: true });
  } else if (record.status === "created") {
    const id = groupId(record.groupId);
    const chat = await request({ _: "getChat", chat_id: id });
    if (
      chat.id !== id ||
      chat.type?._ !== "chatTypeBasicGroup" ||
      chat.can_be_deleted_for_all_users !== true
    ) {
      throw new Error("The leased tester cannot delete this group for all members");
    }
    const deletion = await request({ _: "deleteChat", chat_id: id });
    if (deletion?._ !== "ok") {
      throw new Error("Group deletion was not confirmed");
    }
    save({ status: "deleted", deletion: toTdJson(deletion) });
  } else if (
    !["deleted", "membership-removed", "membership-add-failed", "create-failed"].includes(
      record.status,
    )
  ) {
    throw new Error(
      "Group creation is unconfirmed. Preserve the lease for reconciliation. " +
        (record.creationError ?? ""),
    );
  }
  return { ...record, ok: true };
}

function positiveId(value) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error("Invalid Telegram fixture identity");
  }
  return value;
}

async function createTopic(request, chatId, name) {
  const topic = await request(
    {
      _: "createForumTopic",
      chat_id: chatId,
      name,
      is_name_implicit: false,
      icon: { _: "forumTopicIcon", color: 0x6fb9f0, custom_emoji_id: "0" },
    },
    creationTimeout,
  );
  return positiveId(topic.forum_topic_id);
}

function fields(record, keys) {
  return Object.fromEntries(
    keys.filter((key) => Object.hasOwn(record, key)).map((key) => [key, record[key]]),
  );
}

function forumReceipt(record) {
  const keys = ["ok", "status", "groupId", "forumTopicId", "title", "topicTitle", "creationError"];
  if (record.creationUncertain) {
    keys.push("testerUserId", "createdAt", "error", "deletion", "deletionReadback");
  }
  return fields(record, keys);
}

async function prepareForum({ fixture: { record, start, save }, request, identity }) {
  start(identity, {
    status: "creating",
    createdAt: new Date().toISOString().replace(/\.\d+Z$/u, "Z"),
    title: "OpenClaw QA forum " + randomBytes(6).toString("hex"),
    topicTitle: "Topic proof " + randomBytes(4).toString("hex"),
  });
  try {
    const basic = await request(
      {
        _: "createNewBasicGroupChat",
        user_ids: [],
        title: record.title,
        message_auto_delete_time: 0,
      },
      creationTimeout,
    );
    const basicId = groupId(basic.chat_id);
    // Recovery can delete the basic group when creation stops before the
    // upgrade. The upgraded chat and its supergroup have distinct IDs.
    save({ status: "basic-group-created", basicGroupId: String(basicId) });
    const upgraded = await request(
      { _: "upgradeBasicGroupChatToSupergroupChat", chat_id: basicId },
      creationTimeout,
    );
    if (upgraded.type?._ !== "chatTypeSupergroup" || upgraded.type.is_channel) {
      throw new Error("Telegram did not upgrade the fixture to a supergroup");
    }
    const id = groupId(upgraded.id);
    const supergroupId = positiveId(upgraded.type.supergroup_id);
    save({ status: "supergroup-created", groupId: String(id), supergroupId: String(supergroupId) });
    await request({
      _: "setChatMemberStatus",
      ...member(id, identity.sutBotId),
      status: { _: "chatMemberStatusMember", member_until_date: 0 },
    });
    save({ status: "bot-added" });
    await request({
      _: "toggleSupergroupIsForum",
      supergroup_id: supergroupId,
      is_forum: true,
      has_forum_tabs: true,
    });
    save({ status: "forum-enabled" });
    const forumTopicId = await createTopic(request, id, record.topicTitle);
    save({ status: "ready", forumTopicId, ok: true });
    return forumReceipt(record);
  } catch (error) {
    if (!record.basicGroupId && refused(error)) {
      record.creationRejected = true;
    }
    save({ status: "setup-failed", creationError: sendFailure(error) });
    throw error;
  }
}

async function verifyDeletion({ fixture: { record, save }, request }) {
  try {
    const id = groupId(record.groupId ?? record.basicGroupId);
    const remaining = await request({ _: "searchChatsOnServer", query: record.title, limit: 100 });
    if (remaining.chat_ids.includes(id)) {
      const type = record.deletionChatType;
      const basic = type["@type"] === "chatTypeBasicGroup";
      const group = basic
        ? await request({ _: "getBasicGroup", basic_group_id: positiveId(type.basic_group_id) })
        : await request({ _: "getSupergroup", supergroup_id: positiveId(type.supergroup_id) });
      const gone = basic
        ? group.is_active === false
        : ["chatMemberStatusLeft", "chatMemberStatusBanned"].includes(group.status._);
      if (!gone) {
        throw new Error("Deleted forum is still active");
      }
    }
    delete record.error;
    save({ status: "deleted", ok: true, deletionReadback: true });
  } catch (error) {
    save({ ok: false, error: sendFailure(error) });
  }
  return forumReceipt(record);
}

async function cleanupForum(ctx) {
  const {
    identity,
    request,
    fixture: { record, save },
    signal,
  } = ctx;
  if (["deleted", "not-created"].includes(record.status)) {
    return forumReceipt(record);
  }
  if (record.status === "deletion-pending-verification") {
    return verifyDeletion(ctx);
  }
  if (!record.groupId && !record.basicGroupId) {
    save({ creationUncertain: true });
    try {
      const exact = await searchGroups(request, record.title, () => {
        delete record.creationRejected;
        save({});
      });
      if (!exact.length && record.creationRejected) {
        delete record.creationUncertain;
        delete record.error;
        save({ status: "not-created", ok: true });
        return forumReceipt(record);
      }
      if (exact.length !== 1) {
        throw new Error(
          "Forum creation remains uncertain. Expected exactly one chat with the recorded title.",
        );
      }
      save({ groupId: String(groupId(exact[0].id)) });
    } catch (error) {
      save({ status: "uncertain-creation", ok: false, error: sendFailure(error) });
      return forumReceipt(record);
    }
  }
  const id = groupId(record.groupId ?? record.basicGroupId);
  const chat = await request({ _: "getChat", chat_id: id });
  groupChat(chat, id);
  const owner = await request({ _: "getChatMember", ...member(id, identity.testerUserId) });
  if (chat.title !== record.title || owner.status?._ !== "chatMemberStatusCreator") {
    throw new Error("Forum title or creator does not match the leased tester");
  }
  // Creator rights can arrive before Telegram allows deletion. Only this
  // propagation error is retried. Never replay a confirmed deletion.
  let deletion;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      deletion = await request({ _: "deleteChat", chat_id: id });
      break;
    } catch (error) {
      if (
        error.name !== "TDLibError" ||
        !error.message.includes("The chat can't be deleted") ||
        attempt === 4
      ) {
        throw error;
      }
      await delay(1000, undefined, { signal });
    }
  }
  if (deletion?._ !== "ok") {
    throw new Error("Forum deletion was not confirmed");
  }
  delete record.error;
  if (record.creationUncertain) {
    save({
      status: "deletion-pending-verification",
      deletion: toTdJson(deletion),
      deletionChatType: toTdJson(chat.type),
      ok: false,
    });
    return verifyDeletion(ctx);
  }
  save({ status: "deleted", ok: true, deletion: toTdJson(deletion) });
  return forumReceipt(record);
}

async function setMode({ request, env, signal, username, enabled }) {
  const bot = await request({ _: "searchPublicChat", username: "BotFather" });
  if (bot.type?._ !== "chatTypePrivate" || bot.id !== bot.type.user_id) {
    throw new Error("BotFather chat was not resolved");
  }
  const app = await request({
    _: "getMainWebApp",
    chat_id: bot.id,
    bot_user_id: bot.type.user_id,
    start_parameter: "",
    parameters: {
      _: "webAppOpenParameters",
      theme: null,
      application_name: "android",
      mode: { _: "webAppOpenModeFullSize" },
    },
  });
  const url = typeof app.url === "string" ? app.url : app.url?.url;
  if (!url || !env.TMPDIR) {
    throw new Error("Threaded mode requires a prepared run directory and Mini App");
  }
  // Keep the existing private-file contract with the browser helper. Its
  // stdout and errors stay private, including on shutdown and import failure.
  const file = join(env.TMPDIR, "botfather-" + randomBytes(12).toString("hex"));
  writeFileSync(file, url, { flag: "wx", mode: 0o600 });
  try {
    const helper = fileURLToPath(new URL("./botfather-threaded-mode.mjs", import.meta.url));
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [helper, file, username, enabled ? "on" : "off"],
      { env, signal, maxBuffer: 65536 },
    );
    return JSON.parse(stdout);
  } catch (error) {
    signal.throwIfAborted();
    const reason = error.stderr?.split("\n").findLast((line) => line.startsWith("BotFather "));
    throw new Error(reason || "BotFather Threaded Mode action failed");
  } finally {
    rmSync(file, { force: true });
  }
}

async function changeMode(ctx, enabled) {
  const { env, request, identity, signal, setThreadedMode = setMode } = ctx;
  const state = await setThreadedMode({
    env,
    request,
    signal,
    username: identity.sutUsername,
    enabled,
  });
  if (state.after !== enabled || typeof state.before !== "boolean") {
    throw new Error("BotFather Threaded Mode was not confirmed");
  }
  return { before: state.before, after: state.after };
}

async function selectedBot({ request, identity }) {
  const target = await request({ _: "searchPublicChat", username: identity.sutUsername });
  if (
    target.type?._ !== "chatTypePrivate" ||
    target.type.user_id !== target.id ||
    String(target.id) !== identity.sutBotId
  ) {
    throw new Error("Selected bot is not the leased SUT");
  }
  return target.id;
}

function directReceipt(record) {
  return fields(record, [
    "ok",
    "status",
    "chatId",
    "forumTopicId",
    "topicTitle",
    "threadedMode",
    "creationRejected",
    "creationError",
  ]);
}

async function prepareDirect(ctx) {
  const {
    request,
    identity,
    fixture: { record, start, save },
  } = ctx;
  const chatId = await selectedBot(ctx);
  start(identity, {
    status: "enabling",
    topicTitle: "OpenClaw QA DM " + randomBytes(6).toString("hex"),
  });
  const threadedMode = await changeMode(ctx, true);
  await request({ _: "getUserFullInfo", user_id: chatId });
  save({ threadedMode, chatId: String(chatId), status: "creating-topic" });
  try {
    const forumTopicId = await createTopic(request, chatId, record.topicTitle);
    save({ status: "ready", ok: true, forumTopicId });
    return directReceipt(record);
  } catch (error) {
    if (refused(error)) {
      if (error.code === 400) {
        Object.assign(record, { status: "creation-rejected", creationRejected: true });
      } else {
        record.creationRefused = true;
      }
    }
    save({ creationError: sendFailure(error) });
    throw error;
  }
}

async function removeTopic(ctx, chatId) {
  const {
    request,
    fixture: { record, save },
  } = ctx;
  await request({ _: "getUserFullInfo", user_id: chatId });
  if (record.forumTopicId == null) {
    const list = await request({
      _: "getForumTopics",
      chat_id: chatId,
      query: record.topicTitle,
      offset_date: 0,
      offset_message_id: 0,
      offset_forum_topic_id: 0,
      limit: 100,
    });
    const matches = list.topics.filter((t) => t.info.name === record.topicTitle);
    if (matches.length) {
      // Observed topics must not disappear from recovery evidence if deletion
      // fails and the next search returns an empty page.
      delete record.creationRefused;
      if (matches.length === 1) {
        record.forumTopicId = positiveId(matches[0].info.forum_topic_id);
      }
      save({});
    } else if (record.creationRefused) {
      save({ creationRejected: true });
      return;
    }
    if (record.forumTopicId == null) {
      throw new Error("DM topic creation remains uncertain. " + (record.creationError ?? ""));
    }
  }
  const result = await request({
    _: "deleteForumTopic",
    chat_id: chatId,
    forum_topic_id: positiveId(record.forumTopicId),
  });
  if (result?._ !== "ok") {
    throw new Error("Topic deletion was not confirmed");
  }
  save({ topicDeleted: true });
}

async function cleanupDirect(ctx) {
  const {
    fixture: { record, save },
  } = ctx;
  if (record.status === "restored") {
    return directReceipt(record);
  }
  if (
    record.sutUsername !== ctx.identity.sutUsername ||
    (record.chatId && record.chatId !== ctx.identity.sutBotId)
  ) {
    throw new Error("DM topic target changed during the lease");
  }
  const pending = record.chatId && !record.topicDeleted && !record.creationRejected;
  const chatId = pending ? await selectedBot(ctx) : undefined;
  const resuming = ["restoring", "mode-disabled"].includes(record.status);
  save({ ok: false, status: "restoring" });
  try {
    if (chatId !== undefined) {
      if (resuming) {
        save({ threadedMode: await changeMode(ctx, true) });
      }
      await removeTopic(ctx, chatId);
    }
  } finally {
    // A failed deletion must still disable topics. Mark recovery complete
    // only after both operations have succeeded under the same lease.
    save({ threadedMode: await changeMode(ctx, false), status: "mode-disabled" });
  }
  save({ ok: true, status: "restored" });
  return directReceipt(record);
}

export async function runFixture(ctx, chat) {
  const {
    identity,
    fixture: { cleanup, record },
  } = ctx;
  if (!/^[a-zA-Z0-9_]+$/u.test(identity.sutUsername)) {
    throw new Error("Fixture requires the SUT bot identity");
  }
  if (
    cleanup &&
    (record.testerUserId !== identity.testerUserId || record.sutBotId !== identity.sutBotId)
  ) {
    throw new Error("Fixture cleanup record belongs to a different lease identity");
  }
  if (ctx.fixture.kind === "dm-topic") {
    return cleanup ? cleanupDirect(ctx) : prepareDirect(ctx);
  }
  if (ctx.fixture.kind === "forum") {
    return cleanup ? cleanupForum(ctx) : prepareForum(ctx);
  }
  return cleanup ? cleanupGroup(ctx) : prepareGroup(ctx, chat);
}
