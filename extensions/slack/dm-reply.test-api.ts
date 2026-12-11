import { App } from "@slack/bolt";
import { createChannelIngressQueueForTests } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import { resolveSlackAccount } from "./src/accounts.js";
import { resolveSlackWebClientOptions } from "./src/client.js";
import { registerSlackMessageEvents } from "./src/monitor/events/messages.js";
import {
  attachBoltIngress,
  createReceiverEvent,
  type SlackIngressQueue,
} from "./src/monitor/ingress.test-support.js";
import { createSlackMessageHandler } from "./src/monitor/message-handler.js";
import { createSlackDispatchSetup } from "./src/monitor/message-handler/dispatch-setup.js";
import { createSlackStreamingDeliveryRuntime } from "./src/monitor/message-handler/dispatch-streaming.js";
import { prepareSlackMessage } from "./src/monitor/message-handler/prepare.js";
import { createMonitorTestContext } from "./src/monitor/monitor-context.test-support.js";
import { resolveSlackMonitorPolicy } from "./src/monitor/runtime-policy.js";
import { setSlackRuntime } from "./src/runtime.js";

function createSlackDmContext(cfg: OpenClawConfig, runtime: PluginRuntime, app?: App) {
  setSlackRuntime(runtime);
  const account = resolveSlackAccount({ cfg });
  const botToken = account.botToken;
  if (!botToken) {
    throw new Error("Missing fixture bot token");
  }
  const ctx = createMonitorTestContext({
    ...resolveSlackMonitorPolicy(cfg, account.accountId),
    cfg,
    accountId: account.accountId,
    botToken,
    channelRuntime: runtime.channel,
    installationIdentity: { kind: "workspace", teamId: "TTEST" },
    teamId: "TTEST",
    apiAppId: "A_TEST",
    app:
      app ??
      new App({
        token: botToken,
        signingSecret: "unused-loopback-signing-secret",
        tokenVerificationEnabled: false,
        clientOptions: resolveSlackWebClientOptions(),
      }),
  });
  return { ctx, account };
}

export function createSlackDmIngressFixture(
  cfg: OpenClawConfig,
  runtime: PluginRuntime,
  stateDir: string,
) {
  const queue: SlackIngressQueue = createChannelIngressQueueForTests({
    channelId: "slack",
    accountId: "default",
    stateDir,
  });
  const { app, ingress, receive } = attachBoltIngress(queue, {
    clientOptions: resolveSlackWebClientOptions(),
    authorize: async () => ({
      botToken: "xoxb-loopback",
      botId: "B_BOT",
      botUserId: "U_BOT",
      teamId: "TTEST",
    }),
  });
  const { ctx } = createSlackDmContext(cfg, runtime, app);
  registerSlackMessageEvents({ ctx, handleSlackMessage: createSlackMessageHandler({ ctx }) });
  ingress.start();
  return {
    queue,
    ingress,
    send: async (id: string, text: string, ts: string) => {
      const envelope = createReceiverEvent(id);
      envelope.body.team_id = "TTEST";
      envelope.body.event = {
        type: "message",
        channel_type: "im",
        channel: "D00000001",
        user: "U00000001",
        text,
        ts,
      };
      await receive(envelope);
    },
  };
}

export function createSlackDmReplyFixture(
  cfg: OpenClawConfig,
  runtime: PluginRuntime,
  channelType: "im" | "mpim",
) {
  const { ctx, account } = createSlackDmContext(cfg, runtime);
  return async (message: { ts: string; text: string; channel: string; user: string }) => {
    const prepared = await prepareSlackMessage({
      ctx,
      account,
      message: { ...message, type: "message", channel_type: channelType },
      opts: { source: "message" },
    });
    if (!prepared) {
      throw new Error("Standalone Slack DM rejected during preparation");
    }
    const setup = await createSlackDispatchSetup(prepared);
    return {
      ctx: prepared.ctxPayload,
      deliverFinal: (text: string) =>
        createSlackStreamingDeliveryRuntime(setup).deliverNormally({
          payload: { text },
          kind: "final",
        }),
    };
  };
}
