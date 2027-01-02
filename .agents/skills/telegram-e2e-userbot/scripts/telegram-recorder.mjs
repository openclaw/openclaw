import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseScenario } from "./scenario.mjs";
import { duringWindow, untilAborted } from "./telegram-client.mjs";
import { forwardRequest, inputQuote, messageRequest, photoFile } from "./telegram-message.mjs";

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
    if (text) {
      parts.push(text);
    }
    return;
  }
  for (const child of Object.values(node)) {
    collectRichText(child, parts);
  }
}

function contentFields(content) {
  const contentType = content?.["@type"] ?? "";
  const rich = contentType === "messageRichMessage" ? content.message : null;
  const parts = [];
  if (rich) {
    collectRichText(rich.blocks, parts);
  }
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

function schedule(actions, barrierDir, send, postForwardSources, requireDmPeer) {
  if (actions == null || (Array.isArray(actions) && !actions.length)) {
    return [];
  }
  const parsed = parseScenario({ actions }, { preserveActionOrder: true }).actions;
  const barriers = [];
  const scheduled = [];
  for (const [index, action] of parsed.entries()) {
    if (action.type === "restartGateway" || action.type === "patchConfig") {
      if (!barrierDir) {
        throw new Error("Parent actions require a barrier directory");
      }
      barriers.push(join(barrierDir, String(index)));
    }
    if (!["click", "send", "forwardBurst"].includes(action.type)) {
      continue;
    }
    if (
      action.type === "forwardBurst" &&
      (!requireDmPeer || typeof postForwardSources !== "function")
    ) {
      throw new Error("Forwarding requires the selected private peer and a bot source publisher");
    }
    if (action.forumTopicId != null && !Number.isSafeInteger(action.forumTopicId)) {
      throw new Error("Invalid forum topic id");
    }
    const photos = action.photos ?? (action.photo ? [action.photo] : []);
    const files = send && action.type === "send" ? [] : photos.map(photoFile);
    scheduled.push({ index, action, files, barriers: [...barriers] });
  }
  return scheduled.toSorted((a, b) => a.action.atMs - b.action.atMs);
}

class ScenarioError extends Error {}

async function confirmedMessages({
  client,
  chatId,
  count,
  submissionMs,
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
    if (remaining <= 0) {
      throw expired;
    }
    timer = setTimeout(() => timeout.abort(expired), remaining);
  }
  try {
    arm(Math.min(deadline, clock() + submissionMs));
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
    ) {
      throw new Error("Telegram did not return every requested message");
    }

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
          if (clock() >= expires) {
            throw expired;
          }
          const { done, value } = await untilAborted(updates.next(), stop);
          if (clock() >= expires) {
            throw expired;
          }
          if (done) {
            throw new Error("TDLib closed before confirming the send");
          }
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
          ) {
            received.set(value.old_message_id, value);
          }
        }
        const update = received.get(message.id);
        if (update._ === "updateMessageSendFailed") {
          throw new Error(sendFailure(update.error));
        }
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
      ) {
        throw new Error("Cannot bind visible reply to an invalid native send receipt");
      }
      knownIds.add(final.id);
      confirmed.push(final);
    }
    stop.throwIfAborted();
    if (clock() >= deadline) {
      throw expired;
    }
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
  // Keep sender metadata for late events but retire deleted reply and click targets.
  #targets = new Map();
  #clock;
  #chatId;
  #sut;

  events = [];

  constructor({ client, chatId, sutUserId, recordPath, signal, clock = Date.now }) {
    // tdl does not replay close to a listener registered after shutdown.
    if (client.isClosed()) {
      throw new Error("TDLib closed before recording began");
    }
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
    ) {
      return;
    }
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
      if (at < deadline) {
        this.#ingest(toTdJson(update));
      }
    }
    this.#updates.length = 0;
  }

  close(drainBefore) {
    this.#client.off("update", this.#capture);
    this.#client.off("close", this.#finish);
    try {
      if (drainBefore !== undefined) {
        this.#drainReceived(drainBefore);
      }
    } finally {
      closeSync(this.#fd);
    }
  }

  async waitForBarriers(paths, deadline, signal) {
    const ready = () => paths.every((path) => existsSync(path));
    if (ready()) {
      return;
    }
    // The parent publishes these files in one private directory. Recheck after
    // subscribing so even an immediate restart cannot strand the next send.
    const wake = () => this.#changed?.resolve();
    const watcher = watch(dirname(paths[0]), wake);
    let failure;
    watcher.on("error", (error) => {
      failure = error;
      wake();
    });
    try {
      await this.observeUntil(deadline, signal, undefined, () => failure || ready());
      if (failure) {
        throw new Error("Failed to watch the scenario barrier", { cause: failure });
      }
      if (!ready()) {
        throw new Error("Scenario ended before the parent action completed");
      }
    } finally {
      watcher.close();
    }
  }

  async observeUntil(deadline, signal, accept, ready) {
    while (true) {
      signal?.throwIfAborted();
      const next = this.#updates[0];
      if (next?.at < deadline) {
        this.#updates.shift();
        const cursor = this.events.length;
        this.#ingest(toTdJson(next.update));
        if (accept && this.#clock() < deadline) {
          const matched = this.events.slice(cursor).find(accept);
          if (matched) {
            return matched;
          }
        }
        continue;
      }
      const remaining = deadline - this.#clock();
      if (remaining <= 0 || next || this.#closed || ready?.()) {
        return undefined;
      }
      this.#changed = Promise.withResolvers();
      const timer = new AbortController();
      try {
        const timedOut = await Promise.race([
          this.#changed.promise,
          delay(remaining, true, {
            signal: signal ? AbortSignal.any([signal, timer.signal]) : timer.signal,
          }),
        ]);
        if (timedOut && !this.#updates.length) {
          return undefined;
        }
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
    const target = this.#targets.get(messageId);
    switch (update["@type"]) {
      case "updateNewMessage": {
        const message = update.message;
        if (
          Number.isInteger(message.date) &&
          message.date < Math.floor(this.startedAt / 1000) - 2
        ) {
          return;
        }
        const fields = {
          ...this.#sender(message.sender_id),
          isOutgoing: Boolean(message.is_outgoing),
          ...replyFields(message),
        };
        this.#known.set(message.id, fields);
        const content = contentFields(message.content);
        this.#append("message", message.id, { ...fields, ...content }, update);
        if (
          fields.isSut &&
          !fields.isOutgoing &&
          Number.isSafeInteger(message.id) &&
          message.id > 0
        ) {
          this.#targets.set(message.id, { ...content, markup: message.reply_markup });
        }
        break;
      }
      case "updateMessageContent": {
        const content = contentFields(update.new_content);
        this.#append("edit", messageId, { ...known, ...content }, update);
        if (target) {
          Object.assign(target, content);
        }
        break;
      }
      case "updateMessageEdited":
        // TDLib omits null objects in JSON. An absent field in this edit
        // clears the keyboard and must retire the old callback payload.
        if (target) {
          target.markup = update.reply_markup;
        }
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
            this.#targets.delete(id);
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
    if (barrierDir) {
      publishState(join(barrierDir, "action-failure.json"), failure);
    }
    return new ScenarioError(failure.error, { cause: error });
  }

  #replyTarget(action, previousIds) {
    const request = action.replyToSut;
    if (!request) {
      return { replyTo: action.replyToPrevious ? previousIds.at(-1) : undefined };
    }
    let latest;
    for (const [id, target] of this.#targets) {
      if (target.text.includes(request.text)) {
        latest = { id, target };
      }
    }
    if (!latest) {
      throw new Error("No SUT message contains the requested text");
    }
    return { replyTo: latest.id, quote: inputQuote(latest.target, request) };
  }

  *#callbacks({ messageText, buttonText }) {
    for (const [id, { text, markup }] of this.#targets) {
      if (!text.includes(messageText) || markup?.["@type"] !== "replyMarkupInlineKeyboard") {
        continue;
      }
      for (const row of markup.rows) {
        const button = row.find(
          ({ text: label, type }) =>
            label === buttonText &&
            type?.["@type"] === "inlineKeyboardButtonTypeCallback" &&
            typeof type.data === "string",
        );
        if (button) {
          yield { id, data: button.type.data };
          break;
        }
      }
    }
  }

  async observeClick(action, deadline, signal) {
    const expires = Math.min(this.startedAt + action.atMs + action.timeoutMs, deadline);
    const fields = { actionType: "click", buttonText: action.buttonText };
    await this.observeUntil(expires, signal, undefined, () => !this.#callbacks(action).next().done);
    signal?.throwIfAborted();
    // A slow send can outlast the button wait. Apply queued edits and deletions
    // to eligible messages without admitting a new keyboard after the cutoff.
    const eligible = new Set(Array.from(this.#callbacks(action), ({ id }) => id));
    this.#drainReceived(deadline);
    let match;
    for (const button of this.#callbacks(action)) {
      if (eligible.has(button.id) && button.id > (match?.id ?? 0)) {
        match = button;
      }
    }
    if (!match || this.#closed || this.#clock() >= deadline) {
      this.#append(
        "action",
        null,
        {
          ...fields,
          status: "failed",
          error:
            this.closureBefore(deadline)?.message ??
            `No matching "${action.buttonText}" callback button appeared.`,
        },
        null,
      );
      return;
    }
    const started = this.#clock();
    let response;
    try {
      response = await duringWindow(
        () =>
          this.#client.invoke({
            _: "getCallbackQueryAnswer",
            chat_id: this.#chatId,
            message_id: match.id,
            payload: { _: "callbackQueryPayloadData", data: match.data },
          }),
        Math.min(action.timeoutMs, deadline - started),
        signal,
      );
    } catch (error) {
      signal?.throwIfAborted();
      this.#append(
        "action",
        match.id,
        {
          ...fields,
          status: "failed",
          durationMs: this.#clock() - started,
          error: sendFailure(error),
        },
        null,
      );
      return;
    }
    this.#append(
      "action",
      match.id,
      { ...fields, status: "completed", durationMs: this.#clock() - started },
      toTdJson(response),
    );
  }

  async #forwardSources(action, file, postForwardSources, known, deadline, signal) {
    // The publisher must identify both messages in the selected user's TDLib chat.
    // Arrival order alone can pair a new text with a delayed photo from a prior action.
    const receipt = await duringWindow(
      (stop) => postForwardSources({ text: action.text, photo: file, signal: stop }),
      deadline - this.#clock(),
      signal,
    );
    const { chatId, textId, photoId } = receipt ?? {};
    const ids = [textId, photoId];
    if (
      chatId !== this.#chatId ||
      !ids.every((id) => Number.isSafeInteger(id) && id > 0 && !known.has(id)) ||
      textId >= photoId
    ) {
      throw new Error("Expected a new text and photo receipt in the selected DM");
    }
    let textSeen = false;
    let photoSeen = false;
    const pair = await this.observeUntil(
      Math.min(deadline, this.#clock() + 30_000),
      signal,
      (event) => {
        if (event.kind !== "message" || !event.isSut || event.isOutgoing) {
          return false;
        }
        if (event.messageId === textId) {
          textSeen = event.contentType === "messageText" && event.text === action.text;
        } else if (event.messageId === photoId) {
          photoSeen = event.contentType === "messagePhoto";
        }
        return textSeen && photoSeen;
      },
    );
    if (!pair) {
      throw new Error(
        "Timed out waiting for the bot's forward source text and photo in the selected DM",
      );
    }
    return ids;
  }

  async observeSend({
    index,
    action,
    files,
    send,
    username,
    postForwardSources,
    barrierDir,
    deadline,
    signal,
    previousIds,
  }) {
    // A previous send can settle after this action's scheduled time. Consume
    // everything already received before dispatch, including same-tick updates.
    this.#drainReceived(deadline);
    const knownIds = new Set([...this.#known.keys(), ...previousIds]);
    let messages, replyTo, sourceIds;
    let sendOutcome = "not-sent";
    try {
      let dispatch;
      if (action.type === "forwardBurst") {
        sourceIds = await this.#forwardSources(
          action,
          files[0],
          postForwardSources,
          knownIds,
          deadline,
          signal,
        );
        for (const id of sourceIds) {
          knownIds.add(id);
        }
        dispatch = () => this.#client.invoke(forwardRequest(this.#chatId, sourceIds));
      } else {
        const target = this.#replyTarget(action, previousIds);
        replyTo = target.replyTo;
        dispatch = send
          ? (stop) => send(action, replyTo, { signal: stop, deadline, quote: target.quote })
          : () =>
              this.#client.invoke(
                messageRequest({ chatId: this.#chatId, username, action, files, ...target }),
              );
      }
      const closed = this.closureBefore(deadline);
      if (closed) {
        throw closed;
      }
      messages = await confirmedMessages({
        client: this.#client,
        chatId: this.#chatId,
        count: sourceIds?.length || action.photos?.length || 1,
        forumTopicId: action.forumTopicId,
        knownIds,
        send(stop) {
          sendOutcome = "unknown";
          return dispatch(stop);
        },
        submissionMs: action.photos ? 60_000 : 30_000,
        clock: this.#clock,
        deadline,
        signal,
      });
      if (sourceIds && messages.some((message) => !message.forward_info)) {
        throw new Error("Telegram attached no forward origin");
      }
    } catch (error) {
      signal?.throwIfAborted();
      throw this.actionFailure(
        index,
        barrierDir,
        { actionType: action.type, sendOutcome },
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
        actionType: action.type,
        actionIndex: index,
        ...(sourceIds ? { messageIds: ids, sourceMessageIds: sourceIds } : {}),
        status: "completed",
        text: action.text,
        ...(action.photo ? { photo: action.photo } : {}),
        ...(action.photos ? { photos: action.photos, messageIds: ids } : {}),
        ...(action.awaitReply ? context : replyTo ? { replyToMessageId: replyTo } : {}),
      },
      null,
    );
    previousIds.push(...ids);
    if (!action.awaitReply) {
      return;
    }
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
    if (barrierDir) {
      publishState(join(barrierDir, String(index)), receipt);
    }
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
      if (event.isSut) {
        result.sutTotals[event.kind] = (result.sutTotals[event.kind] ?? 0) + 1;
      }
      result.timeline.push(
        Object.fromEntries(timelineFields.map((key) => [key, event[key] ?? null])),
      );
      if (event.kind === "action") {
        result.actions.push(event);
      }
      if (event.kind === "message" || event.kind === "edit") {
        result.revisionTexts.push(event.text);
        if (event.isSut) {
          result.sutRevisionTexts.push(event.text);
        }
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
  postForwardSources,
}) {
  signal?.throwIfAborted();
  if (requireDmPeer && !readyPath) {
    throw new Error("Private peer proof requires a ready file");
  }
  const scheduled = schedule(actions, barrierDir, send, postForwardSources, requireDmPeer);
  const username = sutUsername.replace(/^@+/u, "");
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
      if (closed) {
        throw closed;
      }
      publishState(readyPath, data);
    }
    admitted = true;
    // Artifact indexes refer to the original scenario even when due times differ.
    for (const item of scheduled) {
      const { index, action: scheduledAction, files, barriers } = item;
      const due = Math.min(deadline, recorder.startedAt + scheduledAction.atMs);
      await recorder.observeUntil(due, signal);
      try {
        await recorder.waitForBarriers(barriers, deadline, signal);
        signal?.throwIfAborted();
        const closed = recorder.closureBefore(deadline);
        if (closed) {
          throw closed;
        }
      } catch (error) {
        signal?.throwIfAborted();
        actionError = recorder.actionFailure(
          index,
          barrierDir,
          { actionType: scheduledAction.type, sendOutcome: "not-sent" },
          recorder.closureBefore(deadline) ?? error,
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
      if (scheduledAction.type === "click") {
        await recorder.observeClick(scheduledAction, deadline, signal);
        continue;
      }
      const text = scheduledAction.text
        ?.replaceAll("{run}", "USER-E2E-" + Math.trunc(clock() / 1000))
        .replaceAll("{sut}", () => username);
      const action = text === scheduledAction.text ? scheduledAction : { ...scheduledAction, text };
      try {
        await recorder.observeSend({
          index,
          action,
          send,
          files,
          username,
          postForwardSources,
          barrierDir,
          deadline,
          signal,
          previousIds: sentIds,
        });
      } catch (error) {
        if (!(error instanceof ScenarioError)) {
          throw error;
        }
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
