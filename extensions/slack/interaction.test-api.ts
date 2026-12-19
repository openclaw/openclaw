import { WebAPIHTTPError } from "@slack/web-api";
import { createChannelIngressQueueForTests } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import { vi } from "vitest";
import { registerSlackInstallationState } from "./src/installation-identity-state.js";
import { registerSlackInteractionEvents } from "./src/monitor/events/interactions.js";
import { attachBoltIngress, type SlackIngressQueue } from "./src/monitor/ingress.test-support.js";
import { createMonitorTestContext } from "./src/monitor/monitor-context.test-support.js";
import { setSlackRuntime } from "./src/runtime.js";

export { resolveSlackGroupToolPolicy } from "./src/group-policy.js";

export function createSlackShortcut(params: {
  runtime: PluginRuntime;
  cfg: OpenClawConfig;
  stateDir: string;
  actionTs: string;
  senderId: string;
  initialName?: string;
  profileFailure?: "once" | "ongoing" | "nameless" | "deactivated";
  global?: boolean;
  threadTs?: string;
  modal?: { channelId?: string; sessionKey: string };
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
  setSlackRuntime(params.runtime);
  const ctx = createMonitorTestContext({
    app,
    cfg: params.cfg,
    accountId: "team",
    teamId: "T1",
    installationIdentity: { kind: "workspace", teamId: "T1" },
    channelRuntime: params.runtime.channel,
  });
  vi.spyOn(app.client.conversations, "info").mockResolvedValue({
    ok: true,
    channel: { id: params.modal ? "C99" : "C1", name: "general", is_channel: true },
  });
  const lookup = vi.spyOn(app.client.users, "info").mockResolvedValue({
    ok: true,
    user: { id: params.senderId, name: "Ada" },
  });
  if (params.initialName) {
    lookup.mockResolvedValueOnce({
      ok: true,
      user: { id: params.senderId, name: params.initialName },
    });
  } else {
    lookup.mockRejectedValueOnce(new Error("Profile unavailable"));
  }
  if (params.profileFailure === "deactivated") {
    lookup.mockResolvedValue({
      ok: true,
      user: { id: params.senderId, name: "Ada", deleted: true },
    });
  } else if (params.profileFailure === "nameless") {
    lookup.mockResolvedValue({ ok: true, user: { id: params.senderId } });
  } else if (params.profileFailure) {
    const outage = new WebAPIHTTPError(503, "Service Unavailable", {}, "outage");
    if (params.profileFailure === "once") {
      lookup.mockRejectedValueOnce(outage);
    } else {
      lookup.mockRejectedValue(outage);
    }
  }
  registerSlackInteractionEvents({ ctx, handleSlackMessage: async () => false });
  const register = () => registerSlackInstallationState(ctx.accountId, "workspace", ctx.teamId);
  const installation = register();
  ctx.isInstallationCurrent = installation.isCurrent;
  let replacement: ReturnType<typeof register> | undefined;
  return {
    stop: installation.release,
    replace: () => {
      replacement = register();
    },
    close: async () => {
      installation.release();
      replacement?.release();
      await ingress.stop();
    },
    receive: async () => {
      let acknowledged = false;
      const interaction = params.modal
        ? {
            type: "view_submission",
            view: {
              id: "V123",
              type: "modal",
              callback_id: "openclaw:inspect",
              private_metadata: JSON.stringify({ ...params.modal, userId: params.senderId }),
              state: { values: {} },
            },
          }
        : {
            ...(params.global
              ? { type: "shortcut" }
              : {
                  type: "message_action",
                  channel: { id: "C1" },
                  message: { ts: "1700000000.000001", user: "U2", thread_ts: params.threadTs },
                }),
            action_ts: params.actionTs,
            callback_id: "inspect",
          };
      await receive({
        body: {
          ...interaction,
          team: { id: "T1" },
          user: { id: params.senderId },
        },
        ack: async () => {
          acknowledged = true;
        },
      });
      if (!acknowledged) {
        throw new Error("Slack did not acknowledge the interaction");
      }
    },
  };
}
