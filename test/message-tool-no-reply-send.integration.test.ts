// Root-owned integration: the message tool in front of the public Telegram, Discord, Google Chat,
// Feishu and Slack plugins. Telegram and Discord sends reach the channel's own payload preparation,
// then core delivery; the Google Chat and Feishu action handlers, and Slack's for a thread
// broadcast, post themselves. Each channel has a loopback transport, so the NO_REPLY refusal is
// checked against what that channel would actually post.
import { createServer } from "node:http";
import {
  closeOpenClawAgentDatabasesForTest,
  closeOpenClawStateDatabaseForTest,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { withStateDirEnv } from "openclaw/plugin-sdk/test-env";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { discordPlugin } from "../extensions/discord/api.js";
import { createDiscordLoopbackRest } from "../extensions/discord/test-api.js";
import { feishuPlugin } from "../extensions/feishu/api.js";
import { googlechatPlugin } from "../extensions/googlechat/api.js";
import { slackPlugin } from "../extensions/slack/api.js";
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

const googleChatApi = vi.hoisted(() => ({ origin: "https://chat.googleapis.com", loopback: "" }));

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>();
  return {
    ...actual,
    // Keep the real guarded fetch; only Google Chat API calls go to the loopback origin.
    fetchWithSsrFGuard: async (...args: Parameters<typeof actual.fetchWithSsrFGuard>) => {
      const [params] = args;
      return params.url.startsWith(`${googleChatApi.origin}/`)
        ? await actual.fetchWithSsrFGuard({
            ...params,
            url: params.url.replace(googleChatApi.origin, googleChatApi.loopback),
            policy: { allowPrivateNetwork: true },
          })
        : await actual.fetchWithSsrFGuard(...args);
    },
  };
});

// The service-account token exchange is Google's auth boundary, not part of the send.
vi.mock("../extensions/googlechat/src/auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../extensions/googlechat/src/auth.js")>()),
  getGoogleChatAccessToken: vi.fn(async () => "loopback-token"),
}));

const DISCORD_CHANNEL = "323456789012345678";
const GOOGLE_CHAT_SPACE = "spaces/AAQA1bC2dEf";
const SLACK_CHANNEL = "C0NOREPLY01";
const SLACK_THREAD = "1700000000.000001";
const components = { blocks: [{ type: "text", text: "visible" }] };
const REFUSAL = { status: "suppressed", reason: "no_reply_control_token" };

const telegramPosts: Array<{ method: string; text?: unknown }> = [];
const googleChatPosts: unknown[] = [];
const feishuPosts: unknown[] = [];
const slackPosts: Array<Record<string, unknown>> = [];
let telegram: Awaited<ReturnType<typeof listenLoopback>>;
let discord: Awaited<ReturnType<typeof createDiscordLoopbackRest>>;
let googleChat: Awaited<ReturnType<typeof listenLoopback>>;
let feishu: Awaited<ReturnType<typeof listenLoopback>>;
let slack: Awaited<ReturnType<typeof listenLoopback>>;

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
  googleChat = await listenLoopback(
    createServer((request, response) => {
      readBody(request, (body) => {
        if (request.method === "POST" && request.url?.includes("/messages")) {
          googleChatPosts.push(JSON.parse(body));
          replyJson(response, { name: `${GOOGLE_CHAT_SPACE}/messages/${googleChatPosts.length}` });
          return;
        }
        replyJson(response, { name: GOOGLE_CHAT_SPACE, spaceType: "SPACE" });
      });
    }),
  );
  googleChatApi.loopback = googleChat.url;
  feishu = await listenLoopback(
    createServer((request, response) => {
      readBody(request, (body) => {
        if (request.url?.startsWith("/open-apis/auth/")) {
          replyJson(response, { code: 0, tenant_access_token: "loopback-tenant", expire: 7200 });
          return;
        }
        if (request.url?.startsWith("/open-apis/im/v1/messages")) {
          feishuPosts.push((JSON.parse(body) as { content?: unknown }).content);
        }
        replyJson(response, { code: 0, msg: "success", data: { message_id: "om_loopback" } });
      });
    }),
  );
  slack = await listenLoopback(
    createServer((request, response) => {
      readBody(request, (body) => {
        const method = request.url?.split("/").at(-1) ?? "";
        if (method === "chat.postMessage") {
          slackPosts.push(
            request.headers["content-type"]?.includes("json")
              ? (JSON.parse(body) as Record<string, unknown>)
              : Object.fromEntries(new URLSearchParams(body)),
          );
        }
        replyJson(response, {
          ok: true,
          channel: method === "conversations.info" ? { id: SLACK_CHANNEL } : SLACK_CHANNEL,
          ts: `1700000000.00010${slackPosts.length}`,
        });
      });
    }),
  );
});
afterAll(async () => {
  await telegram.close();
  await discord.close();
  await googleChat.close();
  await feishu.close();
  await slack.close();
});
afterEach(() => {
  telegramPosts.length = 0;
  googleChatPosts.length = 0;
  feishuPosts.length = 0;
  slackPosts.length = 0;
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
  vi.stubEnv("SLACK_API_URL", `${slack.url}/api/`);
  stubMessageSecrets();
  setActivePluginRegistry(
    createTestRegistry([
      { pluginId: "telegram", plugin: telegramPlugin, source: "test" },
      { pluginId: "discord", plugin: discordPlugin, source: "test" },
      { pluginId: "googlechat", plugin: googlechatPlugin, source: "test" },
      { pluginId: "feishu", plugin: feishuPlugin, source: "test" },
      { pluginId: "slack", plugin: slackPlugin, source: "test" },
    ]),
  );
  const config = {
    channels: {
      telegram: { botToken: "123456:no-reply-proof", apiRoot: telegram.url },
      discord: { token: "test-token" },
      googlechat: {
        accounts: {
          default: {
            serviceAccount:
              '{"client_email":"proof@example.iam.gserviceaccount.com","private_key":"proof-key"}',
          },
        },
      },
      feishu: {
        enabled: true,
        appId: "cli_no_reply_proof",
        appSecret: "loopback-placeholder", // pragma: allowlist secret
        domain: feishu.url,
      },
      slack: { botToken: "xoxb-no-reply-proof", appToken: "xapp-no-reply-proof" },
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
    // A message effect is delivery metadata: Telegram's own normalizer drops a payload that has
    // nothing else, so it is not content beside the token.
    ["the token with a message effect", { message: "NO_REPLY", effectId: "5104841245755180586" }],
    [
      "the token with a message effect beside a caption Telegram ignores",
      { message: "NO_REPLY", caption: "Below.", effectId: "5104841245755180586" },
    ],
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

describe("message tool NO_REPLY sends through Google Chat's own action handler", () => {
  const googleChatSend = (args: Record<string, unknown>) =>
    send({ channel: "googlechat", target: GOOGLE_CHAT_SPACE, ...args });

  it.each([
    ["the bare token", { message: "NO_REPLY" }],
    ["the token through the text alias", { text: " no_reply " }],
  ])("refuses %s before the handler posts", async (_name, args) => {
    const result = await googleChatSend(args);

    expect(result.details).toEqual({ ...REFUSAL, message: expect.any(String) });
    expect(googleChatPosts).toEqual([]);
  });

  it("posts ordinary text", async () => {
    const result = await googleChatSend({ message: "Deploy done." });

    expect(result.details).toMatchObject({ ok: true, to: GOOGLE_CHAT_SPACE });
    expect(googleChatPosts).toEqual([{ text: "Deploy done." }]);
  });
});

describe("message tool NO_REPLY sends through Feishu's own action handler", () => {
  it("posts the text Feishu reads before the token", async () => {
    const result = await send({
      channel: "feishu",
      target: "chat:oc_no_reply_proof",
      message: "NO_REPLY",
      text: "Deploy finished.",
    });

    expect(result.details).not.toMatchObject({ status: "suppressed" });
    expect(feishuPosts).toEqual([expect.stringContaining("Deploy finished.")]);
  });
});

describe("message tool NO_REPLY sends that Slack's preparation hands back to its handler", () => {
  const slackBroadcast = (message: string) =>
    send({
      channel: "slack",
      target: `channel:${SLACK_CHANNEL}`,
      message,
      threadId: SLACK_THREAD,
      replyBroadcast: true,
    });

  it("refuses the bare token as a thread broadcast before the handler posts", async () => {
    const result = await slackBroadcast("NO_REPLY");

    expect(result.details).toEqual({ ...REFUSAL, message: expect.any(String) });
    expect(slackPosts).toEqual([]);
  });

  it("posts ordinary text as a thread broadcast", async () => {
    const result = await slackBroadcast("Deploy done.");

    expect(result.details).not.toMatchObject({ status: "suppressed" });
    expect(slackPosts).toEqual([
      expect.objectContaining({ text: "Deploy done.", thread_ts: SLACK_THREAD }),
    ]);
  });
});
