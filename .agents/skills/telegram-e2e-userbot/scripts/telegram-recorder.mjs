import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const timelineFields = [
  "elapsedMs",
  "kind",
  "messageId",
  "botApiMessageId",
  "textLen",
  "contentType",
  "senderId",
  "isSut",
  "isOutgoing",
  "replyToMessageId",
  "quoteText",
  "topicType",
  "topicId",
  "reactionText",
  "reactionCount",
  "actionType",
  "status",
  "buttonText",
  "durationMs",
  "error",
  "actionIndex",
  "sentMessageId",
  "replyToChatId",
];

// tdl exposes TDLib's JSON type discriminator as "_". Raw recorder artifacts
// keep the wire representation, including nested rich text and reaction types.
function toTdJson(value) {
  if (Array.isArray(value)) {
    return value.map(toTdJson);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key === "_" ? "@type" : key, toTdJson(item)]),
  );
}

function richText(node) {
  switch (node?.["@type"]) {
    case "richTextPlain":
      return node.text;
    case "richTextCustomEmoji":
      return node.alternative_text;
    case "richTextMathematicalExpression":
      return node.expression;
    case "richTexts":
      return node.texts.map(richText).join("");
    default:
      return node && typeof node === "object" ? richText(node.text) : "";
  }
}

function collectRichText(node, parts) {
  if (!node || typeof node !== "object") {
    return;
  }
  if (node["@type"]?.startsWith("richText")) {
    const text = richText(node);
    if (text) parts.push(text);
    return;
  }
  for (const child of Object.values(node)) collectRichText(child, parts);
}

function contentFields(content) {
  const contentType = content?.["@type"] ?? "";
  const rich = contentType === "messageRichMessage" ? content.message : null;
  const parts = [];
  if (rich) collectRichText(rich.blocks, parts);
  const text = content?.text?.text ?? content?.caption?.text ?? parts.join("\n");
  // The existing artifact measures Unicode code points, including astral characters.
  return { contentType, textLen: [...text].length, text, richMessageIsFull: rich?.is_full ?? null };
}

function replyFields(message) {
  const reply = message.reply_to;
  const topic = message.topic_id;
  return {
    replyToMessageId: reply?.message_id || message.reply_to_message_id || null,
    replyToChatId: reply?.chat_id ?? null,
    quoteText: reply?.quote?.text?.text ?? "",
    topicType: topic?.["@type"] ?? "",
    topicId:
      topic?.message_thread_id ||
      topic?.forum_topic_id ||
      topic?.direct_messages_chat_topic_id ||
      topic?.saved_messages_topic_id ||
      message.message_thread_id ||
      null,
  };
}

async function untilAborted(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  const interrupted = Promise.withResolvers();
  const abort = () => interrupted.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([promise, interrupted.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function sendText(client, chatId, username, action, replyTo) {
  const { text, forumTopicId } = action;
  const entities = [];
  if (username) {
    // The released matcher also folds Turkish dotted and dotless I, and
    // recognizes Unicode whitespace plus the four ASCII information separators.
    const name = username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[iİı]/giu, "[iİı]");
    // TDLib measures entity positions in UTF-16 units, as do JS match indexes.
    // Matching the whole targeted command keeps its mention out of the entity list.
    const pattern = new RegExp(
      "(?:(?<![^\\p{White_Space}\\u001c-\\u001f])/[A-Za-z0-9_İı]+)?@" +
        name +
        "(?![\\p{L}\\p{N}_])",
      "giu",
    );
    for (const match of text.matchAll(pattern)) {
      entities.push({
        _: "textEntity",
        offset: match.index,
        length: match[0].length,
        type: {
          _: match[0].startsWith("/") ? "textEntityTypeBotCommand" : "textEntityTypeMention",
        },
      });
    }
  }
  return client.invoke({
    _: "sendMessage",
    chat_id: chatId,
    topic_id:
      forumTopicId == null ? null : { _: "messageTopicForum", forum_topic_id: forumTopicId },
    reply_to: replyTo
      ? {
          _: "inputMessageReplyToMessage",
          message_id: replyTo,
          quote: null,
          checklist_task_id: 0,
          poll_option_id: "",
        }
      : null,
    options: {
      _: "messageSendOptions",
      disable_notification: true,
      from_background: false,
      scheduling_state: null,
    },
    reply_markup: null,
    input_message_content: {
      _: "inputMessageText",
      text: { _: "formattedText", text, entities },
      disable_web_page_preview: false,
      clear_draft: true,
    },
  });
}

class ScenarioError extends Error {}

async function confirmedMessages({
  client,
  chatId,
  count,
  forumTopicId,
  knownIds,
  send,
  clock,
  deadline,
  signal,
}) {
  // tdl gives each iterator its own queue. Subscribe before dispatch so an
  // early confirmation cannot be missed or consume a normal recorder update.
  const updates = client.iterUpdates();
  const timeout = new AbortController();
  const stop = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  const expired = new Error("Timed out waiting for Telegram message send confirmation");
  let timer;
  function arm(expires) {
    clearTimeout(timer);
    stop.throwIfAborted();
    const remaining = expires - clock();
    if (remaining <= 0) throw expired;
    timer = setTimeout(() => timeout.abort(expired), remaining);
  }
  try {
    arm(Math.min(deadline, clock() + 30_000));
    const response = await untilAborted(send(stop), stop);
    const messages = response?._ === "messages" ? response.messages : [response];
    if (
      !Array.isArray(messages) ||
      messages.length !== count ||
      messages.some(
        (m) =>
          m?._ !== "message" || m.chat_id !== chatId || !Number.isSafeInteger(m.id) || m.id <= 0,
      ) ||
      new Set(messages.map((m) => m.id)).size !== count
    )
      throw new Error("Telegram did not return every requested message");

    const pending = new Set(messages.filter((m) => m.sending_state).map((m) => m.id));
    const received = new Map();
    const confirmed = [];
    // Keep the submitted order even if later album members settle first.
    for (const message of messages) {
      let final = message;
      if (message.sending_state?._ === "messageSendingStateFailed") {
        throw new Error(sendFailure(message.sending_state.error));
      }
      if (message.sending_state) {
        const expires = Math.min(deadline, clock() + 30_000);
        arm(expires);
        while (!received.has(message.id)) {
          if (clock() >= expires) throw expired;
          const { done, value } = await untilAborted(updates.next(), stop);
          if (clock() >= expires) throw expired;
          if (done) throw new Error("TDLib closed before confirming the send");
          // TDLib can delete an in-flight message instead of reporting sendFailed.
          if (
            value._ === "updateDeleteMessages" &&
            value.chat_id === chatId &&
            !value.from_cache &&
            value.message_ids.some((id) => pending.has(id))
          ) {
            throw new Error("Telegram deleted a message before confirming its send");
          }
          if (
            (value._ === "updateMessageSendSucceeded" || value._ === "updateMessageSendFailed") &&
            value.message.chat_id === chatId &&
            pending.delete(value.old_message_id)
          )
            received.set(value.old_message_id, value);
        }
        const update = received.get(message.id);
        if (update._ === "updateMessageSendFailed") throw new Error(sendFailure(update.error));
        final = update.message;
      }
      if (
        final?._ !== "message" ||
        final.chat_id !== chatId ||
        !Number.isSafeInteger(final.id) ||
        final.id <= 0 ||
        final.sending_state ||
        knownIds.has(final.id) ||
        (forumTopicId != null &&
          (final.topic_id?._ !== "messageTopicForum" ||
            final.topic_id.forum_topic_id !== forumTopicId))
      )
        throw new Error("Cannot bind visible reply to an invalid native send receipt");
      knownIds.add(final.id);
      confirmed.push(final);
    }
    stop.throwIfAborted();
    if (clock() >= deadline) throw expired;
    return confirmed;
  } finally {
    clearTimeout(timer);
    await updates.return();
  }
}

function sendFailure(error) {
  // TDLib forbids displaying the message for error 406.
  return (error?.code !== 406 && error?.message) || "Telegram message send failed";
}

class TelegramRecorder {
  #client;
  #updates = [];
  #changed;
  #closed;
  #signal;
  #fd;
  #known = new Map();
  #clock;
  #chatId;
  #sut;

  events = [];

  constructor({ client, chatId, sutUserId, recordPath, signal, clock = Date.now }) {
    // tdl does not replay close to a listener registered after shutdown.
    if (client.isClosed()) throw new Error("TDLib closed before recording began");
    this.#client = client;
    this.#signal = signal;
    this.#chatId = chatId;
    this.#sut = sutUserId;
    this.#clock = clock;
    this.startedAt = clock();
    mkdirSync(dirname(recordPath), { recursive: true });
    this.#fd = openSync(recordPath, "w", 0o600);
    try {
      client.on("update", this.#capture);
      client.on("close", this.#finish);
    } catch (error) {
      client.off("update", this.#capture);
      closeSync(this.#fd);
      throw error;
    }
  }

  #capture = (update) => {
    if (
      this.#closed ||
      this.#signal?.aborted ||
      (update.message?.chat_id ?? update.chat_id) !== this.#chatId
    )
      return;
    // Capture the arrival time while the driver is awaiting a confirmation.
    // A timeout must still drain all chat updates received within the window.
    this.#updates.push({ update, at: this.#clock() });
    this.#changed?.resolve();
  };

  #finish = () => {
    // Receipt settlement can finish after the observation deadline. The close
    // event's arrival decides whether the recording actually lost any time.
    this.#closed ??= {
      at: this.#clock(),
      error: new Error("TDLib closed before the recording window ended"),
    };
    this.#changed?.resolve();
  };

  closureBefore(deadline) {
    return this.#closed?.at < deadline ? this.#closed.error : undefined;
  }

  #drainReceived(deadline) {
    for (const { at, update } of this.#updates) {
      if (at < deadline) this.#ingest(toTdJson(update));
    }
    this.#updates.length = 0;
  }

  close(drainBefore) {
    this.#client.off("update", this.#capture);
    this.#client.off("close", this.#finish);
    try {
      if (drainBefore !== undefined) this.#drainReceived(drainBefore);
    } finally {
      closeSync(this.#fd);
    }
  }

  async observeUntil(deadline, signal, accept) {
    while (true) {
      signal?.throwIfAborted();
      const next = this.#updates[0];
      if (next?.at < deadline) {
        this.#updates.shift();
        const cursor = this.events.length;
        this.#ingest(toTdJson(next.update));
        if (accept && this.#clock() < deadline) {
          const matched = this.events.slice(cursor).find(accept);
          if (matched) return matched;
        }
        continue;
      }
      const remaining = deadline - this.#clock();
      if (remaining <= 0 || next || this.#closed) return;
      this.#changed = Promise.withResolvers();
      const timer = new AbortController();
      try {
        const timedOut = await Promise.race([
          this.#changed.promise,
          delay(remaining, true, {
            signal: signal ? AbortSignal.any([signal, timer.signal]) : timer.signal,
          }),
        ]);
        if (timedOut && !this.#updates.length) return;
      } finally {
        timer.abort();
        this.#changed = undefined;
      }
    }
  }

  #append(kind, messageId, fields, raw) {
    const event = {
      elapsedMs: this.#clock() - this.startedAt,
      kind,
      messageId,
      // TDLib message IDs are int53. A JS bit shift would truncate them to int32.
      botApiMessageId: Number.isSafeInteger(messageId) ? Math.floor(messageId / 2 ** 20) : null,
      ...fields,
    };
    writeFileSync(this.#fd, JSON.stringify({ ...event, raw }) + "\n");
    this.events.push(event);
    return event;
  }

  #sender(sender) {
    const senderId = sender?.user_id || sender?.chat_id || null;
    return { senderId, isSut: this.#sut != null && senderId === this.#sut };
  }

  #ingest(update) {
    const messageId = update.message_id ?? null;
    const known = this.#known.get(messageId);
    switch (update["@type"]) {
      case "updateNewMessage": {
        const message = update.message;
        if (Number.isInteger(message.date) && message.date < Math.floor(this.startedAt / 1000) - 2)
          return;
        const fields = {
          ...this.#sender(message.sender_id),
          isOutgoing: Boolean(message.is_outgoing),
          ...replyFields(message),
        };
        this.#known.set(message.id, fields);
        this.#append(
          "message",
          message.id,
          { ...fields, ...contentFields(message.content) },
          update,
        );
        break;
      }
      case "updateMessageContent":
        this.#append("edit", messageId, { ...known, ...contentFields(update.new_content) }, update);
        break;
      case "updateMessageEdited":
        this.#append(
          "edit-meta",
          messageId,
          {
            ...known,
            editDate: update.edit_date ?? null,
            hasReplyMarkup: Boolean(update.reply_markup && Object.keys(update.reply_markup).length),
          },
          update,
        );
        break;
      case "updateDeleteMessages":
        if (!update.from_cache) {
          for (const id of update.message_ids) {
            this.#append(
              "delete",
              id,
              { ...this.#known.get(id), isPermanent: Boolean(update.is_permanent) },
              update,
            );
          }
        }
        break;
      case "updateMessageInteractionInfo": {
        const reactions = update.interaction_info?.reactions?.reactions ?? [];
        this.#append(
          "reaction",
          messageId,
          {
            ...known,
            reactionText: reactions.map((r) => r.type?.emoji ?? "").join(""),
            reactionCount: reactions.reduce((total, r) => total + r.total_count, 0),
            reactionTypes: reactions.map((r) => r.type),
          },
          update,
        );
        break;
      }
      case "updateChatAction":
        this.#append(
          "typing",
          null,
          { ...this.#sender(update.sender_id), action: update.action?.["@type"] ?? "" },
          update,
        );
        break;
    }
  }

  actionFailure(index, barrierDir, fields, error) {
    const failure = this.#append(
      "action",
      null,
      { actionIndex: index, ...fields, status: "failed", error: sendFailure(error) },
      null,
    );
    if (barrierDir) publishState(join(barrierDir, "action-failure.json"), failure);
    return new ScenarioError(failure.error, { cause: error });
  }

  async observeSend({ index, action, send, replyTo, barrierDir, deadline, signal, previousIds }) {
    // A previous send can settle after this action's scheduled time. Consume
    // everything already received before dispatch, including same-tick updates.
    this.#drainReceived(deadline);
    const knownIds = new Set([...this.#known.keys(), ...previousIds]);
    let messages;
    try {
      messages = await confirmedMessages({
        client: this.#client,
        chatId: this.#chatId,
        count: action.photos?.length || 1,
        forumTopicId: action.forumTopicId,
        knownIds,
        send,
        clock: this.#clock,
        deadline,
        signal,
      });
    } catch (error) {
      signal?.throwIfAborted();
      throw this.actionFailure(
        index,
        barrierDir,
        { actionType: "send", sendOutcome: "unknown" },
        this.closureBefore(deadline) ?? error,
      );
    }
    signal?.throwIfAborted();
    const ids = messages.map((message) => message.id);
    const first = messages[0];
    const context = replyFields(toTdJson(first));
    this.#append(
      "action",
      first.id,
      {
        actionType: "send",
        actionIndex: index,
        status: "completed",
        text: action.text,
        ...(action.photo ? { photo: action.photo } : {}),
        ...(action.photos ? { photos: action.photos, messageIds: ids } : {}),
        ...(action.awaitReply ? context : replyTo ? { replyToMessageId: replyTo } : {}),
      },
      null,
    );
    previousIds.push(...ids);
    if (!action.awaitReply) return;
    const reply = await this.observeUntil(
      deadline,
      signal,
      (event) =>
        ["message", "edit"].includes(event.kind) &&
        event.isSut &&
        !event.isOutgoing &&
        Number.isSafeInteger(event.messageId) &&
        event.messageId > 0 &&
        !knownIds.has(event.messageId) &&
        event.text === action.awaitReply.text &&
        event.richMessageIsFull !== false &&
        event.topicType === context.topicType &&
        event.topicId === context.topicId &&
        (event.replyToMessageId == null || event.replyToMessageId === first.id) &&
        (!action.awaitReply.requireQuote || event.replyToMessageId === first.id) &&
        (!event.replyToChatId || event.replyToChatId === this.#chatId),
    );
    if (!reply) {
      throw this.actionFailure(
        index,
        barrierDir,
        { actionType: "awaitReply", sentMessageId: first.id },
        this.closureBefore(deadline) ??
          new Error("No matching visible reply before the recording deadline"),
      );
    }
    const receipt = this.#append(
      "action",
      reply.messageId,
      {
        actionType: "awaitReply",
        actionIndex: index,
        sentMessageId: first.id,
        status: "completed",
        text: reply.text,
        replyToMessageId: reply.replyToMessageId,
        replyToChatId: reply.replyToChatId,
        quoteText: reply.quoteText,
        topicType: reply.topicType,
        topicId: reply.topicId,
      },
      null,
    );
    if (barrierDir) publishState(join(barrierDir, String(index)), receipt);
  }

  summary() {
    const result = {
      totals: {},
      sutTotals: {},
      timeline: [],
      revisionTexts: [],
      sutRevisionTexts: [],
      actions: [],
    };
    for (const event of this.events) {
      result.totals[event.kind] = (result.totals[event.kind] ?? 0) + 1;
      if (event.isSut) result.sutTotals[event.kind] = (result.sutTotals[event.kind] ?? 0) + 1;
      result.timeline.push(
        Object.fromEntries(timelineFields.map((key) => [key, event[key] ?? null])),
      );
      if (event.kind === "action") result.actions.push(event);
      if (event.kind === "message" || event.kind === "edit") {
        result.revisionTexts.push(event.text);
        if (event.isSut) result.sutRevisionTexts.push(event.text);
      }
    }
    return result;
  }
}

function publishState(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const pending = join(dirname(path), "." + basename(path) + "." + process.pid + ".tmp");
  const fd = openSync(pending, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(data) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(pending, path);
  } finally {
    rmSync(pending, { force: true });
  }
}

export async function recordSelectedChat({
  client,
  chatId,
  sutUserId,
  sutUsername = "",
  recordPath,
  outputPath,
  seconds,
  signal,
  readyPath,
  requireDmPeer = false,
  clock = Date.now,
  barrierDir,
  actions,
  send,
}) {
  signal?.throwIfAborted();
  if (requireDmPeer && !readyPath) throw new Error("Private peer proof requires a ready file");
  if (actions?.some((action) => action.type !== "send")) {
    throw new Error("This recorder requires a qualified action owner for the selected scenario");
  }
  if (
    !send &&
    actions?.some(
      (a) =>
        typeof a.text !== "string" ||
        a.photo ||
        a.photos?.length ||
        a.replyToSut ||
        (a.forumTopicId != null && (!Number.isSafeInteger(a.forumTopicId) || a.forumTopicId < 1)),
    )
  ) {
    throw new Error(
      "Native text sends require text and a valid target. Media and SUT replies require a qualified action owner.",
    );
  }
  const username = sutUsername.replace(/^@+/u, "");
  const dispatch =
    send ?? ((action, replyTo) => sendText(client, chatId, username, action, replyTo));
  const recorder = new TelegramRecorder({ client, chatId, sutUserId, recordPath, signal, clock });
  const sentIds = [];
  let actionError;
  let admitted = false;
  const deadline = recorder.startedAt + seconds * 1000;
  try {
    if (readyPath) {
      const data = { schemaVersion: 1, startedAtUnixMs: recorder.startedAt, chatId };
      if (requireDmPeer) {
        const chat = await untilAborted(client.invoke({ _: "getChat", chat_id: chatId }), signal);
        if (
          !Number.isSafeInteger(sutUserId) ||
          sutUserId <= 0 ||
          chat.type?._ !== "chatTypePrivate" ||
          chat.type.user_id !== sutUserId
        ) {
          throw new Error("Proof recorder requires the selected SUT private chat");
        }
        Object.assign(data, { chatType: "private", peerUserId: chat.type.user_id });
      }
      signal?.throwIfAborted();
      const closed = recorder.closureBefore(Infinity);
      if (closed) throw closed;
      publishState(readyPath, data);
    }
    admitted = true;
    // Artifact indexes refer to the original scenario even when due times differ.
    const scheduled = Array.from((actions ?? []).entries()).sort(([, a], [, b]) => a.atMs - b.atMs);
    for (const [index, scheduledAction] of scheduled) {
      const due = Math.min(deadline, recorder.startedAt + scheduledAction.atMs);
      await recorder.observeUntil(due, signal);
      signal?.throwIfAborted();
      const closed = recorder.closureBefore(deadline);
      if (closed) {
        actionError = recorder.actionFailure(
          index,
          barrierDir,
          { actionType: "send", sendOutcome: "not-sent" },
          closed,
        ).message;
        break;
      }
      if (due === deadline || clock() >= deadline) {
        if (actions.some((a) => a.awaitReply)) {
          actionError = recorder.actionFailure(
            index,
            barrierDir,
            { actionType: "awaitReply", sentMessageId: null },
            new Error("Scenario ended before the next send and visible reply"),
          ).message;
        }
        break;
      }
      const text = scheduledAction.text
        ?.replaceAll("{run}", "USER-E2E-" + Math.trunc(clock() / 1000))
        .replaceAll("{sut}", () => username);
      const action = text === scheduledAction.text ? scheduledAction : { ...scheduledAction, text };
      const replyTo = action.replyToPrevious ? sentIds.at(-1) : undefined;
      try {
        await recorder.observeSend({
          index,
          action,
          send: (sendSignal) => dispatch(action, replyTo, { signal: sendSignal, deadline }),
          replyTo,
          barrierDir,
          deadline,
          signal,
          previousIds: sentIds,
        });
      } catch (error) {
        if (!(error instanceof ScenarioError)) throw error;
        actionError = error.message;
        break;
      }
    }
    await recorder.observeUntil(deadline, signal);
  } finally {
    recorder.close(admitted && signal?.aborted ? deadline : undefined);
  }
  const incomplete = recorder.closureBefore(deadline);
  const summary = {
    ...recorder.summary(),
    recordingComplete: !incomplete,
    ...(incomplete ? { recordingError: incomplete.message } : {}),
    chatId: String(chatId),
    sentMessageId: sentIds[0] ?? null,
    sentMessageIds: sentIds,
    sentAction: actions ? { type: "scenario", count: sentIds.length, messageIds: sentIds } : null,
    recordPath,
    ...(actionError ? { actionError } : {}),
  };
  if (outputPath) {
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, JSON.stringify(summary, null, 2) + "\n", { mode: 0o600 });
  }
  return summary;
}
