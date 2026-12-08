// Real message action, receipt capture, queued dedupe, and Discord transport; loopback HTTP only.
import { createServer } from "node:http";
import path from "node:path";
import { text as readText } from "node:stream/consumers";
import { afterEach, expect, it, vi } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../../test/helpers/gateway-integration-fixtures.js";
import { createFollowupPayloadPreparer } from "../../auto-reply/reply/followup-delivery-payloads.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  mintMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "../../gateway/message-action-turn-capability.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  consumeEmbeddedToolReceipt,
  recordEmbeddedToolReceipt,
} from "../embedded-agent-runner/tool-send-receipts.js";
import { handleToolExecutionStart } from "../embedded-agent-subscribe.handlers.tools.start.js";
import {
  createTestContext,
  endTool,
} from "../embedded-agent-subscribe.handlers.tools.test-support.js";
import { createMessageTool } from "./message-tool-execution.js";
import { stubMessageSecrets } from "./message-tool-execution.test-support.js";

const { discordPlugin } = await loadBundledPluginFacade<{ discordPlugin: ChannelPlugin }>({
  pluginId: "discord",
  artifactBasename: "api.ts",
});
const { beginDiscordActiveTurnThreadRoute } = await loadBundledPluginFacade<{
  beginDiscordActiveTurnThreadRoute: (
    sessionKey: string,
    route: {
      accountId: string;
      sourceChannelId: string;
      sourceMessageId: string;
      onThreadAdopted: (threadId: string) => void;
    },
  ) => () => void;
}>({ pluginId: "discord", artifactBasename: "test-api.ts" });

const parentId = "123456789012345678";
const sourceMessageId = "223456789012345678";
const guildId = "323456789012345678";
const threadId = "623456789012345678";
const answer = "Results are ready";
const sessionKey = "agent:main:discord:channel:" + parentId;
const sessionId = "queued-thread-delivery";
const runId = "queued-thread-run";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  clearRuntimeConfigSnapshot();
  resetPluginRuntimeStateForTest();
});

it.each(["unchanged", "deleted", "edited", "unadopted"] as const)(
  "keeps one visible source answer after thread-create (%s)",
  async (scenario) => {
    const posts: Array<{ id: string; channelId: string; text: unknown; deleted?: boolean }> = [];
    const server = createServer((request, response) => {
      void (async () => {
        const body = JSON.parse((await readText(request)) || "{}") as Record<string, unknown>;
        const url = request.url ?? "";
        let result: Record<string, unknown>;
        if (request.method === "GET") {
          const id = url.includes(threadId) ? threadId : parentId;
          result = { id, type: id === threadId ? 11 : 0, guild_id: guildId, parent_id: parentId };
        } else if (request.method === "POST" && url.endsWith("/threads")) {
          result = { id: threadId, type: 11, parent_id: parentId, message_count: 0 };
        } else if (request.method === "POST" && url.endsWith("/messages")) {
          const channelId = url.split("/").at(-2)!;
          const id = String(723456789012345678n + BigInt(posts.length));
          posts.push({ id, channelId, text: body.content });
          result = { id, channel_id: channelId, content: body.content };
        } else if (request.method === "PATCH" || request.method === "DELETE") {
          const post = posts.find((entry) => entry.id === url.split("/").at(-1));
          if (!post) {
            response.writeHead(404).end();
            return;
          }
          if (request.method === "DELETE") {
            post.deleted = true;
            response.writeHead(204).end();
            return;
          }
          post.text = body.content;
          result = { id: post.id, channel_id: post.channelId, content: post.text };
        } else {
          response.writeHead(404).end();
          return;
        }
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
      })().catch((error: unknown) => {
        response
          .writeHead(500, { "content-type": "application/json" })
          .end(JSON.stringify({ error: String(error) }));
      });
    });
    const origin = await listenLoopback(server);
    const originalFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin !== origin) {
        throw new Error("Fixture refused external HTTP: " + url.origin);
      }
      return originalFetch(input, init);
    });
    vi.stubEnv("DISCORD_API_URL", origin + "/v10");
    try {
      await withOpenClawTestState(
        { layout: "state-only", prefix: "thread-create-queued-" },
        async (state) => {
          const storePath = path.join(state.sessionsDir(), "sessions.json");
          const cfg: OpenClawConfig = {
            agents: { entries: { main: {} }, defaults: { workspace: state.workspaceDir } },
            session: { store: storePath },
            channels: {
              discord: {
                enabled: true,
                token: "synthetic-thread-test-token",
                groupPolicy: "open",
                actions: { threads: true },
              },
            },
          };
          setRuntimeConfigSnapshot(cfg);
          stubMessageSecrets();
          // Keep the shipped action adapter; only the Gateway RPC hop is in-process for this test.
          setActivePluginRegistry(
            createTestRegistry([
              {
                pluginId: "discord",
                source: "test",
                origin: "bundled",
                plugin: {
                  ...discordPlugin,
                  actions: { ...discordPlugin.actions!, resolveExecutionMode: () => "local" },
                },
              },
            ]),
          );
          await replaceSessionEntry(
            { agentId: "main", sessionKey, storePath },
            { sessionId, updatedAt: 1, chatType: "group" },
          );
          const source = {
            currentChannelProvider: "discord",
            currentChannelId: parentId,
            currentMessagingTarget: "channel:" + parentId,
            currentChatType: "group" as const,
            currentMessageId: sourceMessageId,
            currentSourceTurnId: "queued-source-turn",
          };
          const capability = mintMessageActionTurnCapability({
            agentId: "main",
            sessionKey,
            runId,
            requesterAccountId: "default",
            toolContext: source,
          });
          const endRoute = beginDiscordActiveTurnThreadRoute(sessionKey, {
            accountId: "default",
            sourceChannelId: parentId,
            sourceMessageId,
            onThreadAdopted() {},
          });
          const operation = createReplyOperation({ sessionKey, sessionId, resetTriggered: false });
          operation.attachBackend({ kind: "embedded", runId, cancel() {} });
          try {
            const tool = createMessageTool({
              config: cfg,
              ...source,
              agentId: "main",
              agentSessionKey: sessionKey,
              runSessionKey: sessionKey,
              sessionId,
              runId,
              agentAccountId: "default",
              messageActionTurnCapability: capability,
              sourceReplyDeliveryMode: "automatic",
            });
            const { ctx } = createTestContext();
            Object.assign(ctx.params, {
              config: cfg,
              sessionKey,
              sessionId,
              runId,
              messageChannel: "discord",
              currentChannelId: parentId,
              currentMessagingTarget: source.currentMessagingTarget,
              currentAccountId: "default",
              currentMessageId: sourceMessageId,
            });
            ctx.consumeToolSendReceipt = (id) => consumeEmbeddedToolReceipt(ctx, id);
            const call = { toolName: "message", toolCallId: "create-results-thread" };
            const args = {
              action: "thread-create",
              channel: "discord",
              target: source.currentMessagingTarget,
              messageId: scenario === "unadopted" ? "223456789012345679" : sourceMessageId,
              threadName: "Results",
              message: answer,
            };
            await handleToolExecutionStart(ctx, { type: "tool_execution_start", ...call, args });
            const result = await tool.execute(call.toolCallId, args);
            expect(result.details).toMatchObject({
              ok: true,
              thread: { id: threadId },
              initialMessageDelivery: { status: "delivered", deliveredMessageIds: [posts[0]?.id] },
            });
            recordEmbeddedToolReceipt(ctx, call.toolCallId, result.details, true);
            await endTool(ctx, { ...call, result });
            if (scenario === "deleted" || scenario === "edited") {
              const mutationCall = { toolName: "message", toolCallId: "mutate-starter" };
              const mutationArgs = {
                action: scenario === "deleted" ? "delete" : "edit",
                channel: "discord",
                target: "channel:" + threadId,
                messageId: posts[0]?.id,
                ...(scenario === "edited" ? { message: "Revised starter" } : {}),
              };
              await handleToolExecutionStart(ctx, {
                type: "tool_execution_start",
                ...mutationCall,
                args: mutationArgs,
              });
              const mutation = await tool.execute(mutationCall.toolCallId, mutationArgs);
              expect(mutation.details).toMatchObject({ ok: true });
              await endTool(ctx, { ...mutationCall, result: mutation });
            }
            const prepare = createFollowupPayloadPreparer({
              cfg,
              currentMessageId: sourceMessageId,
              originatingChannel: "discord",
              originatingTo: source.currentMessagingTarget,
              originatingAccountId: "default",
              originatingChatType: "group",
            });
            const finals = await prepare([{ text: answer }], {
              sentTexts: ctx.state.messagingToolSentTexts,
              sentTargets: ctx.state.messagingToolSentTargets,
            });
            const route = discordPlugin.threading?.resolveReplyTransport?.({
              cfg,
              accountId: "default",
              currentMessageId: sourceMessageId,
              sessionKey,
              to: source.currentMessagingTarget,
            });
            if (scenario === "unadopted") {
              expect(route).toBeNull();
            } else {
              expect(route).toMatchObject({ threadId, replyToId: null });
            }
            if (!discordPlugin.outbound?.sendText) {
              throw new Error("Missing real reply transport");
            }
            for (const payload of finals) {
              await discordPlugin.outbound.sendText({
                cfg,
                accountId: "default",
                to: source.currentMessagingTarget,
                threadId: route?.threadId ?? undefined,
                text: payload.text ?? "",
              });
            }
            const answerChannelId = scenario === "unadopted" ? parentId : threadId;
            const copies = posts.filter(
              (post) => !post.deleted && post.channelId === answerChannelId && post.text === answer,
            );
            console.log(
              "THREAD_CREATE_QUEUE_PROOF " +
                JSON.stringify({
                  scenario,
                  answerChannelId,
                  initialDelivery: result.details,
                  sentTexts: ctx.state.messagingToolSentTexts,
                  sentTargets: ctx.state.messagingToolSentTargets,
                  queuedFinalCount: finals.length,
                  acceptedThreadCopies: copies,
                }),
            );
            expect(copies).toHaveLength(1);
          } finally {
            endRoute();
            revokeMessageActionTurnCapability(capability);
            operation.complete();
          }
        },
      );
    } finally {
      await closeHttpServer(server);
    }
  },
);
