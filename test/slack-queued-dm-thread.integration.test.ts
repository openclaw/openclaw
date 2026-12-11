import path from "node:path";
import { text as readBody } from "node:stream/consumers";
import { assert, expect, it, vi } from "vitest";
import { slackPlugin } from "../extensions/slack/api.js";
import type { SlackDmReplyTestApi } from "../extensions/slack/test-api.js";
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
import type { RunPreparedReplyParams } from "../src/auto-reply/reply/get-reply-run.types.js";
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
import { createHostIngressFixture } from "../src/channels/message-access/host-ingress.test-support.js";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import {
  mintMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "../src/gateway/message-action-turn-capability.js";
import { acquireUsageLock } from "../src/infra/session-cost-usage-cache.fixtures.test-support.js";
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
import { readSourceReplyProgress } from "../src/sessions/session-controller.contracts.js";
import { createReplyOperation } from "../src/sessions/session-controller.js";
import { createDeferredCore } from "../src/shared/deferred.js";
import { loadBundledPluginFacade } from "../src/test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../src/test-utils/channel-plugins.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../src/test-utils/openclaw-test-state.js";

const { createSlackDmReplyFixture, createSlackDmIngressFixture } =
  await loadBundledPluginFacade<SlackDmReplyTestApi>({
    pluginId: "slack",
    artifactBasename: "dm-reply.test-api.js",
  });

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

async function withSlackWire(
  channel: string,
  cfg: OpenClawConfig,
  run: (state: OpenClawTestState, writes: ReadonlyArray<Record<string, string>>) => Promise<void>,
  user?: string,
) {
  const writes: Record<string, string>[] = [];
  const openedUsers: (string | undefined)[] = [];
  const conversation = {
    id: channel,
    is_mpim: channel.startsWith("G"),
    is_channel: channel.startsWith("C"),
  };
  await withServer(
    (req, res) => {
      void readBody(req).then((body) => {
        const fields = new URLSearchParams(body);
        fields.delete("token");
        const form = Object.fromEntries(fields);
        const method = req.url?.split("/").at(-1);
        let reply: object = { ok: false, error: "unexpected_test_request" };
        if ((method === "chat.postMessage" || method === "chat.update") && req.method === "POST") {
          writes.push({ ...form, method });
          if (process.env.OPENCLAW_SLACK_REPLY_WIRE_PROOF === "1") {
            console.log(method, form);
          }
          const ts = form.ts ?? "1700000001.00000" + writes.length;
          const message = { ts, text: form.text, thread_ts: form.thread_ts };
          reply = { ok: true, channel, ts, message };
        } else if (method === "conversations.info" && form.channel === channel) {
          reply = { ok: true, channel: conversation };
        } else if (method === "conversations.open") {
          openedUsers.push(form.users);
          if (user && form.users === user) {
            reply = { ok: true, channel: conversation };
          }
        } else if (method === "users.info" && user && form.user === user) {
          reply = { ok: true, user: { id: user, name: "fixture" } };
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
      });
    },
    (url) =>
      withOpenClawTestState(
        {
          label: "slack-thread",
          env: {
            SLACK_API_URL: url + "/api/",
            SLACK_APP_TOKEN: undefined,
            SLACK_BOT_TOKEN: undefined,
            SLACK_USER_TOKEN: undefined,
            NO_PROXY: "127.0.0.1",
            no_proxy: "127.0.0.1",
          },
        },
        async (state) => {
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
            await run(state, writes);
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
  expect(openedUsers).toEqual([]);
  return writes;
}

function createSlackRuntime(cfg: OpenClawConfig) {
  const runtime = createPluginRuntime();
  const host = createHostIngressFixture("slack", cfg);
  runtime.channel.inbound.ingress = host.ingress;
  runtime.channel.inbound.buildContext = host.buildContext;
  Object.assign(
    runtime.state,
    createPluginStateRuntimeStores("slack", () => {}),
  );
  return runtime;
}

async function expectThreadedDmReplies(chatType: "direct" | "group", mode: "first" | "batched") {
  const channel = chatType === "group" ? "G00000001" : "D00000001";
  const user = mode === "first" ? "U00000001" : "U00000002";
  const idleTs = "1700000000.000001";
  const queuedTs = "1700000000.000002";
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
  const writes = await withSlackWire(
    channel,
    cfg,
    async (state) => {
      const runtime = createSlackRuntime(cfg);
      const prepare = createSlackDmReplyFixture(cfg, runtime, chatType === "group" ? "mpim" : "im");
      const idle = await prepare({ channel, user, ts: idleTs, text: "First question" });
      const { ctx } = await prepare({ channel, user, ts: queuedTs, text: "Next question" });
      const runContext: RunPreparedReplyParams["ctx"] = ctx;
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
          originatingDeliveryTo: runContext.ReplyDeliveryTo,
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
    },
    user,
  );
  expect(writes).toMatchObject([
    { channel, text: "Idle answer", thread_ts: idleTs },
    { channel, text: "Queued answer", thread_ts: queuedTs },
  ]);
}

it.each([
  ["direct", "first"],
  ["direct", "batched"],
  ["group", "batched"],
] as const)("threads idle and queued Slack %s DM answers in %s mode", expectThreadedDmReplies);

it("uses the edited thread broadcast, not the original post, as automatic final evidence", async () => {
  const channel = "C00000001",
    thread = "1712345678.000001",
    messageId = "1700000001.000001";
  const target = "channel:" + channel;
  const cfg: OpenClawConfig = {
    channels: { slack: { enabled: true, botToken: "xoxb-loopback", groupPolicy: "open" } },
  };
  const original = "**Still checking.**",
    edited = "**Checks passed.**";
  const writes = await withSlackWire(channel, cfg, async () => {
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
      const route = { channel: "slack", target };
      const args = {
        ...route,
        action: "send",
        threadId: thread,
        replyBroadcast: true,
        message: original,
        final: false,
      };
      const receipt = await tool.execute("progress", args);
      const pending = extractMessagingToolSend("message", args);
      assert(pending);
      const sentTarget = { ...extractMessagingToolSendResult(pending, receipt) };
      const remainingFinal = (text: string) =>
        filterMessagingToolReplyPayload({
          payload: { text },
          messageProvider: "slack",
          originatingTo: target,
          originatingThreadId: thread,
          accountId: "default",
          messagingToolSentTargets: [sentTarget],
        });
      expect(remainingFinal(original)).toEqual([]);
      expect(remainingFinal(edited)).toEqual([{ text: edited }]);
      await tool.execute("edit", { ...route, action: "edit", messageId, message: edited });
      expect(remainingFinal(original)).toEqual([{ text: original }]);
      expect(remainingFinal("*Still checking.*")).toEqual([{ text: "*Still checking.*" }]);
      expect(remainingFinal(edited)).toEqual([]);
      expect(readSourceReplyProgress(operation)?.map((post) => post.text)).toEqual([edited]);
    } finally {
      revokeMessageActionTurnCapability(token);
      operation.complete();
    }
  });
  expect(writes).toMatchObject([
    {
      method: "chat.postMessage",
      channel,
      thread_ts: thread,
      reply_broadcast: "true",
      text: "*Still checking.*",
    },
    { method: "chat.update", channel, ts: messageId, text: "*Checks passed.*" },
  ]);
});

it("delivers a later Slack command while the cost publication and durable claim are pending", async () => {
  const cfg: OpenClawConfig = {
    commands: { text: true, allowFrom: { slack: ["U00000001"] } },
    channels: {
      slack: {
        botToken: "xoxb-loopback",
        dmPolicy: "allowlist",
        allowFrom: ["U00000001"],
        streaming: { mode: "off" },
      },
    },
    messages: { ackReactionScope: "off" },
  };
  await withSlackWire(
    "D00000001",
    cfg,
    async (state, writes) => {
      const { send, queue, ingress } = createSlackDmIngressFixture(
        cfg,
        createSlackRuntime(cfg),
        state.stateDir,
      );
      const replies = () =>
        writes.filter((row) => row.method === "chat.postMessage").map((row) => row.text);
      try {
        await send("warm", "/usage cost", "1700000000.001000");
        await ingress.waitForIdle();
        expect(replies()).toEqual([expect.stringContaining("Last 30d")]);
        await using lock = await acquireUsageLock("main");
        const timestamp = new Date(Date.now() - 1000).toISOString();
        await state.writeText(
          "agents/main/sessions/archived.jsonl",
          JSON.stringify({
            type: "message",
            timestamp,
            message: {
              role: "assistant",
              provider: "test",
              model: "test",
              usage: { input: 1, totalTokens: 1, cost: { total: 1 } },
            },
          }) + "\n",
        );
        await send("cost", "/usage cost", "1700000000.002000");
        await send("footer", "/usage full", "1700000000.003000");
        await vi.waitFor(() => expect(replies().length).toBeGreaterThan(1), { timeout: 30_000 });
        const first = replies()[1];
        const pending = await queue.listClaims();
        await lock.release();
        await ingress.waitForIdle();
        expect(first).toContain("Usage footer: full");
        expect(pending.map((row) => row.id)).toContain("cost");
        expect(replies().slice(2)).toEqual([expect.stringContaining("Last 30d $1.00")]);
        expect(await queue.listClaims()).toEqual([]);
      } finally {
        await ingress.stop();
      }
    },
    "U00000001",
  );
});
