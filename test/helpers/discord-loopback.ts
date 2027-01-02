import { createServer } from "node:http";
import { text as readBody } from "node:stream/consumers";
import { WebSocketServer, type WebSocket } from "ws";
import { closeHttpServer, listenLoopback } from "./gateway-integration-fixtures.js";

export const DISCORD_LOOPBACK = {
  bot: "100000000000000099",
  user: "100000000000000001",
  guild: "200000000000000001",
  channel: "300000000000000001",
  thread: "400000000000000001",
  token: `${Buffer.from("100000000000000099").toString("base64url")}.loopback.token`,
} as const;

const { bot, user, guild, channel, thread } = DISCORD_LOOPBACK;
const botUser = { id: bot, username: "fixture", discriminator: "0", global_name: null, bot: true };
const channels = [
  { id: channel, type: 0, guild_id: guild, name: "ops", position: 0, permission_overwrites: [] },
  {
    id: thread,
    type: 11,
    guild_id: guild,
    name: "check-thread",
    parent_id: channel,
    owner_id: user,
    thread_metadata: { archived: false, auto_archive_duration: 1440, locked: false },
  },
];
const guildRecord = {
  id: guild,
  name: "Fixture",
  owner_id: user,
  roles: [{ id: guild, name: "@everyone", permissions: "8", position: 0 }],
};

function snowflake() {
  return String((BigInt(Date.now()) - 1420070400000n) << 22n);
}

export async function startDiscordLoopback() {
  const posts: string[] = [];
  const unhandled: string[] = [];
  let origin = "";
  let socket: WebSocket | undefined;
  let sequence = 0;
  const server = createServer((request, response) => {
    void readBody(request).then((raw) => {
      const route = (request.url ?? "").replace(/^\/api\/v10/u, "").split("?")[0]!;
      const channelRoute = /^\/channels\/(\d+)(\/.*)?$/u.exec(route);
      let reply: unknown;
      if (route === "/gateway/bot") {
        reply = {
          url: origin.replace(/^http/u, "ws"),
          shards: 1,
          session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 },
        };
      } else if (route === "/users/@me") {
        reply = botUser;
      } else if (route === "/users/@me/guilds") {
        reply = [guildRecord];
      } else if (route === "/oauth2/applications/@me" || route === "/applications/@me") {
        reply = { id: bot, name: "fixture", flags: (1 << 19) | (1 << 15) };
      } else if (route === `/guilds/${guild}`) {
        reply = guildRecord;
      } else if (route === `/guilds/${guild}/channels`) {
        reply = [channels[0]];
      } else if (route.startsWith(`/guilds/${guild}/members/`)) {
        reply = { user: { id: route.split("/").at(-1), username: "member" }, roles: [] };
      } else if (/^\/applications\/\d+\/(?:guilds\/\d+\/)?commands$/u.test(route)) {
        reply = [];
      } else if (channelRoute && !channelRoute[2]) {
        reply = channels.find((entry) => entry.id === channelRoute[1]);
      } else if (channelRoute?.[2] === "/messages" && request.method === "GET") {
        reply = [];
      } else if (channelRoute?.[2] === "/messages" && request.method === "POST") {
        posts.push(raw);
        reply = {
          id: snowflake(),
          channel_id: channelRoute[1],
          author: botUser,
          content: "",
          timestamp: new Date().toISOString(),
        };
      } else if (channelRoute && request.method !== "GET") {
        response.writeHead(204).end();
        return;
      }
      if (reply === undefined) {
        unhandled.push(`${request.method} ${route}`);
      }
      response
        .writeHead(reply === undefined ? 404 : 200, { "content-type": "application/json" })
        .end(JSON.stringify(reply ?? { message: "Unknown", code: 0 }));
    });
  });
  const gateway = new WebSocketServer({ server });
  const dispatch = (target: WebSocket, type: string, data: unknown) =>
    target.send(JSON.stringify({ op: 0, t: type, s: ++sequence, d: data }));
  gateway.on("connection", (client) => {
    client.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }));
    client.on("message", (raw) => {
      const packet = JSON.parse((raw as Buffer).toString("utf8")) as { op: number };
      if (packet.op === 1) {
        client.send(JSON.stringify({ op: 11 }));
      } else if (packet.op === 2 || packet.op === 6) {
        dispatch(client, "READY", {
          v: 10,
          user: botUser,
          guilds: [{ id: guild, unavailable: true }],
          session_id: "loopback",
          resume_gateway_url: origin.replace(/^http/u, "ws"),
          application: { id: bot, flags: 0 },
        });
        dispatch(client, "GUILD_CREATE", {
          ...guildRecord,
          channels: [channels[0]],
          threads: [channels[1]],
          members: [],
          emojis: [],
          voice_states: [],
          presences: [],
          member_count: 2,
        });
        socket = client;
      }
    });
    client.on("close", () => {
      socket = socket === client ? undefined : socket;
    });
  });
  origin = await listenLoopback(server);
  return {
    apiUrl: `${origin}/api/v10`,
    posts,
    unhandled,
    send(channelId: string, text: string) {
      if (!socket) {
        throw new Error("Discord loopback has no connected Gateway");
      }
      dispatch(socket, "MESSAGE_CREATE", {
        id: snowflake(),
        type: 0,
        channel_id: channelId,
        guild_id: guild,
        author: { id: user, username: "fixture-user", discriminator: "0", global_name: null },
        member: { roles: [], joined_at: "2026-01-01T00:00:00.000Z", deaf: false, mute: false },
        content: `<@${bot}> ${text}`,
        timestamp: new Date().toISOString(),
        edited_timestamp: null,
        tts: false,
        mention_everyone: false,
        mentions: [botUser],
        mention_roles: [],
        attachments: [],
        embeds: [],
        pinned: false,
      });
    },
    async close() {
      for (const client of gateway.clients) {
        client.terminate();
      }
      gateway.close();
      await closeHttpServer(server);
    },
  };
}
