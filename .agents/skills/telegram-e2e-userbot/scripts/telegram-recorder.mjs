import { randomUUID } from "node:crypto";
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
import { confirmedMessages, expandText, sendDirect, sendFailure } from "./telegram-delivery.mjs";
import {
  contentFields,
  forwardRequest,
  inputQuote,
  messageRequest,
  photoFile,
  replyFields,
  toTdJson,
} from "./telegram-message.mjs";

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

const recordedUpdates = new Set([
  "updateNewMessage",
  "updateMessageContent",
  "updateMessageEdited",
  "updateDeleteMessages",
  "updateMessageInteractionInfo",
  "updateChatAction",
]);

const startupLimit = 1024;

export class TelegramRecorder {
  #client;
  #updates = [];
  #startup = new Map();
  #extraUpdates = 0;
  #untrackedChats = false;
  #changed;
  #closed;
  #signal;
  #fd;
  #known = new Map();
  // Keep sender metadata for late events but retire deleted reply and click targets.
  #targets = new Map();
  #clock;
  #freshSince;
  #chatId;
  #sut;

  events = [];

  constructor({ client, signal, clock = Date.now, chatSelector }) {
    // tdl does not replay close to a listener registered after shutdown.
    if (client.isClosed()) {
      throw new Error("TDLib closed before recording began");
    }
    this.#client = client;
    this.#signal = signal;
    this.#chatId = /^-?\d+$/u.test(chatSelector) ? Number(chatSelector) : undefined;
    this.#clock = clock;
    // Capture starts before authorization. Only scenario time waits for chat selection.
    this.#freshSince = Math.floor(clock() / 1000) - 2;
    try {
      client.on("update", this.#capture);
      client.on("close", this.#finish);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  select(chatId, sutUserId, recordPath) {
    if (this.#closed) {
      throw this.#closed.error;
    }
    if (this.#chatId !== undefined && this.#chatId !== chatId) {
      throw new Error("Telegram returned a different recording chat");
    }
    const pending = this.#startup.get(chatId);
    if (pending === null || (pending === undefined && this.#untrackedChats)) {
      throw new Error("Too many Telegram updates during chat selection. Retry recording.");
    }
    this.#updates = pending ?? [];
    this.#startup = undefined;
    this.#chatId = chatId;
    this.#sut = sutUserId;
    this.startedAt = this.#clock();
    mkdirSync(dirname(recordPath), { recursive: true });
    this.#fd = openSync(recordPath, "w", 0o600);
  }

  // Give each chat one slot, then share the remaining burst capacity. When a
  // queue is dropped, keep its identity so selection cannot claim full coverage.
  #queueStartup(chatId, entry) {
    const queue = this.#startup.get(chatId);
    if (queue === null) {
      return;
    }
    if (!queue && this.#startup.size >= startupLimit) {
      this.#untrackedChats = true;
      return;
    }
    if (!queue) {
      this.#startup.set(chatId, [entry]);
      return;
    }
    queue.push(entry);
    this.#extraUpdates++;
    if (this.#extraUpdates >= startupLimit) {
      let busiest = chatId;
      for (const [id, events] of this.#startup) {
        if (events && events.length > this.#startup.get(busiest).length) {
          busiest = id;
        }
      }
      this.#extraUpdates -= this.#startup.get(busiest).length - 1;
      this.#startup.set(busiest, null);
    }
  }

  #capture = (update) => {
    if (this.#closed || this.#signal?.aborted || !recordedUpdates.has(update._)) {
      return;
    }
    const chatId = update.message?.chat_id ?? update.chat_id;
    if (this.#chatId !== undefined && chatId !== this.#chatId) {
      return;
    }
    if (
      update._ === "updateNewMessage" &&
      Number.isInteger(update.message?.date) &&
      update.message.date < this.#freshSince
    ) {
      return;
    }
    const entry = { update, at: this.#clock() };
    if (this.#startup) {
      this.#queueStartup(chatId, entry);
      return;
    }
    // Capture the arrival time while the driver is awaiting a confirmation.
    // A timeout must still drain all chat updates received within the window.
    this.#updates.push(entry);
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
    if (!this.#client) {
      return;
    }
    this.#client.off("update", this.#capture);
    this.#client.off("close", this.#finish);
    this.#client = undefined;
    this.#startup = undefined;
    try {
      if (drainBefore !== undefined) {
        this.#drainReceived(drainBefore);
      }
    } finally {
      this.#updates.length = 0;
      if (this.#fd !== undefined) {
        closeSync(this.#fd);
      }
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
          const matched = this.events
            .slice(cursor)
            .find((event) => accept(event, next.update.message));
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
    const started = this.#clock();
    if (!match || this.#closed || started >= deadline) {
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
      return started >= deadline || (!match && !this.#closed && expires === deadline)
        ? "recording-expired"
        : "failed";
    }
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
      return "failed";
    }
    this.#append(
      "action",
      match.id,
      { ...fields, status: "completed", durationMs: this.#clock() - started },
      toTdJson(response),
    );
    return "completed";
  }

  async #forwardSources(action, file, postForwardSources, known, deadline, signal) {
    // Private message IDs differ across accounts. Match the Bot API receipts to
    // incoming TDLib messages before forwarding the tester's own IDs.
    const receipt = await duringWindow(
      (stop) => postForwardSources({ text: action.text, photo: file, signal: stop }),
      deadline - this.#clock(),
      signal,
    );
    const { chatId, text, textDate, photoDate, photoIds } = receipt ?? {};
    if (
      chatId !== this.#chatId ||
      typeof text !== "string" ||
      !text ||
      !Number.isInteger(textDate) ||
      !Number.isInteger(photoDate) ||
      !photoIds?.size
    ) {
      throw new Error("Expected a new text and photo receipt in the selected DM");
    }
    let textId, photoId;
    const pair = await this.observeUntil(
      Math.min(deadline, this.#clock() + 30_000),
      signal,
      (event, message) => {
        const id = event.messageId;
        if (
          event.kind !== "message" ||
          !event.isSut ||
          event.isOutgoing ||
          !Number.isSafeInteger(id) ||
          id <= 0 ||
          known.has(id)
        ) {
          return false;
        }
        if (
          event.contentType === "messageText" &&
          event.text === text &&
          message.date === textDate
        ) {
          if (textId && textId !== id) {
            throw new Error("Ambiguous forward source text");
          }
          textId = id;
        } else if (
          event.contentType === "messagePhoto" &&
          message.date === photoDate &&
          message.content.photo?.sizes?.some((size) => photoIds.has(size.photo?.remote?.unique_id))
        ) {
          if (photoId && photoId !== id) {
            throw new Error("Ambiguous forward source photo");
          }
          photoId = id;
        }
        return textId < photoId;
      },
    );
    if (!pair) {
      throw new Error(
        "Timed out waiting for the bot's forward source text and photo in the selected DM",
      );
    }
    return [textId, photoId];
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

export function publishState(path, data, staging = dirname(path)) {
  mkdirSync(dirname(path), { recursive: true });
  const contents = JSON.stringify(data) + "\n";
  const pending = join(staging, "." + basename(path) + "." + randomUUID() + ".tmp");
  const fd = openSync(pending, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, contents);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(pending, path);
    return contents;
  } finally {
    rmSync(pending, { force: true });
  }
}

export async function recordSelectedChat({
  client,
  recording,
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
  initial,
  send,
  postForwardSources,
}) {
  signal?.throwIfAborted();
  if (requireDmPeer && !readyPath) {
    throw new Error("Private peer proof requires a ready file");
  }
  const scheduled = schedule(actions, barrierDir, send, postForwardSources, requireDmPeer);
  const username = sutUsername.replace(/^@+/u, "");
  const recorder = recording ?? new TelegramRecorder({ client, signal, clock });
  const sentIds = [];
  let actionError;
  let admitted = false;
  let deadline;
  try {
    recorder.select(chatId, sutUserId, recordPath);
    deadline = recorder.startedAt + seconds * 1000;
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
    if (initial) {
      const messages = await sendDirect({
        client,
        chatId,
        username,
        clock,
        signal,
        text: expandText(initial.text, username, clock).text,
        files: initial.files,
      });
      sentIds.push(...messages.map((message) => message.id));
      // Standalone recording starts its observation window after delivery.
      // Scenario times instead stay relative to the ready receipt.
      deadline = clock() + seconds * 1000;
    }
    const replyGated = scheduled.some(({ action }) => action.awaitReply);
    // Artifact indexes refer to the original scenario even when due times differ.
    for (const item of scheduled) {
      const { index, action: scheduledAction, files, barriers } = item;
      const due = Math.min(deadline, recorder.startedAt + scheduledAction.atMs);
      await recorder.observeUntil(due, signal);
      const click = scheduledAction.type === "click";
      try {
        await recorder.waitForBarriers(barriers, deadline, signal);
        signal?.throwIfAborted();
        const closed = recorder.closureBefore(deadline);
        if (closed) {
          throw closed;
        }
        if (due < deadline && !click && clock() >= deadline) {
          throw new Error("Recording deadline passed before the scheduled send");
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
      const expired =
        due === deadline ||
        (click &&
          (await recorder.observeClick(scheduledAction, deadline, signal)) === "recording-expired");
      if (expired) {
        if (replyGated) {
          actionError = recorder.actionFailure(
            index,
            barrierDir,
            { actionType: "awaitReply", sentMessageId: null },
            new Error("Scenario ended before the next send and visible reply"),
          ).message;
        }
        break;
      }
      if (click) {
        continue;
      }
      const { text } = expandText(scheduledAction.text, username, clock);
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
    sentAction:
      actions || initial?.files?.length
        ? { type: actions ? "scenario" : "photoAlbum", count: sentIds.length, messageIds: sentIds }
        : initial
          ? { type: "text", messageId: sentIds[0] }
          : null,
    recordPath,
    ...(actionError ? { actionError } : {}),
  };
  if (outputPath) {
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, JSON.stringify(summary, null, 2) + "\n", { mode: 0o600 });
  }
  return summary;
}
