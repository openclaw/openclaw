import path from "node:path";
import { text as readBody } from "node:stream/consumers";
import { assert, expect, it } from "vitest";
import { slackPlugin } from "../extensions/slack/api.js";
import {
  extractMessagingToolSend,
  extractMessagingToolSendResult,
} from "../src/agents/embedded-agent-messaging-extraction.js";
import { createMessageTool } from "../src/agents/tools/message-tool-execution.js";
import { resolveEffectiveReplyRoute } from "../src/auto-reply/reply/effective-reply-route.js";
import {
  deliverFollowupDecision,
  resolveFollowupDeliveryDecision,
} from "../src/auto-reply/reply/followup-delivery.js";
import {
  createAccounting,
  createSettledExecution,
  createTurn,
} from "../src/auto-reply/reply/followup-delivery.test-helpers.js";
import {
  enqueueFollowupRun,
  resolveQueueSettings,
  scheduleFollowupDrain,
  type FollowupRun,
} from "../src/auto-reply/reply/queue.js";
import { createQueueTestRun } from "../src/auto-reply/reply/queue.test-helpers.js";
import { filterMessagingToolReplyPayload } from "../src/auto-reply/reply/reply-payloads-dedupe.js";
import { resolveRoutedDeliveryThreadId } from "../src/auto-reply/reply/routed-delivery-thread.js";
import { createMockTypingController } from "../src/auto-reply/reply/test-helpers.js";
import type { FinalizedMsgContext } from "../src/auto-reply/templating.js";
import { createHostIngressFixture } from "../src/channels/message-access/host-ingress.test-support.js";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import {
  mintMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "../src/gateway/message-action-turn-capability.js";
import { createPluginRuntimeStore } from "../src/plugin-sdk/runtime-store.js";
import { withServer } from "../src/plugin-sdk/test-helpers/http-test-server.js";
import { createPluginStateRuntimeStores } from "../src/plugin-state/plugin-state-store.js";
import {
  captureActivePluginRegistrySnapshot,
  stageActivePluginRegistry,
  rollbackStagedPluginRegistry,
} from "../src/plugins/runtime.js";
import { createPluginRuntime } from "../src/plugins/runtime/index.js";
import type { PluginRuntime } from "../src/plugins/runtime/types.js";
import { createReplyOperation } from "../src/sessions/session-controller.js";
import { createDeferredCore } from "../src/shared/deferred.js";
import { loadBundledPluginFacade } from "../src/test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../src/test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../src/test-utils/openclaw-test-state.js";

const { createSlackDmReplyFixture } = await loadBundledPluginFacade<{
  createSlackDmReplyFixture: (
    cfg: OpenClawConfig,
    runtime: PluginRuntime,
    channelType: "im" | "mpim",
  ) => (message: { channel: string; user: string; ts: string; text: string }) => Promise<{
    ctx: FinalizedMsgContext;
    deliverFinal(text: string): Promise<unknown>;
  }>;
}>({ pluginId: "slack", artifactBasename: "dm-reply.test-api.js" });

async function deliverQueuedAnswer(drained: FollowupRun) {
  const turn = createTurn({ config: drained.run.config, queued: drained });
  const execution = createSettledExecution("Queued answer");
  const decision = await resolveFollowupDeliveryDecision({
    turn,
    execution,
    accounting: createAccounting(execution.outcome.result.payloads),
  });
  await deliverFollowupDecision({
    turn,
    decision,
    defaults: {
      defaultModel: drained.run.model,
      typing: createMockTypingController(),
      typingMode: "never",
    },
    runId: execution.runId,
    runFollowup: async () => {
      throw new Error("Unexpected followup retry");
    },
  });
}

async function expectThreadedDmReplies(chatType: "direct" | "group", mode: "first" | "batched") {
  const channel = chatType === "group" ? "G00000001" : "D00000001";
  const user = mode === "first" ? "U00000001" : "U00000002";
  const idleTs = "1700000000.000001";
  const queuedTs = "1700000000.000002";
  const posts: Record<string, string>[] = [];
  const openedUsers: string[] = [];
  await withServer(
    (req, res) => {
      void readBody(req).then((body) => {
        const fields = new URLSearchParams(body);
        let reply: object = { ok: false, error: "unexpected_test_request" };
        if (req.url === "/api/chat.postMessage" && req.method === "POST") {
          fields.delete("token");
          posts.push(Object.fromEntries(fields));
          if (process.env.OPENCLAW_SLACK_REPLY_WIRE_PROOF === "1") {
            console.log(chatType, mode, "chat.postMessage", JSON.stringify(posts.at(-1)));
          }
          reply = { ok: true, channel, ts: `1700000001.00000${posts.length}` };
        } else if (req.url === "/api/conversations.info" && fields.get("channel") === channel) {
          reply = { ok: true, channel: { id: channel, is_mpim: chatType === "group" } };
        } else if (req.url === "/api/conversations.open" && fields.get("users") === user) {
          openedUsers.push(user);
          reply = { ok: true, channel: { id: channel } };
        } else if (req.url === "/api/users.info" && fields.get("user") === user) {
          reply = { ok: true, user: { id: user, name: "fixture" } };
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
      });
    },
    (baseUrl) =>
      withOpenClawTestState(
        {
          label: "slack-queued-dm-thread",
          env: {
            SLACK_API_URL: baseUrl + "/api/",
            SLACK_APP_TOKEN: undefined,
            SLACK_BOT_TOKEN: undefined,
            SLACK_USER_TOKEN: undefined,
            NO_PROXY: "127.0.0.1",
            no_proxy: "127.0.0.1",
          },
        },
        async (state) => {
          const cfg: OpenClawConfig = {
            channels: {
              slack: {
                botToken: "xoxb-loopback",
                dmPolicy: "open",
                allowFrom: ["*"],
                dm: { groupEnabled: true, groupChannels: [channel] },
                replyToModeByChatType: { [chatType]: mode },
                streaming: { mode: "off" },
              },
            },
            messages: {
              ackReactionScope: "off",
              queue: { byChannel: { slack: "followup" }, debounceMsByChannel: { slack: 0 } },
            },
            session: { dmScope: "per-channel-peer" },
          };
          await state.writeConfig(cfg);
          const previous = captureActivePluginRegistrySnapshot();
          const slot = createPluginRuntimeStore<PluginRuntime>({
            pluginId: "slack",
            errorMessage: "Slack runtime not initialized",
          });
          const previousRuntime = slot.tryGetRuntime();
          stageActivePluginRegistry(
            createTestRegistry([{ pluginId: "slack", plugin: slackPlugin, source: "test" }]),
            null,
            "default",
          );
          try {
            const runtime = createPluginRuntime();
            const host = createHostIngressFixture("slack", cfg);
            runtime.channel.inbound.ingress = host.ingress;
            runtime.channel.inbound.buildContext = host.buildContext;
            Object.assign(
              runtime.state,
              createPluginStateRuntimeStores("slack", () => {}),
            );
            const prepare = createSlackDmReplyFixture(
              cfg,
              runtime,
              chatType === "group" ? "mpim" : "im",
            );
            const idle = await prepare({ channel, user, ts: idleTs, text: "First question" });
            const { ctx } = await prepare({ channel, user, ts: queuedTs, text: "Next question" });
            const key = ctx.SessionKey;
            assert(key && key === idle.ctx.SessionKey);
            const route = resolveEffectiveReplyRoute({ ctx });
            expect(route.chatType).toBe(chatType);
            const queued = createQueueTestRun(
              {
                prompt: "Next question",
                messageId: ctx.MessageSidFull ?? ctx.MessageSid,
                currentInboundEventKind: ctx.InboundEventKind,
                originatingChannel: route.channel,
                originatingTo: route.to,
                originatingDeliveryTo: ctx.ReplyDeliveryTo,
                originatingAccountId: route.accountId,
                originatingChatType: route.chatType,
                originatingReplyToId: ctx.ReplyToId,
                originatingReplyToMode: ctx.ReplyToMode,
                originatingThreadId:
                  route.threadId ?? resolveRoutedDeliveryThreadId({ ctx, sessionKey: key }),
              },
              {
                config: cfg,
                sessionId: "11111111-1111-4111-8111-111111111111",
                sessionKey: key,
                sessionFile: path.join(state.sessionsDir(), "followup.jsonl"),
                agentId: "main",
                agentDir: state.agentDir(),
                workspaceDir: state.workspaceDir,
                messageProvider: ctx.Provider,
                inputProvenance: ctx.InputProvenance,
                senderId: ctx.SenderId,
              },
            );
            const settings = resolveQueueSettings({ cfg, channel: route.channel });
            expect(enqueueFollowupRun(key, queued, settings)).toBe(true);
            await idle.deliverFinal("Idle answer");
            const delivered = createDeferredCore();
            scheduleFollowupDrain(key, (drained) => {
              const send = deliverQueuedAnswer(drained);
              delivered.resolve(send);
              return send;
            });
            await delivered.promise;
          } finally {
            rollbackStagedPluginRegistry(previous);
            if (previousRuntime) {
              slot.setRuntime(previousRuntime);
            } else {
              slot.clearRuntime();
            }
          }
        },
      ),
  );
  const wire = JSON.stringify(posts);
  expect(posts, wire).toMatchObject([
    { channel, text: "Idle answer", thread_ts: idleTs },
    { channel, text: "Queued answer", thread_ts: queuedTs },
  ]);
  expect(openedUsers).toEqual([]);
}

it.each([
  ["direct", "first"],
  ["direct", "batched"],
  ["group", "batched"],
] as const)("threads idle and queued Slack %s DM answers in %s mode", expectThreadedDmReplies);

it("uses the edited thread broadcast, not the original post, as automatic final evidence", async () => {
  const channel = "C00000001",
    thread = "1712345678.000001",
    messageId = "1712345678.000002";
  const target = "channel:" + channel;
  const writes: Record<string, string | undefined>[] = [];
  await withServer(
    (req, res) => {
      void readBody(req).then((body) => {
        const fields = Object.fromEntries(new URLSearchParams(body));
        const method = req.url?.split("/").at(-1);
        let response: object = { ok: false, error: "unexpected_test_request" };
        if (method === "chat.postMessage" || method === "chat.update") {
          writes.push({
            method,
            channel: fields.channel,
            text: fields.text,
            thread: fields.thread_ts,
            broadcast: fields.reply_broadcast,
            ts: fields.ts,
          });
          response = {
            ok: true,
            channel,
            ts: messageId,
            message: { thread_ts: thread, ts: messageId, text: fields.text },
          };
        } else if (method === "conversations.info") {
          response = { ok: true, channel: { id: channel, is_channel: true, name: "builds" } };
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(response));
      });
    },
    (url) =>
      withOpenClawTestState(
        {
          layout: "state-only",
          prefix: "slack-broadcast-progress-",
          env: { SLACK_API_URL: url + "/api/", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
        },
        async (state) => {
          const cfg: OpenClawConfig = {
            channels: { slack: { enabled: true, botToken: "xoxb-loopback", groupPolicy: "open" } },
          };
          await state.writeConfig(cfg);
          const previous = captureActivePluginRegistrySnapshot();
          stageActivePluginRegistry(
            createTestRegistry([{ pluginId: "slack", plugin: slackPlugin, source: "test" }]),
            null,
            "default",
          );
          const runId = "broadcast-progress",
            sessionId = "broadcast-progress-session";
          const sessionKey = "agent:main:slack:channel:c00000001";
          const operation = createReplyOperation({ sessionKey, sessionId, resetTriggered: false });
          operation.attachBackend({ kind: "embedded", runId, cancel() {} });
          const toolContext = {
            currentChannelProvider: "slack",
            currentChannelId: channel,
            currentMessagingTarget: target,
            currentChatType: "channel" as const,
            currentThreadTs: thread,
            replyToMode: "all" as const,
          };
          const token = mintMessageActionTurnCapability({
            agentId: "main",
            sessionKey,
            runId,
            requesterAccountId: "default",
            toolContext,
          });
          try {
            const tool = createMessageTool({
              config: cfg,
              agentId: "main",
              agentSessionKey: sessionKey,
              agentAccountId: "default",
              runId,
              sessionId,
              ...toolContext,
              messageActionTurnCapability: token,
              sourceReplyDeliveryMode: "automatic",
              conversationReadOrigin: "direct-operator",
            });
            const args = {
              channel: "slack",
              target,
              action: "send",
              threadId: thread,
              replyBroadcast: true,
              message: "Still checking.",
              final: false,
            };
            const receipt = await tool.execute("progress", args);
            const pending = extractMessagingToolSend("message", args);
            assert(pending);
            const sentTarget = extractMessagingToolSendResult(pending, receipt);
            await tool.execute("edit", {
              channel: "slack",
              target,
              action: "edit",
              messageId,
              message: "Checks passed.",
            });
            expect(writes).toMatchObject([
              {
                method: "chat.postMessage",
                channel,
                thread,
                broadcast: "true",
                text: args.message,
              },
              { method: "chat.update", channel, ts: messageId, text: "Checks passed." },
            ]);
            for (const [text, expected] of [
              [args.message, [{ text: args.message }]],
              ["Checks passed.", []],
            ] as const) {
              expect(
                filterMessagingToolReplyPayload({
                  payload: { text },
                  messageProvider: "slack",
                  originatingTo: target,
                  originatingThreadId: thread,
                  accountId: "default",
                  messagingToolSentTargets: [sentTarget],
                }),
              ).toEqual(expected);
            }
            expect(operation.sourceReplyProgress?.map((post) => post.text)).toEqual([
              "Checks passed.",
            ]);
          } finally {
            revokeMessageActionTurnCapability(token);
            operation.complete();
            rollbackStagedPluginRegistry(previous);
          }
        },
      ),
  );
});
