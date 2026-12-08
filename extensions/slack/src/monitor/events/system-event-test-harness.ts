// Slack plugin module implements system event test harness behavior.
import type { AllMiddlewareArgs } from "@slack/bolt";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { installSlackTestRuntime } from "../../test-runtime.test-support.js";
import type { SlackMonitorContext } from "../context.js";

export type SlackSystemEventHandler = (args: {
  event: Record<string, unknown>;
  body: unknown;
  context?: AllMiddlewareArgs["context"];
  client?: AllMiddlewareArgs["client"];
}) => Promise<void>;

export type SlackSystemEventTestOverrides = {
  dmPolicy?: "open" | "pairing" | "allowlist" | "disabled";
  allowFrom?: string[];
  channelType?: "im" | "channel" | "group" | "mpim";
  channelUsers?: string[];
  reactionMode?: "off" | "own" | "all" | "allowlist";
  reactionAllowlist?: Array<string | number>;
  userNames?: Record<string, string>;
};

export function createSlackSystemEventTestHarness(overrides?: SlackSystemEventTestOverrides) {
  installSlackTestRuntime();
  const handlers: Record<string, SlackSystemEventHandler> = {};
  const channelType = overrides?.channelType ?? "im";
  const app = {
    action: () => {},
    shortcut: () => {},
    view: () => {},
    event: (name: string, handler: SlackSystemEventHandler) => {
      handlers[name] = handler;
    },
  };
  const ctx = {
    app,
    buildContext: buildChannelInboundEventContext,
    cfg: {},
    accountId: "default",
    runtime: { error: () => {} },
    botUserId: "U_BOT",
    botId: "B_BOT",
    teamId: "T_TEST",
    installationIdentity: { kind: "workspace", teamId: "T_TEST" },
    dmEnabled: true,
    dmPolicy: overrides?.dmPolicy ?? "open",
    defaultRequireMention: true,
    channelsConfig: overrides?.channelUsers
      ? {
          C1: {
            users: overrides.channelUsers,
            enabled: true,
          },
        }
      : undefined,
    groupPolicy: "open",
    allowFrom: overrides?.allowFrom ?? [],
    allowNameMatching: false,
    reactionMode: overrides?.reactionMode ?? "all",
    reactionAllowlist: overrides?.reactionAllowlist ?? [],
    shouldDropMismatchedSlackEvent: () => false,
    isChannelAllowed: () => true,
    rememberSlackChannelType: () => {},
    recallSlackChannelType: () => undefined,
    resolveChannelName: async () => ({
      name: channelType === "im" ? "direct" : "general",
      type: channelType,
    }),
    resolveUserName: async (userId: string) => ({
      name: overrides?.userNames?.[userId] ?? "alice",
    }),
    resolveSlackSystemEventRoute: async () => ({ agentId: "main", sessionKey: "agent:main:main" }),
    getSlackAssistantThreadContext: () => undefined,
    isSlackManagedViewThread: async () => false,
    isSlackAgentView: async () => true,
  } as unknown as SlackMonitorContext;

  ctx.readRuntimeContext = async () => ctx;
  ctx.isRuntimePolicyCurrent = () => true;
  return {
    ctx,
    getHandler(name: string): SlackSystemEventHandler | null {
      return handlers[name] ?? null;
    },
  };
}
