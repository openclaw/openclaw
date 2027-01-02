import { EventEmitter, on, once } from "node:events";
import { createInterface } from "node:readline";
import { duringWindow } from "./telegram-client.mjs";
import { confirmedMessages, verifyReplyTarget } from "./telegram-delivery.mjs";
import { messageRequest, normalizeMessage } from "./telegram-message.mjs";
import {
  authorizeTelegramUser,
  canSendToGroup,
  leasedTester,
  publicUser,
  resolveTelegramChat,
  telegramRequest,
} from "./telegram-user.mjs";

async function write(stream, value, signal) {
  signal.throwIfAborted();
  if (!stream.write(JSON.stringify(value) + "\n")) {
    await once(stream, "drain", { signal });
  }
}

async function startup({ client, user, values, expires, signal, diagnostics, connection }, chats) {
  let phase;
  function report(fields) {
    diagnostics.write(JSON.stringify({ type: "startup", phase, ...fields }) + "\n");
  }
  function enter(name) {
    phase = name;
    report();
  }
  const invoke = telegramRequest(client, signal, expires);
  async function request(query, timeout) {
    const method = query._;
    if (method !== "getChat" && method !== "loadChats") {
      return await invoke(query, timeout);
    }
    const start = performance.now();
    let outcome = "ok";
    try {
      return await invoke(query, timeout);
    } catch (error) {
      if (error.message === "Telegram action timed out") {
        outcome = "timeout";
        throw new Error("Timed out waiting for " + method, { cause: error });
      }
      outcome =
        error.code === 400 && error.message === "Chat not found" ? "chat-not-found" : "error";
      throw error;
    } finally {
      report({
        method,
        outcome,
        elapsedMs: Math.round(performance.now() - start),
        connectionState: connection(),
      });
    }
  }
  enter("authorize");
  const version = await duringWindow(
    (stop) => authorizeTelegramUser(client, user, stop),
    expires - performance.now(),
    signal,
  );
  if (!version) {
    throw new Error("The leased QA user is not authorized");
  }
  enter("selected-chat");
  const chatId = await resolveTelegramChat(request, values.chat ?? user.defaultChat);
  enter("identity");
  const me = await leasedTester(request, user);
  enter("selected-chat-access");
  await select(chats, request, chatId, me.id);
  for (const target of values["observe-chat"] ?? []) {
    enter("observer-chat");
    const id = await resolveTelegramChat(request, target, true, 30000);
    enter("observer-chat-access");
    await select(chats, request, id, me.id);
  }
  return { type: "ready", chatId, user: publicUser(me) };
}

async function select(chats, request, id, testerId) {
  if (!chats.has(id)) {
    await canSendToGroup(request, id, testerId);
    chats.set(id, { messages: new Map(), sent: new Set() });
  }
  return chats.get(id);
}

async function snapshot(state, input, request, users) {
  let message = input;
  const rich = message.content?._ === "messageRichMessage" && message.content.message;
  if (rich && !rich.is_full) {
    const full = await request({
      _: "getFullRichMessage",
      chat_id: message.chat_id,
      message_id: message.id,
    });
    if (full._ !== "richMessage" || full.is_full !== true) {
      throw new Error("getFullRichMessage did not return a complete rich message");
    }
    message = { ...message, content: { _: "messageRichMessage", message: full } };
  }
  const { raw, date, ...fields } = normalizeMessage(message, users);
  const { id, chat_id, sender_id, reply_to, topic_id, message_thread_id, reply_to_message_id } =
    message;
  state.messages.set(id, {
    id,
    chat_id,
    sender_id,
    reply_to,
    topic_id,
    message_thread_id,
    reply_to_message_id,
    date,
  });
  return {
    ...fields,
    timestamp: (date ?? 0) * 1000,
    botApiMessageId: Math.floor(id / 2 ** 20),
    forumTopicId: raw.topic_id?.forum_topic_id ?? null,
  };
}

async function observe({ chats, users, request }, update) {
  const state = chats.get(update.message?.chat_id ?? update.chat_id);
  if (!state) {
    return undefined;
  }
  if (update._ === "updateDeleteMessages") {
    if (update.is_permanent && !update.from_cache) {
      for (const id of update.message_ids) {
        state.messages.delete(id);
      }
    }
    return undefined;
  }
  const edit = update._ === "updateMessageContent";
  const original = edit ? state.messages.get(update.message_id) : update.message;
  if (!original || original.sending_state) {
    return undefined;
  }
  const message = edit ? { ...original, content: update.new_content } : original;
  try {
    return {
      type: "update",
      update: {
        kind: edit ? "edit" : "message",
        ...(await snapshot(state, message, request, users)),
      },
    };
  } catch (error) {
    if (error.code !== 400 || error.message !== "Message not found") {
      throw error;
    }
    state.messages.delete(message.id);
    return undefined;
  }
}

async function respond({ chats, request, ready, client, username, signal, users }, line) {
  let id = null;
  try {
    const command = JSON.parse(line);
    id = command?.id;
    if (typeof id !== "string" || !id) {
      throw new Error("serve command requires a string id");
    }
    const { method, text, forumTopicId, replyToMessageId } = command;
    if (method !== "send" || typeof text !== "string" || !text) {
      throw new Error("Expected a send command with text");
    }
    if (
      forumTopicId != null &&
      (!Number.isInteger(forumTopicId) || forumTopicId <= 0 || forumTopicId > 0x7fffffff)
    ) {
      throw new Error("serve forumTopicId must be a positive integer");
    }
    if (
      replyToMessageId != null &&
      (!Number.isSafeInteger(replyToMessageId) || replyToMessageId <= 0)
    ) {
      throw new Error("serve replyToMessageId must be a positive integer");
    }
    const chatId =
      command.chatId === undefined
        ? ready.chatId
        : await resolveTelegramChat(request, command.chatId);
    const state = await select(chats, request, chatId, ready.user.id);
    await verifyReplyTarget(request, chatId, replyToMessageId, forumTopicId);
    const [message] = await confirmedMessages({
      client,
      chatId,
      count: 1,
      forumTopicId,
      replyTo: replyToMessageId,
      signal,
      knownIds: state.sent,
      submissionMs: 30000,
      clock: Date.now,
      deadline: Date.now() + 60000,
      send: () =>
        client.invoke(
          messageRequest({
            chatId,
            username,
            action: { text, forumTopicId },
            replyTo: replyToMessageId,
          }),
        ),
    });
    return { type: "response", id, result: await snapshot(state, message, request, users) };
  } catch (error) {
    signal.throwIfAborted();
    const reason =
      error instanceof SyntaxError || error.name === "TDLibError"
        ? "Telegram command failed"
        : error.message;
    return { type: "response", id, error: reason };
  }
}

export async function serveTelegramUser({
  client,
  user,
  values,
  expires,
  signal: parent,
  input = process.stdin,
  output = process.stdout,
  diagnostics = process.stderr,
}) {
  const closed = new AbortController();
  const signal = AbortSignal.any([parent, closed.signal]);
  const chats = new Map();
  const users = new Map();
  let connectionState = "unknown";
  const queue = new EventEmitter();
  const jobs = on(queue, "job", { signal });
  function update(value) {
    if (value._ === "updateUser") {
      users.set(value.user.id, value.user.usernames?.active_usernames?.[0] ?? "");
    } else if (value._ === "updateConnectionState") {
      connectionState = value.state._;
    } else if (
      ["updateNewMessage", "updateMessageContent", "updateDeleteMessages"].includes(value._)
    ) {
      queue.emit("job", value);
    }
  }
  const close = () => closed.abort(new Error("TDLib closed while serving Telegram"));
  let lines;
  client.on("update", update);
  client.on("close", close);
  try {
    const ready = await startup(
      { client, user, values, expires, signal, diagnostics, connection: () => connectionState },
      chats,
    );
    const context = {
      request: telegramRequest(client, signal),
      ready,
      chats,
      users,
      client,
      signal,
      username: user.sutUsername,
    };
    await write(output, ready, signal);
    lines = createInterface({ input, crlfDelay: Infinity, terminal: false });
    lines.on("line", (line) => queue.emit("job", line));
    lines.on("error", (error) => closed.abort(error));
    lines.on("close", () => queue.emit("job", null));
    for await (const [job] of jobs) {
      signal.throwIfAborted();
      if (job === null) {
        break;
      }
      const next =
        typeof job === "string" ? await respond(context, job) : await observe(context, job);
      if (next) {
        await write(output, next, signal);
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    client.off("update", update);
    client.off("close", close);
    lines?.close();
    await jobs.return();
  }
}
