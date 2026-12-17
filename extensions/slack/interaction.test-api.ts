import { createChannelIngressQueueForTests } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import { registerSlackInteractionEvents } from "./src/monitor/events/interactions.js";
import { attachBoltIngress, type SlackIngressQueue } from "./src/monitor/ingress.test-support.js";
import { createMonitorTestContext } from "./src/monitor/monitor-context.test-support.js";
import { setSlackRuntime } from "./src/runtime.js";

export async function receiveSlackShortcut(params: {
  runtime: PluginRuntime;
  cfg: OpenClawConfig;
  stateDir: string;
  sessionKey: string;
}) {
  const queue = createChannelIngressQueueForTests<Parameters<SlackIngressQueue["enqueue"]>[1]>({
    channelId: "slack",
    accountId: "team",
    stateDir: params.stateDir,
  });
  const { app, receive, ingress } = attachBoltIngress(queue, {
    authorize: async () => ({ botToken: "xoxb-fixture", teamId: "T1" }),
    clientOptions: {
      fetch: async () => {
        throw new Error("Unexpected Slack API call");
      },
    },
  });
  try {
    setSlackRuntime(params.runtime);
    const ctx = createMonitorTestContext({
      app,
      cfg: params.cfg,
      accountId: "team",
      teamId: "T1",
      installationIdentity: { kind: "workspace", teamId: "T1" },
      channelRuntime: params.runtime.channel,
      channelsConfig: { C1: { enabled: true } },
      allowFrom: ["U5"],
    });
    ctx.readRuntimeContext = async () => ctx;
    ctx.isRuntimePolicyCurrent = () => true;
    ctx.resolveChannelName = async () => ({ type: "channel" });
    ctx.resolveSlackSystemEventRoute = async () => ({
      agentId: "main",
      sessionKey: params.sessionKey,
    });
    let lookups = 0;
    ctx.resolveUserName = async () =>
      ++lookups === 1 ? { error: new Error("Profile unavailable") } : { name: "Ada" };
    registerSlackInteractionEvents({ ctx, handleSlackMessage: async () => false });
    let acknowledged = false;
    await receive({
      body: {
        type: "message_action",
        callback_id: "inspect",
        team: { id: "T1" },
        channel: { id: "C1" },
        user: { id: "U5" },
        message: { ts: "1700000000.000001", user: "U2" },
      },
      ack: async () => {
        acknowledged = true;
      },
    });
    if (!acknowledged) {
      throw new Error("Slack did not acknowledge the shortcut");
    }
  } finally {
    await ingress.stop();
  }
}
