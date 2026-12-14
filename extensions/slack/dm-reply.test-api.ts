import { App } from "@slack/bolt";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import { resolveSlackAccount } from "./src/accounts.js";
import { resolveSlackWebClientOptions } from "./src/client.js";
import { createSlackDispatchSetup } from "./src/monitor/message-handler/dispatch-setup.js";
import { createSlackStreamingDeliveryRuntime } from "./src/monitor/message-handler/dispatch-streaming.js";
import { prepareSlackMessage } from "./src/monitor/message-handler/prepare.js";
import { createMonitorTestContext } from "./src/monitor/monitor-context.test-support.js";
import { resolveSlackMonitorPolicy } from "./src/monitor/runtime-policy.js";
import { setSlackRuntime } from "./src/runtime.js";

export function createSlackDmReplyFixture(
  cfg: OpenClawConfig,
  runtime: PluginRuntime,
  channelType: "im" | "mpim",
) {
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
    app: new App({
      token: botToken,
      signingSecret: "unused-loopback-signing-secret",
      tokenVerificationEnabled: false,
      clientOptions: resolveSlackWebClientOptions(),
    }),
  });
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
