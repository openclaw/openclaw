import { createHmac, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { text as readBody } from "node:stream/consumers";
import { startMatrixServer, startTelegramServer, startWhatsAppServer } from "@openclaw/crabline";
import { afterEach, expect, it, vi } from "vitest";
import { createWhatsAppQaAuthState } from "../extensions/whatsapp/api.js";
import { writeRestartToolCalls } from "./gateway-restart.test-support.js";
import { DISCORD_LOOPBACK, startDiscordLoopback } from "./helpers/discord-loopback.js";
import {
  closeHttpServer,
  connectProofClient,
  listenLoopback,
} from "./helpers/gateway-integration-fixtures.js";
import { createOpenAiResponsesModelConfig } from "./helpers/openai-responses-model-fixture.js";
import {
  isCompletionCheckRequest,
  writeOpenAiResponsesText,
} from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";

const CHANNEL = "C00000001";
const USER = "U00000001";
const BOT = "U00000099";
const TEAM = "T00000001";
const ROOT_TS = "1700000000.000001";
const SECRET = "loopback-signing-secret";
const INSTRUCTION = "CHANNEL_RULE_ONE: finish every answer with the word heron.";
const EDITED = "CHANNEL_RULE_TWO: finish every answer with the word osprey.";
const OTHER_CHAT = "CHANNEL_RULE_OTHER: finish every answer with the word magpie.";
const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

async function startSlackApi() {
  const posts: URLSearchParams[] = [];
  const server = createServer((request, response) => {
    void readBody(request).then((raw) => {
      const form = new URLSearchParams(raw);
      const method = request.url?.split("/").at(-1)?.split("?")[0];
      let reply: Record<string, unknown> = { ok: true };
      if (method === "auth.test") {
        reply = { ok: true, user_id: BOT, bot_id: "B00000099", team_id: TEAM, user: "fixture" };
      } else if (method === "conversations.info") {
        reply = {
          ok: true,
          channel: { id: form.get("channel"), name: "ops", is_channel: true, is_member: true },
        };
      } else if (method === "conversations.replies" || method === "conversations.history") {
        reply = { ok: true, messages: [], has_more: false };
      } else if (method === "users.info") {
        reply = { ok: true, user: { id: form.get("user"), name: "fixture-user", team_id: TEAM } };
      } else if (method === "chat.postMessage" || method === "chat.startStream") {
        posts.push(form);
        reply = {
          ok: true,
          channel: form.get("channel"),
          ts: `1700000100.${String(posts.length).padStart(6, "0")}`,
        };
      }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
    });
  });
  const url = await listenLoopback(server);
  cleanups.push(() => closeHttpServer(server));
  return { url, posts };
}

async function startModel(command: string) {
  const requests: string[] = [];
  let launched = false;
  const server = createServer((request, response) => {
    void readBody(request).then((body) => {
      const id = String(requests.length + 1);
      const answer = (text: string) =>
        writeOpenAiResponsesText(response, { text, messageId: `msg_${id}`, responseId: `r_${id}` });
      if (!body.includes("Start the check") || isCompletionCheckRequest(body)) {
        answer("NO_REPLY");
        return;
      }
      requests.push(body);
      if (!launched) {
        launched = true;
        writeRestartToolCalls(
          response,
          `r_${id}`,
          [
            {
              type: "function_call",
              id: `fc_${id}`,
              call_id: `call_${id}`,
              name: "exec",
              arguments: JSON.stringify({ command, background: true }),
              status: "completed",
            },
          ],
          { argumentEvent: "done" },
        );
        return;
      }
      answer("Noted, heron.");
    });
  });
  const url = await listenLoopback(server);
  cleanups.push(() => closeHttpServer(server));
  return { url, requests };
}

async function sendThreadMessage(gatewayUrl: string, text: string) {
  const body = JSON.stringify({
    type: "event_callback",
    team_id: TEAM,
    api_app_id: "A00000001",
    event_id: `Ev${randomUUID()}`,
    event_time: 1700000001,
    event: {
      type: "app_mention",
      user: USER,
      text: `<@${BOT}> ${text}`,
      ts: "1700000001.000001",
      thread_ts: ROOT_TS,
      channel: CHANNEL,
      event_ts: "1700000001.000001",
    },
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", SECRET).update(`v0:${timestamp}:${body}`).digest("hex");
  const response = await fetch(`${gatewayUrl.replace(/^ws/u, "http")}/slack/events`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": `v0=${signature}`,
    },
    body,
  });
  expect(response.ok, `Slack event refused: ${response.status}`).toBe(true);
}

async function startSlackChannel() {
  const slack = await startSlackApi();
  return {
    ready: undefined,
    recordsReplies: true,
    id: "slack",
    owner: `slack:${USER}`,
    env: { SLACK_API_URL: `${slack.url}/api/` },
    posts: slack.posts,
    diagnostics: () => "",
    config: (key: string, rule: object) => ({
      enabled: true,
      mode: "http",
      botToken: "xoxb-loopback",
      signingSecret: SECRET,
      groupPolicy: "allowlist",
      channels: { [key]: rule },
    }),
    send: (gatewayUrl: string, text: string) => sendThreadMessage(gatewayUrl, text),
  };
}

async function startDiscordChannel(target: string) {
  const discord = await startDiscordLoopback();
  cleanups.push(() => discord.close());
  return {
    ready: undefined,
    recordsReplies: true,
    id: "discord",
    owner: `discord:${DISCORD_LOOPBACK.user}`,
    env: { DISCORD_API_URL: discord.apiUrl },
    posts: discord.posts,
    diagnostics: () => `unhandled=${[...new Set(discord.unhandled)].join(", ")}`,
    config: (key: string, rule: object) => ({
      enabled: true,
      token: DISCORD_LOOPBACK.token,
      groupPolicy: "allowlist",
      commands: { native: false },
      guilds: { [DISCORD_LOOPBACK.guild]: { requireMention: false, channels: { [key]: rule } } },
    }),
    send: async (_gatewayUrl: string, text: string) => discord.send(target, text),
  };
}

const WA_GROUP = "120363000000000001@g.us";
const WA_USER = "+15550000001";
const WA_OTHER_USER = "+15550000002";
const WA_ACCOUNT = "work";

async function startWhatsAppChannel(target: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-whatsapp-rule-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const posts: unknown[] = [];
  const replies: string[] = [];
  const selfJid = "15550000000@s.whatsapp.net";
  const whatsapp = await startWhatsAppServer({
    selfJid,
    recorderPath: path.join(root, "wire.jsonl"),
    onEvent: (event) => {
      const sent = event as {
        type?: string;
        body?: { key?: { fromMe?: boolean; remoteJid?: string }; tag?: string };
      };
      if (sent.type === "api" && (sent.body?.key?.fromMe || sent.body?.tag === "message")) {
        posts.push(sent.body);
        const recipient = sent.body.key?.remoteJid?.split("@")[0];
        if (recipient) {
          replies.push(`+${recipient}`);
        }
      }
    },
  });
  cleanups.push(() => whatsapp.close());
  const authDir = await createWhatsAppQaAuthState({ parentDir: root, selfJid, name: "fixture" });
  const { adminToken, endpoints } = whatsapp.manifest;
  const isGroup = target.endsWith("@g.us");
  const sendFrom = async (user: string, text: string) => {
    const senderJid = `${user.slice(1)}@s.whatsapp.net`;
    const response = await fetch(endpoints.adminInboundUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "x-crabline-admin-token": adminToken },
      body: JSON.stringify({ chatJid: isGroup ? target : senderJid, senderJid, text }),
    });
    expect(response.ok, `WhatsApp message refused: ${response.status}`).toBe(true);
  };
  return {
    replies,
    sendFrom,
    accountId: WA_ACCOUNT,
    user: WA_USER,
    otherUser: WA_OTHER_USER,
    id: "whatsapp",
    owner: `whatsapp:${WA_USER}`,
    env: { OPENCLAW_WHATSAPP_WEB_SOCKET_URL: endpoints.baileysWebSocketUrl },
    posts,
    ready: "Listening for WhatsApp inbound messages",
    recordsReplies: !isGroup,
    diagnostics: () => "",
    config: (key: string, { systemPrompt }: { enabled: boolean; systemPrompt?: string }) => {
      const other = { systemPrompt: OTHER_CHAT };
      const chats = (rules: object) => (isGroup ? { groups: rules } : { direct: rules });
      return {
        enabled: true,
        defaultAccount: "home",
        ...chats({ "*": other }),
        accounts: {
          home: { enabled: false },
          [WA_ACCOUNT]: {
            authDir,
            dmPolicy: "allowlist",
            allowFrom: [WA_USER, WA_OTHER_USER],
            groupPolicy: "open",
            ...chats({
              [isGroup ? "120363000000000002@g.us" : WA_OTHER_USER]: other,
              [key]: { ...(isGroup ? { requireMention: false } : {}), systemPrompt },
            }),
          },
        },
      };
    },
    send: (_gatewayUrl: string, text: string) => sendFrom(WA_USER, text),
  };
}

const TG_USER = "42000001";
const TG_OTHER_USER = "42000002";

async function startTelegramChannel() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-telegram-rule-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const posts: unknown[] = [];
  const replies: string[] = [];
  const telegram = await startTelegramServer({
    recorderPath: path.join(root, "wire.jsonl"),
    onEvent: (event) => {
      const sent = event as { type?: string; path?: string; body?: { chat_id?: unknown } };
      if (sent.type === "api" && /\/send(?:Rich)?Message$/u.test(sent.path ?? "")) {
        posts.push(sent.body);
        replies.push(String(sent.body?.chat_id));
      }
    },
  });
  cleanups.push(() => telegram.close());
  const { adminToken, botToken, endpoints } = telegram.manifest;
  const sendFrom = async (user: string, text: string) => {
    const response = await fetch(endpoints.adminInboundUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "x-crabline-admin-token": adminToken },
      body: JSON.stringify({ chatId: user, fromId: Number(user), chatType: "private", text }),
    });
    expect(response.ok, `Telegram message refused: ${response.status}`).toBe(true);
  };
  return {
    replies,
    sendFrom,
    accountId: "default",
    user: TG_USER,
    otherUser: TG_OTHER_USER,
    id: "telegram",
    owner: `telegram:${TG_USER}`,
    env: {},
    posts,
    ready: "starting provider",
    recordsReplies: true,
    diagnostics: () => "",
    config: (key: string, { systemPrompt }: { enabled: boolean; systemPrompt?: string }) => ({
      enabled: true,
      botToken,
      apiRoot: endpoints.apiRoot,
      dmPolicy: "allowlist",
      allowFrom: [TG_USER, TG_OTHER_USER],
      streaming: { mode: "off" },
      direct: { [TG_OTHER_USER]: { systemPrompt: OTHER_CHAT }, [key]: { systemPrompt } },
    }),
    send: (_gatewayUrl: string, text: string) => sendFrom(TG_USER, text),
  };
}

const TALK_ROOM = "abcd1234";

async function startNextcloudTalkChannel() {
  const posts: string[] = [];
  const server = createServer((request, response) => {
    void readBody(request).then((raw) => {
      const isRoomLookup = request.url?.includes("/room/");
      if (!isRoomLookup && request.url?.endsWith("/message")) {
        posts.push(raw);
      }
      const data = isRoomLookup
        ? { type: 2, token: TALK_ROOM }
        : { id: 100 + posts.length, timestamp: 1_700_000_000 };
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ ocs: { meta: { status: "ok" }, data } }));
    });
  });
  const baseUrl = await listenLoopback(server);
  cleanups.push(() => closeHttpServer(server));
  return {
    ready: undefined,
    recordsReplies: true,
    id: "nextcloud-talk",
    owner: "nextcloud-talk:alice",
    env: {},
    posts,
    diagnostics: () => "",
    config: (key: string, { systemPrompt }: { enabled: boolean; systemPrompt?: string }) => {
      const other = { requireMention: false, systemPrompt: OTHER_CHAT };
      return {
        enabled: true,
        defaultAccount: "home",
        rooms: { [key]: other },
        accounts: {
          home: { enabled: false },
          work: {
            baseUrl,
            botSecret: SECRET,
            apiUser: "fixture",
            apiPassword: "test-placeholder",
            network: { dangerouslyAllowPrivateNetwork: true },
            groupPolicy: "open",
            rooms: { "*": other, efgh5678: other, [key]: { requireMention: false, systemPrompt } },
          },
        },
      };
    },
    send: async (gatewayUrl: string, text: string) => {
      const body = JSON.stringify({
        type: "Create",
        actor: { type: "Person", id: "alice", name: "Alice" },
        object: { type: "Note", id: "1", name: text, content: text, mediaType: "text/plain" },
        target: { type: "Collection", id: TALK_ROOM, name: "Operations" },
      });
      const random = randomUUID();
      const result = await fetch(`${gatewayUrl.replace("ws:", "http:")}/nextcloud-talk-webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-nextcloud-talk-random": random,
          "x-nextcloud-talk-signature": createHmac("sha256", SECRET)
            .update(random + body)
            .digest("hex"),
          "x-nextcloud-talk-backend": baseUrl,
        },
        body,
      });
      expect(result.status).toBe(200);
    },
  };
}

const IRC_CHANNEL = "#Ops";

async function startIrcChannel() {
  const posts: string[] = [];
  const joined = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    let pending = "";
    socket.setEncoding("utf8");
    socket.on("error", () => socket.destroy());
    socket.on("close", () => joined.delete(socket));
    socket.on("data", (chunk: string) => {
      const lines = (pending + chunk).split(/\r?\n/u);
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith("USER ")) {
          socket.write(":loopback 001 fixture :Welcome\r\n");
        } else if (line.startsWith("PING ")) {
          socket.write(`PONG ${line.slice(5)}\r\n`);
        } else if (line.startsWith("JOIN ")) {
          joined.add(socket);
        } else if (line.startsWith("PRIVMSG ")) {
          posts.push(line);
        }
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  cleanups.push(async () => {
    for (const socket of joined) {
      socket.destroy();
    }
    await new Promise((resolve) => {
      server.close(resolve);
    });
  });
  const { port } = server.address() as net.AddressInfo;
  return {
    ready: undefined,
    recordsReplies: true,
    id: "irc",
    owner: "irc:alice!fixture@example.com",
    env: {},
    posts,
    diagnostics: () => `joined=${joined.size}`,
    config: (key: string, { systemPrompt }: { enabled: boolean; systemPrompt?: string }) => {
      const other = { requireMention: false, systemPrompt: OTHER_CHAT };
      return {
        enabled: true,
        defaultAccount: "home",
        groups: { [key]: other },
        accounts: {
          home: { enabled: false },
          work: {
            host: "127.0.0.1",
            port,
            tls: false,
            nick: "fixture",
            channels: [IRC_CHANNEL],
            groupPolicy: "open",
            groups: {
              "*": other,
              "#random": other,
              [key]: { requireMention: false, systemPrompt },
            },
          },
        },
      };
    },
    send: async (_gatewayUrl: string, text: string) => {
      const [socket] = joined;
      if (!socket) {
        throw new Error("The IRC channel has no member yet");
      }
      socket.write(`:alice!fixture@example.com PRIVMSG ${IRC_CHANNEL} :${text}\r\n`);
    },
  };
}

const MATRIX_ROOM = "!Ops:127.0.0.1";
const MATRIX_ALIAS = "#ops:127.0.0.1";

async function startMatrixChannel() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-matrix-rule-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const posts: unknown[] = [];
  const matrix = await startMatrixServer({
    recorderPath: path.join(root, "wire.jsonl"),
    onEvent: (event) => {
      const sent = event as { type?: string; path?: string };
      if (sent.type === "api" && sent.path?.includes("/send/m.room.message/")) {
        posts.push(sent);
      }
    },
  });
  cleanups.push(() => matrix.close());
  const { accessToken, adminToken, baseUrl, botUserId, endpoints } = matrix.manifest;
  let synced = false;
  const aliases = createServer((request, response) => {
    void (async () => {
      const body = await readBody(request);
      synced ||= /\/sync\?.*\bsince=/u.test(request.url ?? "");
      if (request.url?.includes("/directory/room/")) {
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ room_id: MATRIX_ROOM, servers: ["127.0.0.1"] }));
        return;
      }
      const reply = await fetch(new URL(request.url ?? "/", baseUrl), {
        method: request.method,
        headers: {
          authorization: request.headers.authorization ?? "",
          "content-type": "application/json",
        },
        ...(body ? { body } : {}),
      });
      response
        .writeHead(reply.status, { "content-type": "application/json" })
        .end(await reply.text());
    })().catch(() => response.destroy());
  });
  const homeserver = await listenLoopback(aliases);
  cleanups.push(() => closeHttpServer(aliases));
  return {
    ready: undefined,
    recordsReplies: true,
    id: "matrix",
    owner: "matrix:@alice:127.0.0.1",
    env: {},
    posts,
    diagnostics: () => "",
    config: (key: string, { systemPrompt }: { enabled: boolean; systemPrompt?: string }) => {
      const other = { requireMention: false, systemPrompt: OTHER_CHAT };
      return {
        enabled: true,
        defaultAccount: "home",
        accounts: {
          home: { enabled: false },
          work: {
            homeserver,
            accessToken,
            userId: botUserId,
            encryption: false,
            network: { dangerouslyAllowPrivateNetwork: true },
            groupPolicy: "open",
            groups: { "*": other, [key]: { requireMention: false, systemPrompt } },
          },
        },
      };
    },
    send: async (_gatewayUrl: string, text: string) => {
      if (!synced) {
        throw new Error("The Matrix account has not synced yet");
      }
      const response = await fetch(endpoints.adminInboundUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-crabline-admin-token": adminToken },
        body: JSON.stringify({
          roomId: MATRIX_ROOM,
          senderId: "@alice:127.0.0.1",
          threadId: "$root:127.0.0.1",
          text,
        }),
      });
      expect(response.ok, `Matrix message refused: ${response.status}`).toBe(true);
    },
  };
}

const D = DISCORD_LOOPBACK;
const matrixRow = { channel: "matrix", target: MATRIX_ROOM } as const;
const talkRow = { channel: "nextcloud-talk", target: TALK_ROOM } as const;
const ircRow = { channel: "irc", target: IRC_CHANNEL } as const;
const whatsappGroup = { channel: "whatsapp", target: WA_GROUP } as const;
const whatsappDirect = { channel: "whatsapp", target: WA_USER } as const;
const slackRow = { channel: "slack", target: CHANNEL } as const;
const discordRow = { channel: "discord", target: D.channel } as const;
const discordThread = { channel: "discord", target: D.thread } as const;
const kept = { restart: false, update: "none" } as const;
const restarted = { restart: true, update: "none" } as const;

it.skipIf(process.platform === "win32").each([
  { name: "Slack channel", ...slackRow, ...kept, key: CHANNEL },
  { name: "Slack channel across a restart", ...slackRow, ...restarted, key: CHANNEL },
  { name: "Slack channel by name across a restart", ...slackRow, ...restarted, key: "#ops" },
  { name: "edited Slack rule", ...slackRow, restart: false, key: CHANNEL, update: "edited" },
  { name: "removed Slack rule", ...slackRow, restart: false, key: CHANNEL, update: "removed" },
  { name: "Discord channel", ...discordRow, ...kept, key: D.channel },
  { name: "Discord channel across a restart", ...discordRow, ...restarted, key: D.channel },
  { name: "Discord channel by name across a restart", ...discordRow, ...restarted, key: "ops" },
  { name: "Discord wildcard", ...discordRow, ...kept, key: "*" },
  { name: "Discord thread by parent ID", ...discordThread, ...kept, key: D.channel },
  {
    name: "Discord thread by parent ID across a restart",
    ...discordThread,
    ...restarted,
    key: D.channel,
  },
  { name: "edited Discord rule", ...discordRow, restart: false, key: D.channel, update: "edited" },
  {
    name: "removed Discord rule",
    ...discordRow,
    restart: false,
    key: D.channel,
    update: "removed",
  },
  { name: "WhatsApp group across a restart", ...whatsappGroup, ...restarted, key: WA_GROUP },
  { name: "WhatsApp group wildcard", ...whatsappGroup, ...kept, key: "*" },
  { name: "WhatsApp direct chat", ...whatsappDirect, ...kept, key: WA_USER },
  {
    name: "WhatsApp direct chat after another sender wrote in the shared session",
    ...whatsappDirect,
    ...kept,
    key: WA_USER,
    update: "interrupted",
  },
  {
    name: "WhatsApp scheduled job after another sender wrote in the shared session",
    ...whatsappDirect,
    ...kept,
    key: WA_USER,
    update: "scheduled",
  },
  {
    name: "Telegram scheduled job after another sender wrote in the shared session",
    channel: "telegram",
    target: TG_USER,
    ...kept,
    key: TG_USER,
    update: "scheduled",
  },
  {
    name: "Control UI message in a WhatsApp session",
    ...whatsappDirect,
    ...kept,
    key: WA_USER,
    update: "control-ui",
  },
  {
    name: "Telegram direct chat after another sender wrote in the shared session",
    channel: "telegram",
    target: TG_USER,
    ...kept,
    key: TG_USER,
    update: "interrupted",
  },
  {
    name: "WhatsApp direct chat wildcard across a restart",
    ...whatsappDirect,
    ...restarted,
    key: "*",
  },
  {
    name: "edited WhatsApp group rule",
    ...whatsappGroup,
    restart: false,
    key: WA_GROUP,
    update: "edited",
  },
  {
    name: "removed WhatsApp direct rule",
    ...whatsappDirect,
    restart: false,
    key: WA_USER,
    update: "removed",
  },
  { name: "IRC channel", ...ircRow, ...kept, key: IRC_CHANNEL },
  { name: "Nextcloud Talk room across a restart", ...talkRow, ...restarted, key: TALK_ROOM },
  { name: "Matrix thread", ...matrixRow, ...kept, key: MATRIX_ROOM },
  {
    name: "Matrix thread by room alias across a restart",
    ...matrixRow,
    ...restarted,
    key: MATRIX_ALIAS,
  },
])(
  "sends the current instruction when a background command ends: $name",
  { timeout: 240_000 },
  async ({ channel, target, restart, key, update }) => {
    const chat = await (channel === "slack"
      ? startSlackChannel()
      : channel === "discord"
        ? startDiscordChannel(target)
        : channel === "telegram"
          ? startTelegramChannel()
          : channel === "irc"
            ? startIrcChannel()
            : channel === "nextcloud-talk"
              ? startNextcloudTalkChannel()
              : channel === "matrix"
                ? startMatrixChannel()
                : startWhatsAppChannel(target));
    const gate = path.join("/tmp", `openclaw-channel-rule-${randomUUID()}`);
    cleanups.push(() => fs.rm(gate, { force: true }));
    const model = await startModel(
      `until [ -e '${gate}' ]; do sleep 0.05; done; printf 'CHECK_%s' FINISHED`,
    );
    const config = createOpenAiResponsesModelConfig({
      baseUrl: model.url,
      providerId: "channel-rule",
      modelId: "channel-rule",
      reasoning: false,
      toolProfile: "coding",
    });
    config.models!.providers!["channel-rule"]!.apiKey = "test-placeholder";
    const instance = await createOpenClawTestInstance({
      name: "channel-instructions",
      config: {
        ...config,
        plugins: { ...config.plugins, entries: { [chat.id]: { enabled: true } } },
        commands: { ownerAllowFrom: [chat.owner] },
        tools: {
          profile: "coding",
          codeMode: false,
          toolSearch: false,
          exec: { host: "gateway", security: "full", ask: "off" },
        },
        channels: {
          [chat.id]: chat.config(key, { enabled: true, systemPrompt: INSTRUCTION }),
        },
      },
      env: {
        OPENCLAW_SKIP_CHANNELS: undefined,
        OPENCLAW_SKIP_PROVIDERS: undefined,
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        ...chat.env,
      },
    });
    cleanups.push(() => instance.cleanup());
    await instance.startGateway();
    const evidence = () =>
      `requests=${model.requests.length} posts=${chat.posts.length} ${chat.diagnostics()}\n${instance.logs().slice(-6000)}`;

    if (chat.ready) {
      await vi.waitFor(() => expect(instance.logs(), evidence()).toContain(chat.ready), {
        timeout: 60_000,
      });
    }
    await vi.waitFor(() => chat.send(instance.url, "Start the check."), {
      timeout: 60_000,
      interval: 500,
    });
    await vi.waitFor(() => expect(model.requests.length, evidence()).toBeGreaterThanOrEqual(2), {
      timeout: 60_000,
    });
    expect(model.requests[0]!.split(INSTRUCTION)).toHaveLength(2);
    if (chat.recordsReplies) {
      await vi.waitFor(() => expect(chat.posts.length, evidence()).toBeGreaterThan(0), {
        timeout: 30_000,
      });
    }

    const shared = update === "interrupted" || update === "scheduled";
    if (shared && "sendFrom" in chat) {
      await chat.sendFrom(chat.otherUser, "Any news?");
      await vi.waitFor(() => expect(chat.replies.at(-1), evidence()).toBe(chat.otherUser), {
        timeout: 60_000,
      });
    }
    const repliesBefore = "replies" in chat ? chat.replies.length : 0;
    if (shared) {
      const otherTurn = model.requests.at(-1)!;
      expect(otherTurn.lastIndexOf(OTHER_CHAT)).toBeGreaterThan(otherTurn.lastIndexOf(INSTRUCTION));
    }
    if (restart) {
      await instance.stopGateway();
      await instance.startGateway();
    }
    if (update === "edited" || update === "removed") {
      const savedConfig = JSON.parse(await fs.readFile(instance.configPath, "utf8"));
      savedConfig.channels[chat.id] = chat.config(key, {
        enabled: true,
        ...(update === "edited" ? { systemPrompt: EDITED } : {}),
      });
      await fs.writeFile(instance.configPath, JSON.stringify(savedConfig, null, 2));
      await vi.waitFor(
        () => expect(instance.logs()).toMatch(/config source revision \d+ accepted/u),
        {
          timeout: 30_000,
        },
      );
    }
    if (update === "scheduled" || update === "control-ui") {
      const client = await connectProofClient(instance);
      cleanups.push(() => client.stopAndWait());
      if (update === "control-ui") {
        await client.request("chat.send", {
          sessionKey: "agent:main:main",
          message: "DIRECT_CHECK",
          idempotencyKey: randomUUID(),
        });
      } else if ("accountId" in chat) {
        const job = await client.request<{ id: string }>("cron.add", {
          name: "channel rule",
          enabled: true,
          schedule: { kind: "every", everyMs: 3_600_000 },
          sessionTarget: "session:agent:main:main",
          wakeMode: "now",
          delivery: {
            mode: "announce",
            channel: chat.id,
            to: chat.user,
            accountId: chat.accountId,
          },
          payload: { kind: "agentTurn", message: "DIRECT_CHECK" },
        });
        await client.request("cron.run", { id: job.id, mode: "force" });
      }
    } else {
      await fs.writeFile(gate, "");
    }
    const marker =
      update === "scheduled" || update === "control-ui"
        ? "DIRECT_CHECK"
        : restart
          ? "This background command"
          : "CHECK_FINISHED";
    const wakes = () => model.requests.filter((body) => body.includes(marker));
    await vi.waitFor(() => expect(wakes().length, evidence()).toBeGreaterThan(0), {
      timeout: 90_000,
    });

    if (shared && "replies" in chat) {
      await vi.waitFor(
        () => expect(chat.replies.length, evidence()).toBeGreaterThan(repliesBefore),
        { timeout: 60_000 },
      );
      const latest = [INSTRUCTION, OTHER_CHAT, "(removed)"].toSorted(
        (left, right) => wakes()[0]!.lastIndexOf(right) - wakes()[0]!.lastIndexOf(left),
      )[0];
      expect(wakes()[0]).toContain(latest);
      expect({ rule: latest, repliedTo: chat.replies.slice(repliesBefore) }).toEqual({
        rule: INSTRUCTION,
        repliedTo: [chat.user],
      });
      return;
    }
    for (const wake of wakes()) {
      expect({
        original: wake.split(INSTRUCTION).length - 1,
        edited: wake.split(EDITED).length - 1,
        otherChat: wake.split(OTHER_CHAT).length - 1,
        removed: wake.match(/## Conversation Context\\+n\(removed\)/gu)?.length ?? 0,
      }).toEqual({
        original: 1,
        otherChat: 0,
        edited: update === "edited" ? 1 : 0,
        removed: update === "removed" ? 1 : 0,
      });
    }
  },
);
