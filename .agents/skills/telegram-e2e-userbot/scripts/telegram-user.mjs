import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { duringWindow, untilAborted } from "./telegram-client.mjs";

function expandHome(path) {
  return path.startsWith("~/") ? homedir() + path.slice(1) : path;
}

export function restoredTelegramUser(env) {
  const root = expandHome(
    env.TELEGRAM_E2E_STATE_DIR || join(homedir(), ".local/share/telegram-e2e-bot-to-bot"),
  );
  const directory = expandHome(env.TELEGRAM_USER_DRIVER_STATE_DIR || join(root, "user-driver"));
  const configPath = join(directory, "config.local.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const apiId = Number(env.TELEGRAM_USER_DRIVER_API_ID || config.apiId);
  const apiHash = env.TELEGRAM_USER_DRIVER_API_HASH || config.apiHash;
  const key = env.TELEGRAM_USER_DRIVER_DB_ENCRYPTION_KEY || config.databaseEncryptionKey;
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
      String(config.defaultChatId || ""),
  };
}

export async function authorizeTelegramUser(client, user, signal) {
  const updates = client.iterUpdates();
  let configured = false;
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
        case "authorizationStateReady":
          return version.value;
        case "authorizationStateClosing":
        case "authorizationStateClosed":
        case "authorizationStateLoggingOut":
          throw new Error("TDLib closed during authorization");
        default:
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
