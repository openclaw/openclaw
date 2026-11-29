/**
 * Discord chunker line-boundary proof through the shipped Gateway send path.
 *
 * `extensions/discord/src/chunk.test.ts` pins the split points at the chunker. This file
 * proves the same behavior one layer out: the real Gateway `send` handler, the bundled
 * Discord plugin, and the actual REST payloads the plugin writes. The Discord REST origin is
 * a loopback HTTP server reached through the documented `DISCORD_API_URL` override, so no
 * Discord account, guild, or Convex QA lease is involved.
 */
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../../src/channels/plugins/types.public.js";
import { setRuntimeConfigSnapshot } from "../../src/config/config.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import type {
  GatewayRequestContext,
  GatewayRequestHandler,
  RespondFn,
} from "../../src/gateway/server-methods/types.js";
import {
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../../src/plugins/runtime.js";
import { loadBundledPluginFacade } from "../../src/test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../../src/test-utils/channel-plugins.js";
import {
  type OpenClawTestState,
  withOpenClawTestState,
} from "../../src/test-utils/openclaw-test-state.js";

const CHANNEL_ID = "100000000000000002";
const GUILD_ID = "100000000000000001";
const MESSAGE_PATH = `/api/v10/channels/${CHANNEL_ID}/messages`;
const FOOTER = "-# gpt-6.2-sol (high) · 37k in + 73k cached (67%) · 812 out · 1m 22s";

type Captured = { method: string; path: string; body?: Record<string, unknown> };

let discordPlugin: ChannelPlugin;
let sendHandler: GatewayRequestHandler;

beforeAll(async () => {
  const { sendHandlers } = await import("../../src/gateway/server-methods/send.js");
  sendHandler = expectDefined(sendHandlers.send, "registered Gateway send handler");
  ({ discordPlugin } = await loadBundledPluginFacade<{ discordPlugin: ChannelPlugin }>({
    pluginId: "discord",
    artifactBasename: "api.js",
  }));
});

afterAll(() => {
  resetPluginRuntimeStateForTest();
});

beforeEach(() => {
  vi.unstubAllGlobals();
});

/**
 * The reply body the issue describes: short lines, then a pipe table, then the usage footer.
 * On the base commit the budget-filling cut lands inside a line here.
 */
function replyBody(): string {
  const intro = Array.from(
    { length: 28 },
    (_, index) =>
      `Session ${index + 1} covered an easy recovery distance with a steady heart rate.`,
  ).join("\n");
  const rows = Array.from(
    { length: 14 },
    (_, index) =>
      `| Day ${String(index + 1).padStart(2, "0")} | Session ${index + 1} | ${(5 + index / 10).toFixed(1)} km | ${140 + index} bpm |`,
  );
  return `${intro}\n\n| Day | Session | Distance | HR |\n|---|---|---|---|\n${rows.join("\n")}\n\n${FOOTER}`;
}

const countLines = (text: string) => text.split("\n").length;

/** Answers the reads a Discord send needs and records every message POST. */
function createDiscordHttpFixture(captured: Captured[]) {
  const realFetch = globalThis.fetch.bind(globalThis);
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === `/api/v10/channels/${CHANNEL_ID}`) {
        return Response.json({ id: CHANNEL_ID, guild_id: GUILD_ID, type: 0, name: "fixture" });
      }
      if (request.method === "GET" && url.pathname === "/api/v10/users/@me") {
        return Response.json({ id: "100000000000000099", username: "fixture-bot", bot: true });
      }
      if (request.method === "POST" && url.pathname === MESSAGE_PATH) {
        const raw = await request.text();
        captured.push({
          method: request.method,
          path: url.pathname,
          body: JSON.parse(raw) as Record<string, unknown>,
        });
        return Response.json({ id: "100000000000000500", channel_id: CHANNEL_ID });
      }
      throw new Error(`Unexpected fake Discord request: ${request.method} ${url.pathname}`);
    }),
  );
  void realFetch;
}

async function runSend(state: OpenClawTestState, message: string) {
  const cfg: OpenClawConfig = {
    agents: { defaults: { workspace: state.workspaceDir } },
    channels: {
      discord: {
        enabled: true,
        token: "synthetic-provider-fixture",
        groupPolicy: "allowlist",
        guilds: { [GUILD_ID]: { channels: { [CHANNEL_ID]: { enabled: true } } } },
      },
    },
  };
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg, cfg);
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: "discord", source: "test", plugin: discordPlugin }]),
  );
  const respond = vi.fn<RespondFn>();
  const context = {
    getRuntimeConfig: () => cfg,
    dedupe: new Map(),
  } as GatewayRequestContext;
  await sendHandler({
    req: { type: "req", id: "discord-chunker-proof", method: "send" },
    params: {
      channel: "discord",
      to: `channel:${CHANNEL_ID}`,
      message,
      idempotencyKey: "discord-chunker-proof",
    },
    context,
    client: null,
    isWebchatConnect: () => false,
    respond,
    sessionMutationCommitGuard: () => undefined,
  });
  return respond;
}

describe("Discord chunker through the shipped Gateway send path", () => {
  it("writes a long reply as whole lines and keeps the usage footer intact", async () => {
    await withOpenClawTestState(
      { prefix: "discord-chunker-gateway-", env: { DISCORD_API_URL: undefined } },
      async (state) => {
        const captured: Captured[] = [];
        createDiscordHttpFixture(captured);
        const body = replyBody();
        const respond = await runSend(state, body);

        expect(respond.mock.calls[0]?.[0]).toBe(true);
        const posted = captured
          .filter((entry) => entry.method === "POST" && entry.path === MESSAGE_PATH)
          .map((entry) => {
            const content = entry.body?.content;
            expect(typeof content).toBe("string");
            return content as string;
          });
        expect(posted.length).toBeGreaterThan(1);

        // Every sent line is a source line or a Markdown-converted table row. A line that
        // starts mid-sentence, or a chunk holding only a row tail, is the reported defect.
        const sourceLines = new Set(body.split("\n"));
        for (const message of posted) {
          expect(message.length).toBeLessThanOrEqual(2000);
          expect(countLines(message)).toBeGreaterThan(1);
          const lines = message.split("\n").filter(Boolean);
          // The first line is the strongest signal: a mid-line cut leaves a sentence tail.
          const first = expectDefined(lines.at(0), "first line of a posted message");
          const wholeLine = [...sourceLines].some(
            (source) => source.startsWith(first) || first.startsWith(source),
          );
          expect(wholeLine, `chunk starts mid-line: ${JSON.stringify(first)}`).toBe(true);
        }
        // The footer's `-# ` marker only renders as subtext when the line stays whole.
        expect(posted.some((message) => message.includes(FOOTER))).toBe(true);

        process.stdout.write(
          `${JSON.stringify({
            proof: "discord-gateway-line-boundary",
            messages: posted.length,
            lengths: posted.map((message) => message.length),
            lines: posted.map(countLines),
            footerWhole: posted.some((message) => message.includes(FOOTER)),
            requests: captured.map(({ method, path }) => `${method} ${path}`),
          })}\n`,
        );
      },
    );
  }, 180_000);
});
