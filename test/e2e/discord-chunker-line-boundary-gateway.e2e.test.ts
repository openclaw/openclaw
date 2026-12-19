import { createServer, type ServerResponse } from "node:http";
/**
 * Discord chunker line-boundary proof through the shipped Gateway send path.
 *
 * `extensions/discord/src/chunk.test.ts` pins the split points at the chunker. This file
 * proves the same behavior one layer out: the real Gateway `send` handler, the bundled
 * Discord plugin, and the actual REST payloads the plugin writes over HTTP.
 *
 * The Discord REST origin is a real loopback HTTP server reached through the documented
 * `DISCORD_API_URL` override, so the request the plugin makes is a genuine socket write that
 * this server parses off the wire. No Discord account, guild, or Convex QA lease is involved.
 */
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
import { closeHttpServer, readRequestText } from "../helpers/gateway-integration-fixtures.js";

const CHANNEL_ID = "100000000000000002";
const GUILD_ID = "100000000000000001";
const MESSAGE_PATH = `/api/v10/channels/${CHANNEL_ID}/messages`;
const FOOTER = "-# gpt-6.2-sol (high) · 37k in + 73k cached (67%) · 812 out · 1m 22s";

type Captured = { method: string; path: string; content?: string };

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

/**
 * A real loopback Discord REST origin. Only the reads a send performs are answered; any other
 * path fails the request so an unexpected call cannot pass silently.
 */
async function startDiscordRestServer(captured: Captured[]) {
  const write = (res: ServerResponse, status: number, value: unknown) => {
    const text = JSON.stringify(value);
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(text),
    });
    res.end(text);
  };
  const server = createServer((req, res) => {
    void (async () => {
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      const method = req.method ?? "GET";
      if (method === "GET" && pathname === `/api/v10/channels/${CHANNEL_ID}`) {
        write(res, 200, { id: CHANNEL_ID, guild_id: GUILD_ID, type: 0, name: "fixture" });
        return;
      }
      if (method === "GET" && pathname === "/api/v10/users/@me") {
        write(res, 200, { id: "100000000000000099", username: "fixture-bot", bot: true });
        return;
      }
      if (method === "POST" && pathname === MESSAGE_PATH) {
        const raw = await readRequestText(req);
        const body = JSON.parse(raw) as { content?: unknown };
        expect(typeof body.content).toBe("string");
        captured.push({ method, path: pathname, content: body.content as string });
        write(res, 200, {
          id: String(100000000000000500 + captured.length),
          channel_id: CHANNEL_ID,
        });
        return;
      }
      write(res, 404, { message: `unexpected Discord REST request: ${method} ${pathname}` });
    })().catch((error: unknown) => {
      write(res, 500, { message: error instanceof Error ? error.message : String(error) });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Discord REST loopback did not bind a TCP port");
  }
  return {
    apiBaseUrl: `http://127.0.0.1:${address.port}/api/v10`,
    stop: () => closeHttpServer(server),
  };
}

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

/**
 * The shipped defect is a sentence cut mid-way: a chunk opens with the tail of a source line,
 * such as ` a steady heart rate.` after the previous message ended inside the same sentence.
 * Markdown-converted table rows and fences are owned by the renderer and are not checked here.
 */
function assertNoSentenceTail(source: string, message: string) {
  const sourceLines = new Set(source.split("\n"));
  const first = message
    .split("\n")
    .find(
      (line) =>
        line.trim().length > 0 &&
        !line.trim().startsWith("```") &&
        !line.trimStart().startsWith("|"),
    );
  // A chunk made only of a fenced table has no prose line to cut; the renderer owns it.
  if (!first || sourceLines.has(first)) {
    return;
  }
  // Every source line that mentions this prefix must have been split inside the sentence,
  // which means the chunk starts where no source line starts.
  const startsSourceLine = [...sourceLines].some((line) => line.startsWith(first));
  expect(startsSourceLine, `message starts mid-line: ${JSON.stringify(first)}`).toBe(true);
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
        const discord = await startDiscordRestServer(captured);
        try {
          process.env.DISCORD_API_URL = discord.apiBaseUrl;
          const body = replyBody();
          const respond = await runSend(state, body);

          expect(respond.mock.calls[0]?.[0]).toBe(true);
          const posted = captured
            .filter((entry) => entry.method === "POST" && entry.path === MESSAGE_PATH)
            .map((entry) => expectDefined(entry.content, "posted Discord message content"));
          expect(posted.length).toBeGreaterThan(1);

          for (const message of posted) {
            expect(message.length).toBeLessThanOrEqual(2000);
            // A one-line fragment is the reported defect: the base chunker emits one.
            expect(countLines(message)).toBeGreaterThan(1);
            assertNoSentenceTail(body, message);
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
              apiBaseUrl: discord.apiBaseUrl,
            })}\n`,
          );
        } finally {
          delete process.env.DISCORD_API_URL;
          await discord.stop();
        }
      },
    );
  }, 180_000);
});
