import { ChannelType } from "discord-api-types/v10";
import { sendDurableMessageBatch } from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import {
  createEmptyPluginRegistry,
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { beforeAll, describe, expect, it, vi } from "vitest";
import * as threadBindings from "./monitor/thread-bindings.js";
import { createDiscordLoopbackRest } from "./send.test-harness.js";

let discordPlugin: typeof import("./channel.js").discordPlugin;
let sendMessageDiscord: typeof import("./send.js").sendMessageDiscord;

const twentyLineText = Array.from({ length: 20 }, (_, index) => `line-${index + 1}`).join("\n");
const persona = { name: "Fixture persona", avatarUrl: "https://example.invalid/avatar.png" };

beforeAll(async () => {
  ({ discordPlugin } = await import("./channel.js"));
  ({ sendMessageDiscord } = await import("./send.js"));
});

function lineLimitConfig(root: number, account?: number): OpenClawConfig {
  const work = {
    token: "fixture-token",
    ...(account === undefined ? {} : { maxLinesPerMessage: account }),
  };
  return { channels: { discord: { maxLinesPerMessage: root, accounts: { work } } } };
}

type PostedMessage = { content?: string; message_reference?: { message_id?: string } };

async function runDurableLineLimitScenario(params: {
  cfg: OpenClawConfig;
  accountId?: string;
  structured?: boolean;
  webhook?: boolean;
  text?: string;
  replyToIdSource?: "implicit" | "explicit";
  replyToMode?: "first" | "all";
  formatting?: Parameters<typeof sendDurableMessageBatch>[0]["formatting"];
}) {
  const apiUrlBefore = process.env.DISCORD_API_URL;
  vi.stubEnv("DISCORD_API_URL", undefined);
  let messageCount = 0;
  const replyToId = params.webhook && !params.replyToIdSource ? undefined : "fixture-reply";
  const loopback = await createDiscordLoopbackRest({
    respond: ({ method }) =>
      method === "GET"
        ? { id: "789", type: ChannelType.GuildText }
        : { id: `message-${++messageCount}`, channel_id: "789" },
  });
  const manager = threadBindings.createNoopThreadBindingManager(params.accountId);
  const binding = {
    accountId: params.accountId ?? "default",
    channelId: "789",
    threadId: "789",
    targetKind: "subagent" as const,
    targetSessionKey: "agent:main:subagent:fixture",
    agentId: "main",
    webhookId: "fixture-webhook",
    webhookToken: "fixture-webhook-token",
    boundBy: "fixture",
    boundAt: 1,
    lastActivityAt: 1,
  };
  const bindingSpy = vi
    .spyOn(threadBindings, "getThreadBindingManager")
    .mockReturnValue(params.webhook ? { ...manager, getByThreadId: () => binding } : null);
  const baseUrl = expectDefined(loopback.rest.options.baseUrl, "loopback base URL");
  vi.stubEnv("DISCORD_API_URL", `${baseUrl}/api/v10`);
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: "discord", source: "test", plugin: discordPlugin }]),
  );
  try {
    const result = await sendDurableMessageBatch({
      cfg: params.cfg,
      channel: "discord",
      to: "channel:789",
      accountId: params.accountId,
      threadId: params.webhook ? "789" : undefined,
      identity: params.webhook ? { ...persona } : undefined,
      replyToId,
      replyToMode: params.replyToMode,
      payloads: [
        {
          text: params.text ?? twentyLineText,
          ...(params.replyToIdSource === "explicit" ? { replyToId: "fixture-reply" } : {}),
          ...(params.structured
            ? {
                channelData: {
                  execApproval: { approvalId: "proof-approval", approvalSlug: "proof-approval" },
                },
              }
            : {}),
        },
      ],
      formatting: params.formatting,
      deps: {
        discord: async (...[target, text, options]: Parameters<typeof sendMessageDiscord>) =>
          await sendMessageDiscord(target, text, {
            ...options,
            rest: loopback.rest,
            token: "fixture-token",
          }),
      },
      skipQueue: true,
    });
    expect(result.status).toBe("sent");
    const posts = loopback.requests.filter((request) => request.method === "POST");
    const posted = posts.map((request) => JSON.parse(request.body) as PostedMessage);
    const chunks = posted.map((body) => body.content ?? "");
    const replies = posted.map((body) => body.message_reference?.message_id);
    if (params.webhook && params.replyToIdSource === "implicit" && params.replyToMode === "first") {
      expect(posts[0]?.path).toContain("/channels/789/messages");
      expect(posts.length).toBeGreaterThan(1);
      expect(result).toMatchObject({
        receipt: { platformMessageIds: posts.map((_, index) => `message-${index + 1}`) },
      });
      for (const [index, post] of posts.slice(1).entries()) {
        expect(post.path).toContain("/webhooks/fixture-webhook/");
        expect(posted[index + 1]).toMatchObject({
          username: persona.name,
          avatar_url: persona.avatarUrl,
        });
      }
    } else if (params.webhook && !replyToId) {
      expect(posts.every((request) => request.path?.includes("/webhooks/fixture-webhook/"))).toBe(
        true,
      );
      expect(posts.every((request) => request.path?.includes("thread_id=789"))).toBe(true);
      for (const body of posted) {
        expect(body).toMatchObject({ username: persona.name, avatar_url: persona.avatarUrl });
      }
    } else {
      expect(posts.every((request) => request.path?.includes("/channels/789/messages"))).toBe(true);
    }
    return { chunks, replies };
  } finally {
    vi.stubEnv("DISCORD_API_URL", apiUrlBefore);
    bindingSpy.mockRestore();
    await loopback.close();
    resetPluginRuntimeStateForTest();
    setActivePluginRegistry(createEmptyPluginRegistry());
  }
}

it.each([
  { tables: "code", chunkMode: "length" },
  { tables: "bullets", chunkMode: "newline" },
] as const)("keeps $tables rows across $chunkMode splits", async ({ tables, chunkMode }) => {
  const days = Array.from({ length: 12 }, (_, i) => `Day${i + 1}`);
  const text = ["| Day | Plan |", "| --- | --- |", ...days.map((day) => `| ${day} | Walk |`)].join(
    "\n",
  );
  const work = { token: "fixture-token", textChunkLimit: 120, markdown: { tables } };
  const { chunks, replies } = await runDurableLineLimitScenario({
    cfg: { channels: { discord: { markdown: { tables: "off" }, accounts: { work } } } },
    accountId: "work",
    text,
    formatting: { chunkMode },
    replyToMode: "first",
  });

  expect(chunks.length).toBeGreaterThan(1);
  if (tables === "code") {
    for (const chunk of chunks) {
      expect(chunk).toMatch(/^```\n[\s\S]*\n```$/u);
    }
  } else {
    expect(chunks.join("")).not.toContain("|");
    expect(chunks.join("").match(/• Plan: Walk/gu)).toHaveLength(days.length);
  }
  const content = chunks.map((chunk) => chunk.replace(/^```\n|\n```$/gu, "")).join("");
  expect(content.match(/Day\d+/gu)).toEqual(days);
  expect(chunks.every((chunk) => chunk.length <= work.textChunkLimit)).toBe(true);
  expect(replies).toEqual(chunks.map((_, i) => (i === 0 ? "fixture-reply" : undefined)));
});

it.each([
  ["> ", 200],
  ["> > ", 200],
  ["> ", 45],
] as const)(
  "balances a padded table inside %j under %i characters",
  async (prefix, textChunkLimit) => {
    const rows = Array.from({ length: 8 }, (_, i) => `| ${i + 1} | a |`);
    const text = ["| K | V |", "| - | - |", `| A | ${"X".repeat(50)} |`, ...rows]
      .map((line) => prefix + line)
      .join("\n");
    const { chunks } = await runDurableLineLimitScenario({
      cfg: { channels: { discord: { token: "fixture-token", textChunkLimit } } },
      text,
    });

    expect(chunks.length).toBeGreaterThan(1);
    const body = chunks.flatMap((chunk) => {
      expect(chunk.length).toBeLessThanOrEqual(textChunkLimit);
      const lines = chunk.split("\n");
      expect(lines[0]).toBe(prefix + "```");
      expect(lines.at(-1)).toBe(prefix + "```");
      expect(lines.every((line) => line.startsWith(prefix))).toBe(true);
      return lines.slice(1, -1).map((line) => line.slice(prefix.length));
    });
    expect(body.join("").replaceAll(" ", "")).toContain(rows.join("").replaceAll(" ", ""));
  },
);

it("keeps tables raw when the named default account disables conversion", async () => {
  const text = "| Day | Plan |\n| --- | --- |\n| Mon | Walk |";
  const { chunks } = await runDurableLineLimitScenario({
    cfg: {
      channels: {
        discord: {
          defaultAccount: "work",
          markdown: { tables: "code" },
          accounts: { work: { token: "fixture-token", markdown: { tables: "off" } } },
        },
      },
    },
    text,
  });
  expect(chunks).toEqual([text]);
});

const planTable = "| Day | Plan |\n| --- | --- |\n| Mon | Walk |\n| Tue | Rest |";

it("honors newline grouping for a converted bullet table in a bound thread", async () => {
  const { chunks } = await runDurableLineLimitScenario({
    cfg: {
      channels: {
        discord: {
          token: "fixture-token",
          markdown: { tables: "bullets" },
          streaming: { chunkMode: "newline" },
        },
      },
    },
    webhook: true,
    text: planTable,
    formatting: { textLimit: 30 },
  });
  expect(chunks).toEqual(["**Mon**\n• Plan: Walk", "**Tue**\n• Plan: Rest"]);
});

it("resumes the bound persona after the first native reply in a rendered table", async () => {
  const { chunks, replies } = await runDurableLineLimitScenario({
    cfg: { channels: { discord: { token: "fixture-token" } } },
    webhook: true,
    replyToIdSource: "implicit",
    replyToMode: "first",
    text: planTable,
    formatting: { tableMode: "bullets", textLimit: 30, chunkMode: "newline" },
  });
  expect(chunks).toEqual(["**Mon**\n• Plan: Walk", "**Tue**\n• Plan: Rest"]);
  expect(replies).toEqual(["fixture-reply", undefined]);
});

it("selects the bound persona after table mentions expand past the limit", async () => {
  const ops = "123456789012345678";
  const { chunks, replies } = await runDurableLineLimitScenario({
    cfg: { channels: { discord: { token: "fixture-token", mentionAliases: { ops } } } },
    webhook: true,
    replyToIdSource: "implicit",
    replyToMode: "first",
    text: "| Day | Plan |\n| --- | --- |\n| Mon | @ops @ops @ops @ops @ops @ops |",
    formatting: { tableMode: "bullets", textLimit: 100 },
  });
  expect(chunks.every((chunk) => chunk.length <= 100)).toBe(true);
  expect(chunks.join("")).toBe(`**Mon**\n• Plan: ${Array(6).fill(`<@${ops}>`).join(" ")}`);
  expect(replies).toEqual(["fixture-reply", undefined]);
});

it("renders structured fallback text in the requested mode before line splits", async () => {
  const { chunks } = await runDurableLineLimitScenario({
    cfg: { channels: { discord: { token: "fixture-token", markdown: { tables: "off" } } } },
    structured: true,
    text: planTable,
    formatting: { tableMode: "bullets", maxLinesPerMessage: 2 },
  });
  expect(chunks.every((chunk) => chunk.split("\n").length <= 2)).toBe(true);
  expect(chunks.join("\n").split("\n").filter(Boolean)).toEqual([
    "**Mon**",
    "• Plan: Walk",
    "**Tue**",
    "• Plan: Rest",
  ]);
});

it("preserves the caller's mention restrictions on bot and persona posts", async () => {
  const { deliverDiscordReply } = await import("./monitor/reply-delivery.js");
  const outbound = await import("openclaw/plugin-sdk/channel-outbound");
  const send = outbound.sendDurableMessageBatch;
  const queue = vi
    .spyOn(outbound, "sendDurableMessageBatch")
    .mockImplementationOnce((params) => send({ ...params, skipQueue: true }));
  const cfg = { channels: { discord: { token: "fixture-token" } } };
  let count = 0;
  const loopback = await createDiscordLoopbackRest({
    respond: ({ method }) =>
      method === "GET"
        ? { id: "789", type: ChannelType.PublicThread }
        : { id: String(++count), channel_id: "789" },
  });
  const manager = await threadBindings.createThreadBindingManager({
    cfg,
    accountId: "default",
    persist: false,
    enableSweeper: false,
  });
  const sessionKey = "agent:main:subagent:fixture";
  const allowedMentions = { parse: [], users: ["111111111111111111"], replied_user: false };
  try {
    vi.stubEnv("DISCORD_API_URL", `${loopback.rest.options.baseUrl}/api/v10`);
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "discord", source: "test", plugin: discordPlugin }]),
    );
    await manager.bindTarget({
      threadId: "789",
      channelId: "123",
      targetKind: "subagent",
      targetSessionKey: sessionKey,
      agentId: "main",
      webhookId: "fixture-webhook",
      webhookToken: "fixture-webhook-token",
    });
    const result = await deliverDiscordReply({
      cfg,
      token: "fixture-token",
      sessionKey,
      threadBindings: manager,
      target: "channel:789",
      kind: "final",
      replies: [
        { text: "|N|Notification label|\n|-|-|\n|A|start|\n|B|next|\n|C|<@123456789012345678>|" },
      ],
      replyToId: "456",
      replyToMode: "first",
      tableMode: "bullets",
      textLimit: 90,
      chunkMode: "newline",
      allowedMentions,
    });
    const posts = loopback.requests.filter((r) => r.method === "POST");
    expect(posts.map((r) => r.path)).toEqual([
      expect.stringContaining("/channels/789/messages"),
      expect.stringContaining("/webhooks/"),
    ]);
    expect(result).toMatchObject({ messageIds: ["1", "2"] });
    for (const post of posts) {
      expect(JSON.parse(post.body).allowed_mentions).toEqual(allowedMentions);
    }
  } finally {
    queue.mockRestore();
    await manager.stop();
    await loopback.close();
    vi.unstubAllEnvs();
    resetPluginRuntimeStateForTest();
    setActivePluginRegistry(createEmptyPluginRegistry());
  }
});

it("aligns only each post's rows when a late table cell is wide", async () => {
  const rows = Array.from(
    { length: 100 },
    (_, i) => `| Item ${String(i + 1).padStart(3, "0")} | ready |`,
  );
  const log = "X".repeat(1500);
  const { chunks } = await runDurableLineLimitScenario({
    cfg: { channels: { discord: { token: "fixture-token" } } },
    text: ["| Item | Status |", "| --- | --- |", ...rows, `| Log | ${log} |`].join("\n"),
    replyToMode: "first",
  });
  expect(chunks).toHaveLength(8);
  expect(chunks[0]).toContain("| Item     | Status |");
  expect(chunks.at(-1)).toBe(`\`\`\`\n| Log | ${log} |\n\`\`\``);
  expect(
    chunks.flatMap((chunk) => chunk.split("\n").filter((row) => row.includes("ready"))),
  ).toEqual(rows.map((row, i) => (i < 13 ? row.replace("ready |", "ready  |") : row)));
});

it("retains inline code spacing when quoted table pages have different widths", async () => {
  const { chunks } = await runDurableLineLimitScenario({
    cfg: { channels: { discord: { token: "fixture-token", maxLinesPerMessage: 5 } } },
    text: "> | Name | Info |\n> | --- | --- |\n> | A | `  x  ` |\n> | B | `  y  ` |",
  });
  expect(chunks).toEqual([
    "> ```\n> | Name | Info |\n> | ---- | ---- |\n> | A    |  x   |\n> ```",
    "> ```\n> | B   |  y  |\n> ```",
  ]);
});

it("uses the selected account limit for structured payload fallback text", async () => {
  const { chunks } = await runDurableLineLimitScenario({
    cfg: lineLimitConfig(10, 50),
    accountId: "work",
    structured: true,
  });

  expect(chunks).toEqual([twentyLineText]);
});

describe.each([false, true])("durable Discord transport webhook=%s", (webhook) => {
  it("reapplies the explicit character limit after expanding mentions", async () => {
    const userId = "123456789012345678";
    const { chunks, replies } = await runDurableLineLimitScenario({
      cfg: { channels: { discord: { token: "fixture-token", mentionAliases: { op: userId } } } },
      webhook,
      text: Array.from({ length: 30 }, () => "@op").join(" "),
      replyToMode: "first",
      formatting: { textLimit: 500 },
    });

    expect(chunks.every((chunk) => chunk.length <= 500)).toBe(true);
    expect(chunks.join(""), JSON.stringify(chunks)).toBe(
      Array.from({ length: 30 }, () => `<@${userId}>`).join(" "),
    );
    expect(replies).toEqual(
      chunks.map((_, index) => (!webhook && index === 0 ? "fixture-reply" : undefined)),
    );
  });

  it("preserves fenced code and character limits through durable delivery", async () => {
    const body = Array.from({ length: 20 }, (_, index) => `row-${index}: ${"x".repeat(130)}`).join(
      "\n",
    );
    const { chunks } = await runDurableLineLimitScenario({
      cfg: { channels: { discord: { token: "fixture-token", maxLinesPerMessage: 8 } } },
      webhook,
      text: `\`\`\`text\n${body}\n\`\`\``,
    });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 2000)).toBe(true);
    expect(chunks.every((chunk) => chunk.startsWith("```text\n") && chunk.endsWith("\n```"))).toBe(
      true,
    );
    let offset = 0;
    for (const chunk of chunks) {
      const content = chunk.split("\n").slice(1, -1).join("\n");
      expect(body.slice(offset, offset + content.length)).toBe(content);
      offset += content.length;
      if (body[offset] === "\n") {
        offset += 1;
      }
    }
    expect(offset).toBe(body.length);
  });
});

it.each([
  ["root limit", false, 10, undefined, undefined, [10, 10]],
  ["account wins", true, 5, 50, undefined, [20]],
  ["explicit smaller", false, 10, 50, 5, [5, 5, 5, 5]],
  ["explicit smaller", true, 10, 50, 5, [5, 5, 5, 5]],
  ["explicit larger", false, 5, 10, 50, [20]],
  ["explicit larger", true, 5, 10, 50, [20]],
] as const)(
  "preserves %s at the HTTP boundary (webhook=%s)",
  async (_name, webhook, root, account, explicit, counts) => {
    const { chunks } = await runDurableLineLimitScenario({
      cfg: lineLimitConfig(root, account),
      accountId: "work",
      webhook,
      formatting: explicit === undefined ? undefined : { maxLinesPerMessage: explicit },
    });
    expect(chunks.map((chunk) => chunk.split("\n").length)).toEqual(counts);
    expect(chunks.join("\n")).toBe(twentyLineText);
  },
);

it.each([
  { replyToIdSource: "explicit", replyToMode: "first", webhook: true },
  { replyToIdSource: "implicit", replyToMode: "all", webhook: false },
] as const)(
  "preserves $replyToIdSource $replyToMode-mode replies across physical chunks",
  async ({ replyToIdSource, replyToMode, webhook }) => {
    const { chunks, replies } = await runDurableLineLimitScenario({
      cfg: { channels: { discord: { token: "fixture-token" } } },
      webhook,
      replyToIdSource,
      replyToMode,
    });
    expect(chunks.map((chunk) => chunk.split("\n").length)).toEqual([17, 3]);
    expect(replies).toEqual(["fixture-reply", "fixture-reply"]);
  },
);
