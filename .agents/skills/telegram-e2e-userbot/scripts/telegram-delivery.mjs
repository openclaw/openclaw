import { untilAborted } from "./telegram-client.mjs";
import { messageRequest, normalizeMessage } from "./telegram-message.mjs";

export async function verifyReplyTarget(request, chatId, replyTo, forumTopicId, threadId) {
  if (replyTo == null) {
    return;
  }
  const target = { chat_id: chatId, message_id: replyTo };
  const message = await request({ _: "getMessage", ...target });
  if (
    message.chat_id !== chatId ||
    message.id !== replyTo ||
    (forumTopicId != null && message.topic_id?.forum_topic_id !== forumTopicId) ||
    (threadId != null && message.topic_id?.message_thread_id !== threadId) ||
    !(await request({ _: "getMessageProperties", ...target })).can_be_replied
  ) {
    throw new Error("Telegram reply target is unavailable in the selected chat or topic");
  }
}

export async function confirmedMessages({
  client,
  chatId,
  count,
  submissionMs,
  forumTopicId,
  threadId,
  replyTo,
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
        (threadId != null && final.topic_id?.message_thread_id !== threadId) ||
        (forumTopicId != null &&
          (final.topic_id?._ !== "messageTopicForum" ||
            final.topic_id.forum_topic_id !== forumTopicId))
      ) {
        throw new Error("Cannot bind visible reply to an invalid native send receipt");
      }
      if (
        replyTo != null &&
        (final.reply_to?._ !== "messageReplyToMessage" ||
          final.reply_to.chat_id !== chatId ||
          final.reply_to.message_id !== replyTo)
      ) {
        throw new Error("Telegram did not confirm the requested reply target");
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

export function sendFailure(error) {
  // TDLib forbids displaying the message for error 406.
  return (error?.code !== 406 && error?.message) || "Telegram message send failed";
}

export function expandText(text, username, clock) {
  const run = "USER-E2E-" + Math.trunc(clock() / 1000);
  return { text: text?.replaceAll("{run}", run).replaceAll("{sut}", () => username), run };
}

export function sendDirect({
  client,
  chatId,
  username,
  text,
  files = [],
  replyTo,
  threadId,
  forumTopicId,
  clock,
  signal,
}) {
  const request = messageRequest({
    chatId,
    username,
    action: { text, threadId, forumTopicId },
    replyTo,
    files,
  });
  return confirmedMessages({
    client,
    chatId,
    count: files.length || 1,
    replyTo,
    threadId,
    forumTopicId,
    knownIds: new Set(),
    send: () => client.invoke(request),
    submissionMs: files.length > 1 ? 60_000 : 30_000,
    clock,
    deadline: Infinity,
    signal,
  });
}

async function waitForReply({
  updates,
  chatId,
  sutUserId,
  probe,
  afterId,
  replyTo,
  threadId,
  signal,
}) {
  const observed = [];
  let observedCount = 0;
  let reply = null;
  const deadline = performance.now() + probe.timeoutMs;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), probe.timeoutMs);
  const stop = AbortSignal.any([timeout.signal, signal]);
  try {
    while (performance.now() < deadline) {
      const { done, value } = await untilAborted(updates.next(), stop);
      // A queued update can resolve after a paused process resumes, before its timer runs.
      if (performance.now() >= deadline) {
        break;
      }
      if (done) {
        throw new Error("TDLib closed before a reply arrived");
      }
      if (value._ !== "updateNewMessage" || value.message.chat_id !== chatId) {
        continue;
      }
      const message = normalizeMessage(value.message, probe.users);
      observedCount++;
      observed.push(message);
      if (observed.length > 10) {
        observed.shift();
      }
      if (
        message.messageId > afterId &&
        !value.message.sending_state &&
        (threadId == null || message.threadId === threadId) &&
        value.message.sender_id?.user_id === sutUserId &&
        (replyTo == null ||
          (message.replyToMessageId === replyTo &&
            (!value.message.reply_to?.chat_id || value.message.reply_to.chat_id === chatId))) &&
        probe.expect.every((part) => message.text.includes(part))
      ) {
        reply = message;
        break;
      }
    }
  } catch (error) {
    if (!timeout.signal.aborted || error !== timeout.signal.reason) {
      throw error;
    }
  } finally {
    clearTimeout(timer);
  }
  signal.throwIfAborted();
  return { ok: reply !== null, message: reply, observedCount, observed: reply ? [] : observed };
}

export async function sendAndObserve({
  client,
  chatId,
  username,
  sutUserId,
  text,
  files = [],
  probe,
  waitOnly = false,
  afterId = 0,
  replyTo,
  threadId,
  forumTopicId,
  clock,
  signal,
}) {
  // Subscribe before sending so a fast reply can arrive before the outgoing receipt.
  const updates = probe ? client.iterUpdates() : undefined;
  try {
    if (waitOnly) {
      return await waitForReply({
        updates,
        chatId,
        sutUserId,
        probe,
        afterId,
        replyTo,
        threadId,
        signal,
      });
    }
    const payload = files.length && !probe ? { text } : expandText(text, username, clock);
    const outgoing = await sendDirect({
      client,
      chatId,
      username,
      text: payload.text,
      files,
      replyTo,
      threadId,
      forumTopicId,
      clock,
      signal,
    });
    const sentMessages = outgoing.map((message) => normalizeMessage(message));
    const [sent] = sentMessages;
    if (!probe) {
      return files.length
        ? { ok: true, sent: sentMessages, sentMessageIds: sentMessages.map((m) => m.messageId) }
        : { ok: true, sent };
    }
    const { message: reply, ...result } = await waitForReply({
      updates,
      chatId,
      sutUserId,
      probe,
      afterId: sent.messageId,
      replyTo: probe.anySutReply ? undefined : sent.messageId,
      threadId,
      signal,
    });
    return { ...result, chatId, run: payload.run, sent, sentMessages, reply };
  } finally {
    await updates?.return();
  }
}
