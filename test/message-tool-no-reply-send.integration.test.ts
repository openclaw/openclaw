// Root-owned integration: the message tool in front of the public Telegram and Discord plugins.
// Each send reaches the channel's own payload preparation and a loopback transport, so the
// NO_REPLY refusal is decided on what that channel would actually post.
import { createServer } from "node:http";
import {
  closeOpenClawAgentDatabasesForTest,
  closeOpenClawStateDatabaseForTest,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { withStateDirEnv } from "openclaw/plugin-sdk/test-env";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { discordPlugin } from "../extensions/discord/api.js";
import { createDiscordLoopbackRest } from "../extensions/discord/test-api.js";
import { telegramPlugin } from "../extensions/telegram/api.js";
import { createMessageTool } from "../src/agents/tools/message-tool-execution.js";
import { stubMessageSecrets } from "../src/agents/tools/message-tool-execution.test-support.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../src/config/runtime-snapshot.js";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../src/plugins/runtime.js";
import { createTestRegistry } from "../src/test-utils/channel-plugins.js";
import { listenLoopback, readBody, replyJson } from "./telegram-http.test-support.js";

const DISCORD_CHANNEL = "323456789012345678";
const components = { blocks: [{ type: "text", text: "visible" }] };
const REFUSAL = { status: "suppressed", reason: "no_reply_control_token" };

const telegramPosts: Array<{ method: string; text?: unknown }> = [];
let telegram: Awaited<ReturnType<typeof listenLoopback>>;
let discord: Awaited<ReturnType<typeof createDiscordLoopbackRest>>;

beforeAll(async () => {
  telegram = await listenLoopback(
    createServer((request, response) => {
      readBody(request, (body) => {
        const method = request.url?.split("/").at(-1) ?? "";
        const fields = body ? (JSON.parse(body) as Record<string, unknown>) : {};
        telegramPosts.push({ method, text: fields.text });
        replyJson(response, {
          ok: true,
          result: { message_id: telegramPosts.length, date: 1, chat: { id: 123, type: "private" } },
        });
      });
    }),
  );
  discord = await createDiscordLoopbackRest({
    respond: ({ method }) =>
      method === "GET"
        ? { id: DISCORD_CHANNEL, type: 0 }
        : { id: "423456789012345678", channel_id: DISCORD_CHANNEL },
  });
});
afterAll(async () => {
  await telegram.close();
  await discord.close();
});
afterEach(() => {
  telegramPosts.length = 0;
  discord.requests.length = 0;
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
  clearRuntimeConfigSnapshot();
  resetPluginRuntimeStateForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function send(args: Record<string, unknown>) {
  vi.stubEnv("DISCORD_API_URL", `${discord.rest.options.baseUrl}/api/v10`);
  stubMessageSecrets();
  setActivePluginRegistry(
    createTestRegistry([
      { pluginId: "telegram", plugin: telegramPlugin, source: "test" },
      { pluginId: "discord", plugin: discordPlugin, source: "test" },
    ]),
  );
  const config = {
    channels: {
      telegram: { botToken: "123456:no-reply-proof", apiRoot: telegram.url },
      discord: { token: "test-token" },
    },
  } satisfies OpenClawConfig;
  setRuntimeConfigSnapshot(config);
  // A local operator run executes the send in this process: the same runner, channel
  // preparation and core delivery the Gateway runs for an agent's `message.action`.
  const tool = createMessageTool({
    config,
    agentSessionKey: "agent:main:main",
    conversationReadOrigin: "direct-operator",
  });
  return await withStateDirEnv("openclaw-no-reply-send-", async () =>
    tool.execute("no-reply-send", { action: "send", ...args }),
  );
}

const discordPosts = () =>
  discord.requests
    .filter((request) => request.method === "POST")
    .map((request) => JSON.parse(request.body) as Record<string, unknown>);

describe("message tool NO_REPLY sends through Telegram's prepared payload", () => {
  const telegramSend = (args: Record<string, unknown>) =>
    send({ channel: "telegram", target: "123", ...args });

  it.each([
    ["the bare token", { message: "NO_REPLY" }],
    ["the token beside Discord components Telegram ignores", { message: "NO_REPLY", components }],
    ["the token beside a caption Telegram ignores", { message: "NO_REPLY", caption: "Below." }],
    ["the token beside a blank location", { message: "NO_REPLY", location: "  " }],
  ])("refuses %s and posts nothing", async (_name, args) => {
    const result = await telegramSend(args);

    expect(result.details).toEqual({ ...REFUSAL, message: expect.any(String) });
    expect(telegramPosts).toEqual([]);
  });

  it.each([
    [
      "the content Telegram prefers over the token",
      { message: "NO_REPLY", content: "Deploy done." },
    ],
    ["ordinary text", { message: "Deploy done." }],
  ])("posts %s", async (_name, args) => {
    const result = await telegramSend(args);

    expect(result.details).not.toMatchObject({ status: "suppressed" });
    expect(telegramPosts).toEqual([{ method: "sendMessage", text: "Deploy done." }]);
  });
});

describe("message tool NO_REPLY sends through Discord's prepared payload", () => {
  const discordSend = (args: Record<string, unknown>) =>
    send({ channel: "discord", target: `channel:${DISCORD_CHANNEL}`, ...args });

  it("refuses the bare token and posts nothing", async () => {
    const result = await discordSend({ message: "NO_REPLY" });

    expect(result.details).toEqual({ ...REFUSAL, message: expect.any(String) });
    expect(discordPosts()).toEqual([]);
  });

  it("posts the components Discord sends beside the token", async () => {
    const result = await discordSend({ message: "NO_REPLY", components });

    expect(result.details).not.toMatchObject({ status: "suppressed" });
    expect(discordPosts()).toEqual([expect.objectContaining({ components: expect.any(Array) })]);
  });
});
