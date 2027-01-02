import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { runBindingForum } from "./telegram-binding-forum.mjs";
import {
  duringWindow,
  openTelegramClient,
  probeTelegramRuntime,
  proofAuthority,
} from "./telegram-client.mjs";
import { sendAndObserve, verifyReplyTarget, waitForReply } from "./telegram-delivery.mjs";
import { ownedFixture, runFixture } from "./telegram-fixture.mjs";
import { normalizeMessage, photoFile } from "./telegram-message.mjs";
import { publishState, recordSelectedChat, TelegramRecorder } from "./telegram-recorder.mjs";
import { serveTelegramUser } from "./telegram-serve.mjs";
import { forwardPublisher } from "./telegram-test-bot.mjs";
import {
  authorizeTelegramUser,
  leasedTester,
  localTelegramLibrary,
  ownerLogin,
  privateChatUserId,
  resolveTelegramChat,
  restoredTelegramUser,
  telegramChats,
  telegramDoctor,
  telegramRequest,
  telegramStatus,
} from "./telegram-user.mjs";

const string = { type: "string" };
const flag = { type: "boolean" };

function positive(value, name) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error("Invalid " + name);
  }
  return n;
}

async function replySender(request, user, selector) {
  if (selector === undefined && (user.sutUserId !== undefined || !user.sutUsername)) {
    return positive(user.sutUserId, "SUT user id");
  }
  const from = selector?.replace(/^@+/u, "") ?? user.sutUsername;
  if (selector !== undefined && /^\d+$/u.test(from)) {
    return positive(from, "bot user id");
  }
  if (from && user.sutUserId && from.toLowerCase() === user.sutUsername.toLowerCase()) {
    return positive(user.sutUserId, "SUT user id");
  }
  return positive(await privateChatUserId(request, from), "bot user id");
}

function argumentsFor(command, args) {
  const common = { json: flag, "timeout-ms": string };
  const multiple = { ...string, multiple: true };
  const inspect = { ...common, output: string };
  const target = { ...inspect, chat: string, "reply-to": string, "thread-id": string };
  const delivery = { ...target, text: string, photo: multiple, caption: string };
  const watch = { expect: multiple, "from-bot": string };
  const options = {
    doctor: { json: flag, output: string },
    login: { ...common, qr: flag },
    chats: { ...inspect, limit: string },
    transcript: { ...inspect, limit: string, chat: string },
    send: { ...delivery, "forum-topic-id": string },
    wait: { ...target, ...watch, "after-message-id": string },
    serve: { ...common, chat: string, "observe-chat": multiple },
    "binding-forum": { ...common, mode: string, fixture: string },
    "prepare-group": { ...common, chat: string },
    "cleanup-group": common,
    "prepare-forum": common,
    "cleanup-forum": common,
    "prepare-dm-topic": common,
    "cleanup-dm-topic": common,
    probe: { ...delivery, ...watch, "require-reply": flag, "any-sut-reply": flag },
    status: { ...inspect, "require-chat": string, "check-chat": string },
    "resolve-chat": { ...inspect, chat: string },
    record: {
      ...common,
      chat: string,
      scenario: string,
      send: string,
      "send-photo": multiple,
      "send-caption": string,
      seconds: string,
      record: string,
      output: string,
      "ready-file": string,
      "proof-dm-peer": flag,
      "proof-parent-pid": string,
      "proof-deadline-unix-ms": string,
      "barrier-dir": string,
      "sut-user-id": string,
    },
  };
  if (!Object.hasOwn(options, command)) {
    throw new Error(
      "Expected doctor, login, status, chats, transcript, resolve-chat, send, wait, probe, record, serve or a fixture command",
    );
  }
  // The doctor passes negative group ids as separate arguments. parseArgs
  // treats a leading minus as an option unless the value follows '='.
  const normalized = [];
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (
      ["--chat", "--require-chat", "--check-chat", "--observe-chat"].includes(key) &&
      /^-\d+$/u.test(args[i + 1])
    ) {
      normalized.push(key + "=" + args[++i]);
    } else {
      normalized.push(key);
    }
  }
  return parseArgs({ args: normalized, options: options[command] }).values;
}

export async function runTelegramUserCommand(
  argv,
  {
    env = process.env,
    open = openTelegramClient,
    probeRuntime = probeTelegramRuntime,
    clock = Date.now,
    signal,
    setThreadedMode,
    fetchImpl = fetch,
    input,
    output,
    diagnostics,
  } = {},
) {
  const [command, ...args] = argv;
  const values = argumentsFor(command, args);
  const parent = values["proof-parent-pid"];
  const deadline = values["proof-deadline-unix-ms"];
  const check = proofAuthority({
    env,
    parentPid: parent === undefined ? undefined : positive(parent, "parent pid"),
    deadlineUnixMs: deadline === undefined ? undefined : positive(deadline, "action deadline"),
  });
  check();
  signal?.throwIfAborted();
  const timeoutMs = positive(values["timeout-ms"] ?? 120_000, "timeout");
  if (timeoutMs > 2_147_483_647) {
    throw new Error("Invalid timeout");
  }
  function finish(result) {
    if (values.output) {
      publishState(values.output, result);
    }
    return result;
  }
  if (command === "doctor") {
    return finish(telegramDoctor(env, probeRuntime));
  }
  let limit;
  if (command === "chats" || command === "transcript") {
    limit = positive(values.limit ?? (command === "chats" ? 50 : 20), "limit");
    if (limit > (command === "chats" ? 2147483647 : 100)) {
      throw new Error("Invalid limit");
    }
  }
  const seconds = Number(values.seconds ?? 30);
  const deliver = command === "send" || command === "probe";
  const attachments = values.photo ?? [];
  const text = attachments.length
    ? (values.caption ?? "")
    : (values.text ?? (command === "probe" ? "@{sut} Reply exactly: USER-E2E-{run}" : ""));
  if (
    deliver &&
    (attachments.length > 10 ||
      (attachments.length && values.text !== undefined) ||
      (!attachments.length && (values.caption !== undefined || !text.trim())))
  ) {
    throw new Error("Expected a text message or 1-10 photos with an optional caption");
  }
  const files = attachments.map(photoFile);
  const threadId =
    values["thread-id"] == null || values["thread-id"] === "0"
      ? undefined
      : positive(values["thread-id"], "thread id");
  const forumTopicId =
    values["forum-topic-id"] == null
      ? undefined
      : positive(values["forum-topic-id"], "forum topic id");
  if (forumTopicId != null && (threadId != null || forumTopicId > 2147483647)) {
    throw new Error("Use one message thread or one valid forum topic");
  }
  const replyTo =
    values["reply-to"] == null ? undefined : positive(values["reply-to"], "reply target");
  const afterId =
    values["after-message-id"] == null || values["after-message-id"] === "0"
      ? 0
      : positive(values["after-message-id"], "lower message bound");
  let actions;
  let initial;
  if (command === "record") {
    const photos = values["send-photo"] ?? [];
    const modes = [values.scenario !== undefined, values.send !== undefined, photos.length > 0];
    if (
      modes.filter(Boolean).length > 1 ||
      (values.send !== undefined && !values.send.trim()) ||
      (values.scenario !== undefined && !values.scenario.trim()) ||
      (values["send-caption"] !== undefined && !photos.length) ||
      photos.length > 10 ||
      !values.record ||
      !Number.isFinite(seconds) ||
      seconds <= 0 ||
      seconds * 1000 > 2_147_483_647
    ) {
      throw new Error(
        "Recording requires a record path and a positive duration. Choose at most one scenario, text or 1-10 photos with optional caption.",
      );
    }
    if (values["proof-dm-peer"] && (!values.scenario || !values["ready-file"])) {
      throw new Error("Private peer proof requires a scenario and ready file");
    }
    if (values.scenario) {
      actions = JSON.parse(readFileSync(values.scenario, "utf8")).actions;
      if (!Array.isArray(actions) || !actions.length) {
        throw new Error("Expected a nonempty scenario");
      }
    } else if (values.send !== undefined || photos.length) {
      initial = { text: values.send ?? values["send-caption"] ?? "", files: photos.map(photoFile) };
    }
  }
  const binding = command === "binding-forum";
  if (
    binding &&
    (!env.TELEGRAM_USER_DRIVER_STATE_DIR ||
      !values.fixture ||
      !["prepare", "verify", "cleanup"].includes(values.mode))
  ) {
    throw new Error("Binding proof requires runner-owned state, a fixture and a valid operation");
  }
  const fixtureCommand = command.startsWith("prepare-") || command.startsWith("cleanup-");
  const fixture = fixtureCommand ? ownedFixture(command, env) : undefined;
  if (fixture === null) {
    return { ok: true, status: "not-created" };
  }
  const user = restoredTelegramUser(env);
  if (!user.parameters.use_test_dc) {
    throw new Error("The leased QA user must use the Telegram Test Server");
  }
  const login = command === "login";
  if (login && (!values.qr || !user.config.testerUserId)) {
    throw new Error("Use login --qr with the existing Test Server tester identity");
  }
  const repair = login ? ownerLogin(env, diagnostics, input) : undefined;
  const expires = performance.now() + timeoutMs;
  const probe =
    command === "probe" || command === "wait"
      ? {
          timeoutMs,
          expect: values.expect ?? [],
          anySutReply: values["any-sut-reply"],
          users: new Map(),
        }
      : undefined;
  // TDLib may announce a sender only during authorization or chat resolution.
  // Keep display names for this probe. The numeric sender still decides eligibility.
  function rememberUser(update) {
    if (update._ === "updateUser") {
      probe.users.set(update.user.id, update.user.usernames?.active_usernames?.[0] ?? "");
    }
  }
  const client = open({ check, library: localTelegramLibrary(env, user.config) });
  let waiting;
  let recording;
  const chatSelector = values.chat || user.defaultChat;
  try {
    // A passive wait can receive its reply while TDLib is authorizing or resolving the chat.
    // Queue now and consume only after verifying the leased tester and the target.
    if (command === "wait") {
      waiting = client.iterUpdates();
    }
    if (probe) {
      client.on("update", rememberUser);
    }
    const stop = signal ? AbortSignal.any([signal, client.signal]) : client.signal;
    if (command === "record") {
      recording = new TelegramRecorder({ client, signal: stop, clock, chatSelector });
    }
    if (command === "serve") {
      return await serveTelegramUser({
        client,
        user,
        values,
        expires,
        signal: stop,
        input,
        output,
        diagnostics,
      });
    }
    const version = await duringWindow(
      (s) => authorizeTelegramUser(client, user, s, repair),
      expires - performance.now(),
      stop,
    );
    const request = telegramRequest(
      client,
      stop,
      command === "record" || fixture || binding ? Infinity : expires,
    );
    if (command === "status" || login) {
      const status = await telegramStatus(request, user, version, {
        requireChat: values["require-chat"],
        checkChat: values["check-chat"],
      });
      return finish(login && status.ok ? { ok: true, user: status.user } : status);
    }
    if (!version) {
      throw new Error("The leased QA user is not authorized");
    }
    const me = await leasedTester(request, user);
    if (command === "chats") {
      return finish(await telegramChats(request, user.defaultChat, limit));
    }
    const identity = {
      testerUserId: String(me.id),
      sutBotId: String(user.sutUserId),
      sutUsername: user.sutUsername,
    };
    if (fixture || binding) {
      positive(identity.sutBotId, "SUT user id");
      if (binding) {
        return await runBindingForum(
          { request, identity, client, signal: stop },
          values.mode,
          values.fixture,
        );
      }
      return await runFixture(
        { fixture, request, identity, env, signal: stop, setThreadedMode, fetchImpl, check },
        values.chat,
      );
    }
    const chatId = await resolveTelegramChat(request, chatSelector);
    if (command === "transcript") {
      const history = await request({
        _: "getChatHistory",
        chat_id: chatId,
        from_message_id: 0,
        offset: 0,
        limit,
        only_local: false,
      });
      return finish({
        ok: true,
        chatId,
        messages: history.messages.map((message) => normalizeMessage(message)),
      });
    }
    if (command === "resolve-chat") {
      const chat = await request({ _: "getChat", chat_id: chatId });
      const { _: kind, ...fields } = chat.type;
      const group =
        kind === "chatTypeSupergroup"
          ? await request({ _: "getSupergroup", supergroup_id: fields.supergroup_id })
          : null;
      return finish({
        ok: true,
        chatId: String(chatId),
        type: { "@type": kind, ...fields },
        isForum: group?.is_forum ?? false,
      });
    }
    check();
    if (deliver || command === "wait") {
      const sender = probe ? await replySender(request, user, values["from-bot"]) : undefined;
      const target = { chatId, sutUserId: sender, probe, replyTo, threadId, signal: stop };
      if (waiting) {
        return finish(await waitForReply({ ...target, updates: waiting, afterId }));
      }
      await verifyReplyTarget(request, chatId, replyTo, forumTopicId, threadId);
      const result = await sendAndObserve({
        ...target,
        client,
        files,
        forumTopicId,
        username: user.sutUsername,
        clock,
        text,
      });
      return finish(result);
    }
    const configured = values["sut-user-id"] ?? user.sutUserId;
    const forward = actions?.some((action) => action?.type === "forwardBurst");
    const requireDmPeer = forward || values["proof-dm-peer"] === true;
    const needsBot =
      requireDmPeer ||
      actions?.some(
        (action) => action?.type === "click" || action?.replyToSut || action?.awaitReply,
      );
    const sutUserId =
      configured === undefined && !needsBot ? undefined : positive(configured, "SUT user id");
    if (
      forward &&
      (sutUserId !== user.sutUserId ||
        !values["ready-file"] ||
        !env.TELEGRAM_E2E_STATE_DIR ||
        !env.TELEGRAM_USER_DRIVER_STATE_DIR)
    ) {
      throw new Error("Forwarding requires the leased bot and a private chat ready file");
    }
    return await recordSelectedChat({
      client,
      chatId,
      actions,
      seconds,
      clock,
      signal: stop,
      recordPath: values.record,
      outputPath: values.output,
      readyPath: values["ready-file"],
      barrierDir: values["barrier-dir"],
      requireDmPeer,
      recording,
      postForwardSources: forward
        ? await forwardPublisher({ env, identity, signal: stop, fetchImpl, check })
        : undefined,
      sutUsername: user.sutUsername,
      sutUserId,
      initial,
    });
  } finally {
    if (probe) {
      client.off("update", rememberUser);
    }
    try {
      recording?.close();
      await waiting?.return();
    } finally {
      await client.close();
    }
  }
}
