import { spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { duringWindow, untilAborted } from "./telegram-client.mjs";

function expandHome(path, env) {
  return path.startsWith("~/") ? join(env.HOME || homedir(), path.slice(2)) : path;
}

function readSettings(file, optional) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (optional && error.code === "ENOENT") {
      return {};
    }
    throw error;
  }
}

function driverPaths(env) {
  const root = expandHome(
    env.TELEGRAM_E2E_STATE_DIR ||
      join(env.HOME || homedir(), ".local/share/telegram-e2e-bot-to-bot"),
    env,
  );
  const directory = expandHome(
    env.TELEGRAM_USER_DRIVER_STATE_DIR || join(root, "user-driver"),
    env,
  );
  return { root, directory, configPath: join(directory, "config.local.json") };
}

function readableLibrary(file, env) {
  if (!file) {
    return undefined;
  }
  const path = resolve(expandHome(file, env));
  const fileInfo = statSync(path, { throwIfNoEntry: false });
  if (!fileInfo) {
    return undefined;
  }
  accessSync(path, constants.R_OK);
  if (!fileInfo.isFile()) {
    throw new Error("Expected a regular TDLib library");
  }
  return path;
}

const cacheSuffix = ".cache/openclaw/telegram-e2e-userbot/tdlib";
function cachedLibrary(root, env) {
  const linux = process.platform === "linux";
  if (
    !root ||
    (!linux && process.platform !== "darwin") ||
    !["arm64", "x64"].includes(process.arch)
  ) {
    return undefined;
  }
  try {
    if (!statSync(expandHome(root, env), { throwIfNoEntry: false })?.isDirectory()) {
      return undefined;
    }
    const platform = `${process.platform}-${process.arch}${linux ? "-glibc" : ""}`;
    const lock = readSettings(new URL("../runtime/package-lock.json", import.meta.url));
    const digest = lock.packages[`node_modules/@prebuilt-tdlib/${platform}`].integrity;
    if (!digest.startsWith("sha512-")) {
      throw new Error("Missing TDLib archive digest");
    }
    const key = Buffer.from(digest.slice(7), "base64").toString("hex").slice(0, 16);
    return readableLibrary(
      join(root, key, "package", linux ? "libtdjson.so" : "libtdjson.dylib"),
      env,
    );
  } catch (error) {
    if (error.code !== "EACCES" && error.code !== "EPERM") {
      throw error;
    }
    return undefined;
  }
}

export function localTelegramLibrary(env, config) {
  // Mantis verifies the packaged library before restoring any tester state.
  if (
    env.TELEGRAM_PROOF_PARENT_PID !== undefined ||
    env.TELEGRAM_PROOF_AUTHORITY_FILE !== undefined
  ) {
    return undefined;
  }
  if (env.TELEGRAM_USER_DRIVER_TDLIB_PATH) {
    return readableLibrary(env.TELEGRAM_USER_DRIVER_TDLIB_PATH, env);
  }
  const readHome = env.TELEGRAM_USER_DRIVER_TDLIB_READ_HOME;
  const shared =
    env.TELEGRAM_USER_DRIVER_TDLIB_READ_CACHE_DIR || (readHome && join(readHome, cacheSuffix));
  const cache =
    env.TELEGRAM_USER_DRIVER_TDLIB_CACHE_DIR || (env.HOME && join(env.HOME, cacheSuffix));
  const saved = () => {
    if (config) {
      return config.tdlibPath;
    }
    if (env.HOME || env.TELEGRAM_E2E_STATE_DIR || env.TELEGRAM_USER_DRIVER_STATE_DIR) {
      return readSettings(driverPaths(env).configPath, true).tdlibPath;
    }
    return undefined;
  };
  return cachedLibrary(shared, env) ?? readableLibrary(saved(), env) ?? cachedLibrary(cache, env);
}

function telegramSettings(env, optional = false) {
  const { root, directory, configPath } = driverPaths(env);
  const config = readSettings(configPath, optional);
  const apiId = Number(env.TELEGRAM_USER_DRIVER_API_ID || config.apiId);
  const apiHash = env.TELEGRAM_USER_DRIVER_API_HASH || config.apiHash;
  const key = env.TELEGRAM_USER_DRIVER_DB_ENCRYPTION_KEY || config.databaseEncryptionKey;
  return {
    apiId,
    apiHash,
    key,
    directory,
    config,
    configPath,
    sutUsername: (env.TELEGRAM_USER_DRIVER_SUT_USERNAME || config.sutUsername || "").replace(
      /^@+/u,
      "",
    ),
    sutUserId: Number(env.TELEGRAM_USER_DRIVER_SUT_ID || config.sutId) || undefined,
    defaultChat:
      env.TELEGRAM_USER_DRIVER_CHAT_ID ||
      env.TELEGRAM_E2E_GROUP_ID ||
      env.OPENCLAW_QA_TELEGRAM_GROUP_ID ||
      String(
        config.defaultChatId ||
          readSettings(join(root, "credentials.local.json"), true).groupId ||
          "",
      ),
  };
}

export function restoredTelegramUser(env) {
  const { apiId, apiHash, key, directory, ...user } = telegramSettings(env);
  const { config } = user;
  if (!Number.isSafeInteger(apiId) || apiId < 1 || typeof apiHash !== "string" || !apiHash) {
    throw new Error("Missing Telegram API app configuration");
  }
  // TDLib JSON accepts bytes in base64. Re-encoding or replacing the saved
  // value would prevent the existing tester database from opening.
  if (typeof key !== "string" || !key || Buffer.from(key, "base64").toString("base64") !== key) {
    throw new Error("Missing or invalid saved TDLib database key");
  }
  const parameters = {
    _: "setTdlibParameters",
    use_test_dc: config.testDc === true,
    database_directory: join(directory, "db"),
    files_directory: join(directory, "files"),
    database_encryption_key: key,
    use_file_database: true,
    use_chat_info_database: true,
    use_message_database: true,
    use_secret_chats: false,
    api_id: apiId,
    api_hash: apiHash,
    system_language_code: "en",
    device_model: "OpenClaw Telegram User Driver",
    system_version: process.platform,
    application_version: "1",
  };
  return {
    parameters,
    ...user,
  };
}

function qrEncoder(env) {
  const name = process.platform === "win32" ? "qrencode.exe" : "qrencode";
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) {
      continue;
    }
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) {
        return file;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

async function readOwnerPassword(input, terminal, signal) {
  signal.throwIfAborted();
  if (!input.isTTY || input.isRaw || typeof input.setRawMode !== "function") {
    throw new Error("Password entry requires a private interactive terminal");
  }
  const keys = new PassThrough();
  const prompt = createInterface({ input: keys, terminal: true, historySize: 0 });
  const close = () => prompt.close();
  try {
    input.setRawMode(true);
    if (!input.isRaw) {
      throw new Error("Unable to disable terminal echo for password entry");
    }
    const answer = new Promise((acceptLine, reject) => {
      prompt.once("line", acceptLine);
      prompt.once("error", () => reject(new Error("Password input failed")));
      prompt.once("close", () => reject(new Error("Password entry cancelled")));
    });
    prompt.once("SIGTSTP", close);
    input.once("error", close);
    input.pipe(keys);
    terminal.write("Telegram Test Server password (hidden) ");
    const password = await untilAborted(answer, signal);
    if (!password || input.readableEnded) {
      throw new Error("Password entry cancelled");
    }
    return password;
  } finally {
    input.unpipe(keys);
    input.off("error", close);
    prompt.close();
    keys.destroy();
    input.setRawMode(false);
    terminal.write("\n");
  }
}

export function ownerLogin(env, terminal = process.stderr, input = process.stdin) {
  if (!terminal.isTTY || env.TELEGRAM_PROOF_AUTHORITY_FILE || env.TELEGRAM_PROOF_PARENT_PID) {
    throw new Error("QR repair requires the tester owner's interactive terminal outside a proof");
  }
  const encoder = qrEncoder(env);
  if (!encoder) {
    throw new Error("Install qrencode before repairing the Telegram Test Server session");
  }
  let previous;
  const showQr = (link) => {
    if (typeof link !== "string" || !link.startsWith("tg://login?token=")) {
      throw new Error("Invalid Telegram QR request");
    }
    if (link === previous) {
      return;
    }
    // The link authorizes the device. Keep it out of argv, JSON, and redirected output.
    const result = spawnSync(encoder, ["-t", "UTF8"], {
      input: link,
      env: { PATH: env.PATH, SystemRoot: env.SystemRoot },
      encoding: "utf8",
      timeout: 5_000,
    });
    if (result.status !== 0 || !result.stdout) {
      throw new Error("Could not display the Telegram QR code");
    }
    terminal.write(
      "Scan with the expected Telegram Test Server account under Settings > Devices.\n" +
        result.stdout,
    );
    previous = link;
  };
  return { showQr, readPassword: (signal) => readOwnerPassword(input, terminal, signal) };
}

export function telegramDoctor(env, probe) {
  const { apiId, apiHash, config, configPath, sutUsername, defaultChat } = telegramSettings(
    env,
    true,
  );
  let tdjson = "";
  try {
    tdjson = probe(localTelegramLibrary(env, config)).path;
  } catch {
    // Native loader errors can include private filenames.
  }
  const hasApiId = Number.isSafeInteger(apiId) && apiId > 0;
  const hasApiHash = typeof apiHash === "string" && Boolean(apiHash);
  const testDc = config.testDc === true;
  const tdjsonLoads = Boolean(tdjson);
  const ok = Boolean(
    tdjsonLoads &&
    hasApiId &&
    hasApiHash &&
    defaultChat &&
    sutUsername &&
    testDc &&
    config.testerUserId,
  );
  return {
    ok,
    configPath,
    tdjson,
    tdjsonLoads,
    tdjsonError: tdjsonLoads ? "" : "TDLib probe failed",
    hasApiId,
    hasApiHash,
    hasDefaultChat: Boolean(defaultChat),
    hasSutIdentity: Boolean(sutUsername),
    hasTesterIdentity: Boolean(config.testerUserId),
    testDc,
    testerUsername: typeof config.testerUsername === "string" ? config.testerUsername : "",
    hasQrencode: Boolean(qrEncoder(env)),
    next: ok
      ? "run status --json"
      : tdjsonLoads
        ? "run run-mock-sut-user-e2e.mjs to restore the leased session"
        : "run npm ci --include=optional --ignore-scripts in the skill's runtime directory",
  };
}

export async function telegramChats(request, configuredChat, limit) {
  const { chat_ids } = await request({ _: "getChats", chat_list: { _: "chatListMain" }, limit });
  const chats = [];
  async function append(id, source) {
    const chat = await request({ _: "getChat", chat_id: id }, 10000);
    chats.push({
      id: chat.id,
      title: chat.title ?? null,
      type: chat.type?._ ?? null,
      unreadCount: chat.unread_count ?? null,
      source,
    });
  }
  for (const id of chat_ids) {
    await append(id, "main");
  }
  const configured = Number(configuredChat);
  if (
    /^-?\d+$/u.test(configuredChat) &&
    Number.isSafeInteger(configured) &&
    configured &&
    !chat_ids.includes(configured)
  ) {
    try {
      await append(configured, "configured");
    } catch (error) {
      if (!missingChat(error)) {
        throw error;
      }
    }
  }
  return { ok: true, configuredChat, chats };
}

export async function authorizeTelegramUser(client, user, signal, repair) {
  const updates = client.iterUpdates();
  let configured = false;
  let requested = false;
  try {
    signal.throwIfAborted();
    const version = await untilAborted(client.invoke({ _: "getOption", name: "version" }), signal);
    while (true) {
      const { done, value } = await untilAborted(updates.next(), signal);
      if (done) {
        throw new Error("TDLib closed during authorization");
      }
      if (value._ !== "updateAuthorizationState") {
        continue;
      }
      switch (value.authorization_state._) {
        case "authorizationStateWaitTdlibParameters":
          if (configured) {
            throw new Error("TDLib rejected the saved parameters");
          }
          configured = true;
          signal.throwIfAborted();
          await untilAborted(client.invoke(user.parameters), signal);
          break;
        case "authorizationStateWaitPhoneNumber":
          if (!repair) {
            return null;
          }
          if (requested) {
            throw new Error("Telegram cancelled the QR request");
          }
          requested = true;
          signal.throwIfAborted();
          await untilAborted(
            client.invoke({ _: "requestQrCodeAuthentication", other_user_ids: [] }),
            signal,
          );
          break;
        case "authorizationStateWaitOtherDeviceConfirmation":
          if (!repair) {
            return null;
          }
          signal.throwIfAborted();
          repair.showQr(value.authorization_state.link);
          break;
        case "authorizationStateWaitPassword": {
          if (!repair) {
            return null;
          }
          const password = await repair.readPassword(signal);
          signal.throwIfAborted();
          try {
            await untilAborted(
              client.invoke({ _: "checkAuthenticationPassword", password }),
              signal,
            );
          } catch {
            signal.throwIfAborted();
            throw new Error("Telegram password verification failed");
          }
          break;
        }
        case "authorizationStateReady":
          return version.value;
        case "authorizationStateClosing":
        case "authorizationStateClosed":
        case "authorizationStateLoggingOut":
          throw new Error("TDLib closed during authorization");
        default:
          if (repair) {
            throw new Error(
              "The tester needs another sign-in step. Ask the account owner to finish it.",
            );
          }
          return null;
      }
    }
  } finally {
    await updates.return();
  }
}

function missingChat(error) {
  return error.code === 400 && error.message === "Chat not found";
}

// A sender is a single account. A public group or an invite link is never a sender.
export async function privateChatUserId(request, username) {
  if (!/^[a-zA-Z0-9_]+$/u.test(username)) {
    return undefined;
  }
  const chat = await request({ _: "searchPublicChat", username });
  if (
    chat.type?._ === "chatTypePrivate" &&
    chat.type.user_id === chat.id &&
    Number.isSafeInteger(chat.id) &&
    chat.id > 0
  ) {
    return chat.id;
  }
  return undefined;
}

export async function resolveTelegramChat(
  request,
  selector,
  requireMembership = false,
  pageMs = requireMembership ? 10_000 : 30_000,
) {
  if (!selector) {
    throw new Error("Missing chat. Pass --chat or configure a default chat.");
  }
  if (
    selector.startsWith("https://t.me/+") ||
    selector.startsWith("tg://join") ||
    selector.includes("joinchat")
  ) {
    return (await request({ _: "joinChatByInviteLink", invite_link: selector })).id;
  }
  if (selector.startsWith("@") || /^https:\/\/t\.me\/[^/]+$/u.test(selector)) {
    return (
      await request({
        _: "searchPublicChat",
        username: selector.replace(/^@|^https:\/\/t\.me\//u, ""),
      })
    ).id;
  }
  const id = Number(selector);
  if (!/^-?\d+$/u.test(selector) || !Number.isSafeInteger(id) || id === 0) {
    throw new Error("Invalid chat id");
  }
  const get = async () => {
    try {
      return (await request({ _: "getChat", chat_id: id }, 10_000)).id;
    } catch (error) {
      if (!missingChat(error)) {
        throw error;
      }
      return undefined;
    }
  };
  const loaded = await get();
  if (loaded !== undefined) {
    return loaded;
  }
  // A restored tester may have no chat list in memory. Only exhausting both
  // lists under the original deadline proves that the configured group is absent.
  for (const list of ["chatListMain", "chatListArchive"]) {
    for (;;) {
      try {
        await request({ _: "loadChats", chat_list: { _: list }, limit: 100 }, pageMs);
      } catch (error) {
        if (error.code !== 404) {
          throw error;
        }
        if (requireMembership) {
          break;
        }
      }
      const refreshed = await get();
      if (refreshed !== undefined) {
        return refreshed;
      }
      if (!requireMembership) {
        throw new Error("Chat not found for the tester account");
      }
    }
  }
  throw new Error(
    "[credential_state_missing_group] Configured group absent after loading both chat lists",
  );
}

export function telegramRequest(client, signal, deadline = Infinity) {
  return (query, cap = 20_000) =>
    duringWindow(() => client.invoke(query), Math.min(cap, deadline - performance.now()), signal);
}

export async function leasedTester(request, user, timeout) {
  const me = await request({ _: "getMe" }, timeout);
  if (
    !Number.isSafeInteger(me.id) ||
    me.id <= 0 ||
    me.type?._ === "userTypeBot" ||
    String(user.config.testerUserId) !== String(me.id)
  ) {
    throw new Error("The leased tester does not match the saved identity");
  }
  return me;
}

export function publicUser(me) {
  return {
    id: me.id,
    firstName: me.first_name ?? null,
    lastName: me.last_name ?? null,
    username: me.usernames?.active_usernames?.[0] ?? null,
    isBot: false,
  };
}

export async function telegramStatus(request, user, version, { requireChat, checkChat }) {
  if (!version) {
    return { ok: false, authorized: false, next: "login --qr" };
  }
  const me = await leasedTester(request, user, 10_000);
  const selected = checkChat ? await resolveTelegramChat(request, checkChat) : null;
  const access = selected ? await canSendToGroup(request, selected, me.id) : null;
  const chatId = requireChat ? await resolveTelegramChat(request, requireChat, true) : null;
  const identity = publicUser(me);
  const saved = {
    ...user.config,
    testerUserId: me.id,
    testerUsername: identity.username ?? "",
    testerFirstName: identity.firstName ?? "",
    testerLastName: identity.lastName ?? "",
  };
  chmodSync(user.configPath, 0o600);
  writeFileSync(user.configPath, JSON.stringify(saved, null, 2) + "\n", { mode: 0o600 });
  return {
    ok: true,
    authorized: true,
    testDc: user.parameters.use_test_dc,
    tdlibVersion: version,
    testerGroupWriteAccess: access,
    user: identity,
    ...(chatId === null ? {} : { chatId }),
  };
}

export async function canSendToGroup(request, chatId, testerId) {
  const chat = await request({ _: "getChat", chat_id: chatId });
  const kind = chat.type._;
  if (kind === "chatTypePrivate") {
    return false;
  }
  const deny = () => {
    throw new Error(
      "Telegram QA tester group access failed. Verify group membership and text permissions.",
    );
  };
  if (!["chatTypeBasicGroup", "chatTypeSupergroup"].includes(kind) || chat.type.is_channel) {
    deny();
  }
  const { status } = await request({
    _: "getChatMember",
    chat_id: chatId,
    member_id: { _: "messageSenderUser", user_id: testerId },
  });
  const member = status._;
  if (
    ![
      "chatMemberStatusCreator",
      "chatMemberStatusAdministrator",
      "chatMemberStatusMember",
      "chatMemberStatusRestricted",
    ].includes(member)
  ) {
    deny();
  }
  if (
    ["chatMemberStatusCreator", "chatMemberStatusRestricted"].includes(member) &&
    status.is_member !== true
  ) {
    deny();
  }
  if (kind === "chatTypeBasicGroup") {
    const group = await request({ _: "getBasicGroup", basic_group_id: chat.type.basic_group_id });
    if (group.is_active !== true) {
      deny();
    }
  }
  if (member === "chatMemberStatusCreator" || member === "chatMemberStatusAdministrator") {
    return true;
  }
  if (
    member === "chatMemberStatusRestricted" &&
    status.permissions?.can_send_basic_messages !== true
  ) {
    deny();
  }
  if (chat.permissions?.can_send_basic_messages === true) {
    return true;
  }
  if (kind === "chatTypeSupergroup") {
    const info = await request({
      _: "getSupergroupFullInfo",
      supergroup_id: chat.type.supergroup_id,
    });
    if (
      Number.isInteger(info.unrestrict_boost_count) &&
      info.unrestrict_boost_count > 0 &&
      Number.isInteger(info.my_boost_count) &&
      info.my_boost_count >= info.unrestrict_boost_count
    ) {
      return true;
    }
  }
  return deny();
}
