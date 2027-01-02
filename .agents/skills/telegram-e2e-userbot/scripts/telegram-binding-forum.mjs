import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { duringWindow } from "./telegram-client.mjs";
import {
  creationTimeout,
  fixtureFile,
  refused,
  requestForumTopic,
  searchGroups,
  selectedBot,
} from "./telegram-fixture.mjs";
import { contentFields, toTdJson } from "./telegram-message.mjs";

function requireFact(ok, code) {
  if (!ok) {
    throw Object.assign(new Error(code), { bindingCode: code });
  }
}

const now = () => Math.floor(Date.now() / 1000);
const topicIdValid = (value) => Number.isInteger(value) && value > 0 && value <= 0x7fffffff;
const positive = (value) => Number.isSafeInteger(value) && value > 0;

async function membership(request, chatId, userId) {
  const member = await request({
    _: "getChatMember",
    chat_id: chatId,
    member_id: { _: "messageSenderUser", user_id: Number(userId) },
  });
  return member.status;
}

async function readTopic(request, chatId, topicId, name) {
  requireFact(topicIdValid(topicId), "INVALID_TOPIC_ID");
  const topic = await request({ _: "getForumTopic", chat_id: chatId, forum_topic_id: topicId });
  requireFact(
    topic?._ === "forumTopic" &&
      topic.info?.forum_topic_id === topicId &&
      (name === undefined || topic.info.name === name),
    "LEASED_TOPIC_NOT_CONFIRMED",
  );
  return topic.info;
}

async function readForum({ request, identity }, chatId, record) {
  requireFact(positive(-chatId), "INVALID_FORUM_ID");
  const chat = await request({ _: "getChat", chat_id: chatId });
  const type = chat.type;
  requireFact(
    chat.id === chatId &&
      type?._ === "chatTypeSupergroup" &&
      type.is_channel === false &&
      positive(type.supergroup_id),
    "LEASED_FORUM_NOT_SUPERGROUP",
  );
  const tester = await membership(request, chatId, identity.testerUserId);
  const creator = tester._ === "chatMemberStatusCreator" && tester.is_member === true;
  if (record) {
    const receipt = record.creationReceipt;
    requireFact(
      creator &&
        receipt?.chatId === chat.id &&
        receipt.title === chat.title &&
        receipt.type?.["@type"] === "chatTypeSupergroup" &&
        receipt.type.is_channel === false &&
        receipt.type.supergroup_id === type.supergroup_id &&
        record.supergroupId === type.supergroup_id &&
        record.title === chat.title &&
        record.creationIntent?.title === chat.title,
      "OWNED_FORUM_CURRENT_CHAT_MISMATCH",
    );
  }
  requireFact(
    creator ||
      (tester._ === "chatMemberStatusAdministrator" && tester.rights?.can_delete_messages === true),
    "LEASED_USER_CANNOT_CLEAN_SUT_REPLIES",
  );
  return chat;
}

async function verifyForum(ctx, chatId, topicId, record) {
  const { request, identity } = ctx;
  const chat = await readForum(ctx, chatId, record);
  const group = await request({ _: "getSupergroup", supergroup_id: chat.type.supergroup_id });
  requireFact(
    group.is_forum === true && group.is_channel === false && group.id === chat.type.supergroup_id,
    "LEASED_CHAT_NOT_FORUM",
  );
  const info = await readTopic(request, chatId, topicId, record?.topicTitle);
  requireFact(info.is_closed !== true, "LEASED_TOPIC_CLOSED");
  const bot = await membership(request, chatId, identity.sutBotId);
  const member =
    bot._ === "chatMemberStatusMember" ||
    (bot._ === "chatMemberStatusRestricted" &&
      bot.is_member === true &&
      bot.permissions?.can_send_basic_messages === true);
  requireFact(
    bot._ === "chatMemberStatusAdministrator" ||
      (member && chat.permissions?.can_send_basic_messages === true),
    "LEASED_SUT_NOT_WRITABLE",
  );
  return { ok: true, forumVerified: true, topicVerified: true, cleanupPermissionVerified: true };
}

async function prepare(ctx, { record, start, save }, runId) {
  const { identity, request } = ctx;
  const userId = await selectedBot(ctx);
  const nonce = randomBytes(6).toString("hex");
  const creation = {
    _: "createNewSupergroupChat",
    title: "OpenClaw binding " + runId + " " + nonce,
    is_channel: false,
    is_forum: false,
    description: "Run-owned Telegram Test Server binding proof.",
    location: null,
    message_auto_delete_time: 0,
    for_import: false,
  };
  start(
    { testerUserId: identity.testerUserId, sutBotId: identity.sutBotId },
    {
      schemaVersion: 1,
      environment: "test",
      runId,
      title: creation.title,
      topicTitle: "Binding proof " + nonce,
      creationIntent: toTdJson(creation),
      createdAtUnixSeconds: now(),
      status: "creating-supergroup",
      pending: creation._,
    },
  );
  try {
    const chat = await request(creation, creationTimeout);
    const chatId = chat.id;
    const supergroupId = chat.type?.supergroup_id;
    save({
      chatId,
      supergroupId,
      creationReceipt: { chatId, type: toTdJson(chat.type), title: chat.title },
      status: "supergroup-returned",
      pending: null,
    });
    await readForum(ctx, chatId, record);
    save({ status: "adding-leased-sut", pending: "addChatMember" });
    const added = await request({
      _: "addChatMember",
      chat_id: chatId,
      user_id: userId,
      forward_limit: 0,
    });
    save({ addMemberReceipt: toTdJson(added), status: "member-response", pending: null });
    requireFact(
      added._ === "failedToAddMembers" &&
        Array.isArray(added.failed_to_add_members) &&
        added.failed_to_add_members.length === 0,
      "LEASED_SUT_ADD_NOT_CONFIRMED",
    );
    save({ status: "enabling-forum", pending: "toggleSupergroupIsForum" });
    const enabled = await request({
      _: "toggleSupergroupIsForum",
      supergroup_id: supergroupId,
      is_forum: true,
      has_forum_tabs: true,
      has_forum_sidebar: false,
    });
    save({ forumReceipt: toTdJson(enabled), status: "forum-response", pending: null });
    requireFact(enabled._ === "ok", "FORUM_ENABLE_NOT_CONFIRMED");
    save({ status: "creating-topic", pending: "createForumTopic" });
    const topic = await requestForumTopic(request, chatId, record.topicTitle);
    const topicId = topic.forum_topic_id;
    const confirmed =
      topic._ === "forumTopicInfo" && topicIdValid(topicId) && topic.name === record.topicTitle;
    save({
      topicId,
      topicReceipt: toTdJson(topic),
      status: "topic-returned",
      pending: null,
      creationUncertain: !confirmed,
    });
    requireFact(confirmed, "CREATED_TOPIC_IDENTITY_UNCONFIRMED");
    await verifyForum(ctx, chatId, topicId, record);
    save({ status: "ready", readyAtUnixSeconds: now() });
    return { ok: true, owned: true, chatId: String(chatId), topicId };
  } catch (error) {
    const failure = {
      method: record.pending ?? "",
      code: Number.isInteger(error.code) ? error.code : null,
      timedOut: error.message === "Telegram action timed out",
    };
    const retry = /(?:retry after\s+|FLOOD_WAIT_)(\d+)/iu.exec(error.message);
    if (retry) {
      failure.retryAfterSeconds = Number(retry[1]);
    }
    if (["createNewSupergroupChat", "createForumTopic"].includes(record.pending)) {
      save(
        refused(error)
          ? { failure, status: record.pending + "-refused", pending: null }
          : { failure, creationUncertain: true },
      );
    } else {
      save({ failure });
    }
    throw error;
  }
}

async function cleanupOwned(ctx, { record, save }) {
  if (record.status === "deleted" && record.deletionReceipt?.["@type"] === "ok") {
    return { ok: true, deleted: 0, groupDeleted: true, alreadyConfirmed: true };
  }
  const ambiguous = "OWNED_FORUM_UNCERTAIN_OPERATION_REQUIRES_RECONCILIATION";
  requireFact(
    !record.creationUncertain &&
      !["createNewSupergroupChat", "createForumTopic", "deleteChat"].includes(record.pending),
    ambiguous,
  );
  if (record.status === "createNewSupergroupChat-refused") {
    const found = await searchGroups(ctx.request, record.title, () =>
      save({ creationUncertain: true }),
    );
    requireFact(found.length === 0, ambiguous);
    return { ok: true, deleted: 0, reason: "creation-refused" };
  }
  const { chatId, topicId } = record;
  const chat = await readForum(ctx, chatId, record);
  requireFact(chat.can_be_deleted_for_all_users === true, "OWNED_FORUM_DELETE_RIGHT_NOT_CONFIRMED");
  if (topicId != null) {
    requireFact(
      record.topicReceipt?.forum_topic_id === topicId &&
        record.topicReceipt.name === record.topicTitle,
      "OWNED_TOPIC_CLEANUP_IDENTITY_MISMATCH",
    );
    await readTopic(ctx.request, chatId, topicId, record.topicTitle);
  }
  save({ status: "deleting-owned-group", pending: "deleteChat" });
  const deleted = await ctx.request({ _: "deleteChat", chat_id: chatId });
  requireFact(deleted._ === "ok", "OWNED_FORUM_DELETION_UNCONFIRMED");
  save({
    status: "deleted",
    pending: null,
    deletionReceipt: toTdJson(deleted),
    deletedAtUnixSeconds: now(),
  });
  return { ok: true, deleted: 0, groupDeleted: true, topicRemovedWithGroup: topicId != null };
}

function sharedReceipts(spec, identity) {
  const allowed = new Set(spec.userTexts);
  const acks = new Set(
    ["PARENT", "CHILD", "BEFORE", "AFTER"].map(
      (phase) => "TELEGRAM_BINDING_ACK_" + phase + "_" + spec.runId,
    ),
  );
  const receipts = new Map();
  const latest = new Map();
  requireFact(statSync(spec.eventsPath).size <= 128 * 1024 * 1024, "EVENT_EVIDENCE_OVER_BOUND");
  for (const line of readFileSync(spec.eventsPath, "utf8").split("\n")) {
    if (!line) {
      continue;
    }
    requireFact(line.length <= 4 * 1024 * 1024, "OVERSIZED_EVENT_REQUIRES_INSPECTION");
    const event = JSON.parse(line);
    const id = event.messageId;
    if (event.kind === "action" && event.actionType === "send") {
      requireFact(
        event.status === "completed" && allowed.has(event.text) && !receipts.has(id),
        "UNCERTAIN_SEND_REQUIRES_RECONCILIATION",
      );
      receipts.set(id, { sender: Number(identity.testerUserId), text: event.text });
    } else if (event.isSut === true && (event.kind === "message" || event.kind === "edit")) {
      if (
        event.topicType === "messageTopicForum" &&
        topicIdValid(event.topicId) &&
        event.topicId !== spec.topicId
      ) {
        continue;
      }
      latest.set(id, event.text);
    } else if (event.kind === "delete" && event.isPermanent === true) {
      latest.delete(id);
    }
  }
  for (const [id, text] of latest) {
    requireFact(
      typeof text === "string" && acks.has(text.trim()) && !receipts.has(id),
      "UNMATCHED_SUT_MESSAGE_REQUIRES_INSPECTION",
    );
    receipts.set(id, { sender: Number(identity.sutBotId), text });
  }
  requireFact(receipts.size <= 16 && [...receipts.keys()].every(positive), "INVALID_RUN_RECEIPTS");
  return receipts;
}

async function cleanupShared({ identity, client, request, signal }, spec) {
  if (!existsSync(spec.eventsPath)) {
    return { ok: true, deleted: 0, reason: "recorder-never-started" };
  }
  requireFact(
    existsSync(spec.summaryPath) &&
      JSON.parse(readFileSync(spec.summaryPath, "utf8")).recordingComplete === true,
    "INCOMPLETE_RECORDING_REQUIRES_RECONCILIATION",
  );
  const receipts = sharedReceipts(spec, identity);
  if (!receipts.size) {
    return { ok: true, deleted: 0, reason: "no-run-messages" };
  }
  const chatId = Number(spec.chatId);
  const query = (id) => ({ _: "getMessage", chat_id: chatId, message_id: id });
  for (const [id, { sender, text }] of receipts) {
    const message = await request(query(id));
    requireFact(
      message.id === id &&
        message.chat_id === chatId &&
        message.sender_id?._ === "messageSenderUser" &&
        message.sender_id.user_id === sender &&
        message.date >= spec.notBeforeUnixSeconds &&
        message.topic_id?._ === "messageTopicForum" &&
        message.topic_id.forum_topic_id === spec.topicId &&
        contentFields(toTdJson(message.content)).text === text,
      "RUN_RECEIPT_OWNERSHIP_MISMATCH",
    );
    const properties = await request({
      _: "getMessageProperties",
      chat_id: chatId,
      message_id: id,
    });
    requireFact(properties.can_be_deleted_for_all_users === true, "RUN_RECEIPT_NOT_DELETABLE");
  }
  const pending = new Set(receipts.keys());
  const { promise: observed, resolve: finish } = Promise.withResolvers();
  function update(event) {
    if (
      event._ === "updateDeleteMessages" &&
      event.chat_id === chatId &&
      event.is_permanent === true &&
      event.from_cache === false
    ) {
      for (const id of event.message_ids) {
        pending.delete(id);
      }
      if (!pending.size) {
        finish();
      }
    }
  }
  client.on("update", update);
  try {
    const result = await request({
      _: "deleteMessages",
      chat_id: chatId,
      message_ids: [...receipts.keys()],
      revoke: true,
    });
    requireFact(result._ === "ok", "DELETE_NOT_ACCEPTED");
    await duringWindow(() => observed, 30_000, signal);
  } finally {
    client.off("update", update);
  }
  for (const id of receipts.keys()) {
    try {
      await request(query(id));
    } catch (error) {
      if (error.name === "TDLibError" && error.code === 404) {
        continue;
      }
      throw error;
    }
    requireFact(false, "DELETED_MESSAGE_STILL_READABLE");
  }
  return { ok: true, deleted: receipts.size, permanentDeletionObserved: true, readback404: true };
}

function bindingChatId(spec, mode) {
  const chatId = Number(spec.chatId);
  requireFact(
    typeof spec.owned === "boolean" && /^upgrade-[0-9a-f]{12}$/u.test(spec.runId),
    "INVALID_UPGRADE_FIXTURE",
  );
  if (mode !== "prepare" && !(mode === "cleanup" && spec.owned && spec.chatId === null)) {
    requireFact(
      positive(-chatId) && String(chatId) === spec.chatId && topicIdValid(spec.topicId),
      "INVALID_UPGRADE_FIXTURE",
    );
  }
  return chatId;
}

function checkOwnedBinding(record, spec, chatId, identity) {
  requireFact(
    record.environment === "test" &&
      record.runId === spec.runId &&
      record.testerUserId === identity.testerUserId &&
      record.sutBotId === identity.sutBotId &&
      (spec.chatId === null || (record.chatId === chatId && record.topicId === spec.topicId)),
    "OWNED_FORUM_RECEIPT_IDENTITY_MISMATCH",
  );
}

export function verifySettledBinding(spec, cleanup, identity, { record, eventsPath, summary }) {
  const chatId = bindingChatId(spec, "cleanup");
  const uncertain = "RECEIPT_CLEANUP_UNCONFIRMED";
  if (spec.owned) {
    if (!record) {
      requireFact(
        cleanup.reason === "creation-intent-never-written" && !cleanup.groupDeleted,
        uncertain,
      );
      return;
    }
    checkOwnedBinding(record, spec, chatId, identity);
    requireFact(!record.creationUncertain && record.pending === null, uncertain);
    if (cleanup.groupDeleted === true) {
      requireFact(
        record.status === "deleted" && record.deletionReceipt?.["@type"] === "ok",
        uncertain,
      );
    } else {
      requireFact(
        cleanup.reason === "creation-refused" &&
          record.status === "createNewSupergroupChat-refused",
        uncertain,
      );
    }
    return;
  }
  requireFact(!record, uncertain);
  if (!eventsPath) {
    requireFact(
      !summary && cleanup.reason === "recorder-never-started" && cleanup.deleted === 0,
      uncertain,
    );
    return;
  }
  requireFact(summary?.recordingComplete === true, uncertain);
  const receipts = sharedReceipts({ ...spec, eventsPath }, identity);
  requireFact(
    receipts.size === cleanup.deleted &&
      (receipts.size > 0 || cleanup.reason === "no-run-messages"),
    uncertain,
  );
}

async function binding(ctx, mode, path) {
  const spec = JSON.parse(readFileSync(path, "utf8"));
  const chatId = bindingChatId(spec, mode);
  if (!spec.owned) {
    requireFact(mode !== "prepare", "CANNOT_CREATE_SHARED_FORUM");
    return mode === "verify" ? verifyForum(ctx, chatId, spec.topicId) : cleanupShared(ctx, spec);
  }
  const receipt = join(dirname(path), "owned-forum.json");
  requireFact(
    !lstatSync(receipt + ".next", { throwIfNoEntry: false }),
    "OWNED_FORUM_INTENT_WRITE_UNCONFIRMED",
  );
  const state = fixtureFile(receipt, mode !== "prepare", "binding");
  if (mode === "prepare") {
    requireFact(
      spec.chatId === null && spec.topicId === null,
      "OWNED_FORUM_PREPARATION_ALREADY_ATTEMPTED",
    );
    return await prepare(ctx, state, spec.runId);
  }
  if (!state) {
    requireFact(
      mode === "cleanup" && spec.chatId === null,
      "OWNED_FORUM_RECEIPT_MISSING_AFTER_PREPARATION",
    );
    return { ok: true, deleted: 0, reason: "creation-intent-never-written" };
  }
  const { record } = state;
  checkOwnedBinding(record, spec, chatId, ctx.identity);
  if (mode === "verify") {
    requireFact(record.status === "ready", "OWNED_FORUM_PREPARATION_INCOMPLETE");
    return await verifyForum(ctx, chatId, spec.topicId, record);
  }
  return await cleanupOwned(ctx, state);
}

export async function runBindingForum(ctx, mode, path) {
  try {
    requireFact(["prepare", "verify", "cleanup"].includes(mode), "UNKNOWN_PROOF_OPERATION");
    return await binding(ctx, mode, path);
  } catch (error) {
    return {
      ok: false,
      code: error.bindingCode ?? "TDLIB_OPERATION_FAILED",
      tdlibCode: Number.isInteger(error.code) ? error.code : null,
    };
  }
}
