import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { duringWindow, openTelegramClient, proofAuthority } from "./telegram-client.mjs";
import { recordSelectedChat } from "./telegram-recorder.mjs";
import {
  authorizeTelegramUser,
  resolveTelegramChat,
  restoredTelegramUser,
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

function argumentsFor(command, args) {
  const common = { json: flag, "timeout-ms": string };
  const options = {
    status: { ...common, "require-chat": string, "check-chat": string },
    "resolve-chat": { ...common, chat: string },
    record: {
      ...common,
      chat: string,
      scenario: string,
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
    throw new Error("Expected status, resolve-chat or record");
  }
  // The doctor passes negative group ids as separate arguments. parseArgs
  // treats a leading minus as an option unless the value follows '='.
  const normalized = [];
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (["--chat", "--require-chat", "--check-chat"].includes(key) && /^-\d+$/u.test(args[i + 1])) {
      normalized.push(key + "=" + args[++i]);
    } else {
      normalized.push(key);
    }
  }
  return parseArgs({ args: normalized, options: options[command] }).values;
}

export async function runTelegramUserCommand(
  argv,
  { env = process.env, open = openTelegramClient, clock = Date.now, signal } = {},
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
  const seconds = Number(values.seconds ?? 30);
  let actions;
  if (command === "record") {
    if (
      !values.scenario ||
      !values.record ||
      !Number.isFinite(seconds) ||
      seconds <= 0 ||
      seconds * 1000 > 2_147_483_647
    ) {
      throw new Error("Recording requires a scenario, a record path and a positive duration");
    }
    if (values["proof-dm-peer"] && !values["ready-file"]) {
      throw new Error("Private peer proof requires a ready file");
    }
    actions = JSON.parse(readFileSync(values.scenario, "utf8")).actions;
    if (!Array.isArray(actions) || !actions.length) {
      throw new Error("Expected a nonempty scenario");
    }
  }
  const user = restoredTelegramUser(env);
  if (!user.parameters.use_test_dc) {
    throw new Error("The leased QA user must use the Telegram Test Server");
  }
  const expires = performance.now() + timeoutMs;
  const client = open({ check });
  try {
    const stop = signal ? AbortSignal.any([signal, client.signal]) : client.signal;
    const version = await duringWindow(
      (s) => authorizeTelegramUser(client, user, s),
      expires - performance.now(),
      stop,
    );
    const request = telegramRequest(client, stop, command === "record" ? Infinity : expires);
    if (command === "status") {
      return await telegramStatus(request, user, version, {
        requireChat: values["require-chat"],
        checkChat: values["check-chat"],
      });
    }
    if (!version) {
      throw new Error("The leased QA user is not authorized");
    }
    const me = await request({ _: "getMe" });
    if (
      !Number.isSafeInteger(me.id) ||
      me.id <= 0 ||
      String(me.id) !== String(user.config.testerUserId)
    ) {
      throw new Error("The leased QA user does not match the saved identity");
    }
    const chatId = await resolveTelegramChat(request, values.chat || user.defaultChat);
    if (command === "resolve-chat") {
      const chat = await request({ _: "getChat", chat_id: chatId });
      const { _: kind, ...fields } = chat.type;
      const group =
        kind === "chatTypeSupergroup"
          ? await request({ _: "getSupergroup", supergroup_id: fields.supergroup_id })
          : null;
      return {
        ok: true,
        chatId: String(chatId),
        type: { "@type": kind, ...fields },
        isForum: group?.is_forum ?? false,
      };
    }
    check();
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
      requireDmPeer: values["proof-dm-peer"] === true,
      sutUsername: user.sutUsername,
      sutUserId: positive(values["sut-user-id"] ?? user.sutUserId, "SUT user id"),
    });
  } finally {
    await client.close();
  }
}
