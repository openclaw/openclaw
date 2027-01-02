import { createHmac, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { text as readBody } from "node:stream/consumers";
import { afterEach, expect, it, vi } from "vitest";
import { writeRestartToolCalls } from "./gateway-restart.test-support.js";
import { DISCORD_LOOPBACK, startDiscordLoopback } from "./helpers/discord-loopback.js";
import { closeHttpServer, listenLoopback } from "./helpers/gateway-integration-fixtures.js";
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

const D = DISCORD_LOOPBACK;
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
])(
  "sends the current instruction when a background command ends: $name",
  { timeout: 240_000 },
  async ({ channel, target, restart, key, update }) => {
    const chat = await (channel === "slack" ? startSlackChannel() : startDiscordChannel(target));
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

    await vi.waitFor(() => chat.send(instance.url, "Start the check."), {
      timeout: 60_000,
      interval: 500,
    });
    await vi.waitFor(() => expect(model.requests.length, evidence()).toBeGreaterThanOrEqual(2), {
      timeout: 60_000,
    });
    expect(model.requests[0]!.split(INSTRUCTION)).toHaveLength(2);
    await vi.waitFor(() => expect(chat.posts.length, evidence()).toBeGreaterThan(0), {
      timeout: 30_000,
    });

    if (restart) {
      await instance.stopGateway();
      await instance.startGateway();
    }
    if (update !== "none") {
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
    await fs.writeFile(gate, "");
    const wakes = () =>
      model.requests.filter((body) =>
        body.includes(restart ? "This background command" : "CHECK_FINISHED"),
      );
    await vi.waitFor(() => expect(wakes().length, evidence()).toBeGreaterThan(0), {
      timeout: 90_000,
    });

    for (const wake of wakes()) {
      expect({
        original: wake.split(INSTRUCTION).length - 1,
        edited: wake.split(EDITED).length - 1,
        removed: wake.match(/## Conversation Context\\+n\(removed\)/gu)?.length ?? 0,
      }).toEqual({
        original: 1,
        edited: update === "edited" ? 1 : 0,
        removed: update === "removed" ? 1 : 0,
      });
    }
  },
);
