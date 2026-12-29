import "../../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "./session-event-handoff.js";
import {
  configureEventState,
  openEventToolHost,
  runEventFixture,
} from "./session-event.test-support.js";

// mock-isolation: Only model inference is synthetic; admission, tool policy and exec stay real.
vi.mock("../../agents/embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
const runEmbeddedAgentMock = vi.mocked(runEmbeddedAgent);

const OWNER = "100001";
const GUEST = "100002";
const ACCOUNT = "owner-account";
const GUILD = "200001";
const CHANNEL = "300001";
const THREAD = "400001";
const SIGNAL_SENDER = "+15551234567";
const SIGNAL_UUID = "uuid:123e4567-e89b-12d3-a456-426614174000";
const SLACK_USER = "U100001";

const facade = <T extends object>(pluginId: string) =>
  loadBundledPluginFacade<T>({ pluginId, artifactBasename: "channel-plugin-api.ts" });
const { telegramPlugin } = await facade<{ telegramPlugin: ChannelPlugin }>("telegram");
const { discordPlugin } = await facade<{ discordPlugin: ChannelPlugin }>("discord");
const { slackPlugin } = await facade<{ slackPlugin: ChannelPlugin }>("slack");
const { signalPlugin } = await facade<{ signalPlugin: ChannelPlugin }>("signal");
const conversations = {
  dm: {
    sessionKey: "agent:main:completion-reauthorize",
    chatType: "direct",
    route: { channel: "telegram", to: `telegram:${OWNER}`, accountId: ACCOUNT },
    origin: { conversationId: OWNER },
  },
  guild: {
    sessionKey: `agent:main:discord:channel:${CHANNEL}`,
    chatType: "channel",
    route: { channel: "discord", to: `channel:${CHANNEL}`, accountId: ACCOUNT },
    origin: { conversationId: CHANNEL, groupId: CHANNEL, groupSpace: GUILD, groupChannel: "ops" },
  },
  thread: {
    sessionKey: `agent:main:discord:channel:${THREAD}`,
    chatType: "channel",
    route: { channel: "discord", to: `channel:${THREAD}`, accountId: ACCOUNT },
    origin: {
      conversationId: THREAD,
      groupId: THREAD,
      groupParentId: CHANNEL,
      groupSpace: GUILD,
      groupChannel: "#build",
    },
  },
  signal: {
    sessionKey: "agent:main:completion-reauthorize",
    chatType: "direct",
    route: { channel: "signal", to: `signal:${SIGNAL_SENDER}`, accountId: ACCOUNT },
    origin: { conversationId: SIGNAL_SENDER, senderAliases: [SIGNAL_UUID] },
  },
  slack: {
    sessionKey: "agent:main:completion-reauthorize",
    chatType: "direct",
    route: { channel: "slack", to: `user:${SLACK_USER}`, accountId: ACCOUNT },
    origin: { conversationId: SLACK_USER },
  },
} as const;
const denyExec = { deny: ["exec"] };
const direct = (entry: object) => ({ telegram: { direct: { [OWNER]: entry } } });
const channelRevocations = {
  DM: direct({ tools: denyExec }),
  "DM username": direct({ toolsBySender: { "username:alice": denyExec } }),
  "DM name": direct({ toolsBySender: { "name:Alice": denyExec } }),
  guild: { discord: { guilds: { [GUILD]: { tools: denyExec } } } },
  "guild channel": { discord: { guilds: { [GUILD]: { channels: { ops: { tools: denyExec } } } } } },
  "channel with a long numeric name": {
    discord: { guilds: { [GUILD]: { channels: { "300000000000000001": { tools: denyExec } } } } },
  },
  "channel named like the thread": {
    discord: { guilds: { [GUILD]: { channels: { build: { tools: denyExec } } } } },
  },
  "parent channel": {
    discord: { guilds: { [GUILD]: { channels: { [CHANNEL]: { tools: denyExec } } } } },
  },
};
type Revocation = "sender" | "username only" | "Signal UUID" | keyof typeof channelRevocations;

function policy(
  revoke?: Revocation,
  commandOwner?: true,
  wildcard?: "allow",
): Partial<OpenClawConfig> {
  return {
    ...(commandOwner ? { commands: { ownerAllowFrom: [OWNER] } } : {}),
    channels:
      revoke && revoke !== "sender" && revoke !== "username only" && revoke !== "Signal UUID"
        ? channelRevocations[revoke]
        : {},
    tools: {
      profile: "coding",
      codeMode: false,
      toolSearch: false,
      exec: { host: "gateway", mode: "full" },
      elevated: { allowFrom: { telegram: ["username:alice", "name:Alice"] } },
      toolsBySender: {
        ...(revoke === "username only"
          ? { "username:alice": {} }
          : { [`id:${OWNER}`]: revoke === "sender" ? denyExec : {} }),
        [`id:${SIGNAL_SENDER}`]: {},
        [`id:${SLACK_USER}`]: {},
        ...(revoke === "Signal UUID" ? { [`channel:signal:${SIGNAL_UUID}`]: denyExec } : {}),
        "*": wildcard === "allow" ? {} : { deny: ["exec", "process", "nodes", "gateway"] },
      },
    },
  };
}

const rows: Array<{
  label: string;
  requester: string;
  on?: Exclude<keyof typeof conversations, "dm">;
  revoke?: Revocation;
  channelName?: string;
  after?: true;
  stored?: string;
  to?: string;
  thread?: string;
  commandOwner?: true;
  operatorOwner?: true;
  wildcard?: "allow";
  outcome: string;
}> = [
  { label: "owner", requester: OWNER, outcome: "ran" },
  { label: "guest", requester: GUEST, outcome: "gated" },
  {
    label: "sender revoked before admission",
    requester: OWNER,
    revoke: "sender",
    outcome: "gated",
  },
  { label: "DM revoked before admission", requester: OWNER, revoke: "DM", outcome: "gated" },
  { label: "DM username entry", requester: OWNER, revoke: "DM username", outcome: "gated" },
  { label: "DM name entry", requester: OWNER, revoke: "DM name", outcome: "gated" },
  {
    label: "command owner, DM revoked before admission",
    requester: OWNER,
    revoke: "DM",
    commandOwner: true,
    outcome: "gated",
  },
  {
    label: "DM revoked, completion routed to another chat",
    requester: OWNER,
    revoke: "DM",
    to: "telegram:-100200",
    outcome: "gated",
  },
  {
    label: "Slack DM, completion routed to another DM stored on the shared session",
    requester: SLACK_USER,
    on: "slack",
    stored: "user:U100002",
    outcome: "gated",
  },
  {
    label: "completion to the requester's DM while the shared session stores another DM",
    requester: OWNER,
    stored: `telegram:${GUEST}`,
    to: `telegram:${OWNER}`,
    outcome: "ran",
  },
  {
    label: "sender revoked, completion to the requester's DM while another DM is stored",
    requester: OWNER,
    revoke: "sender",
    wildcard: "allow",
    stored: `telegram:${GUEST}`,
    to: `telegram:${OWNER}`,
    outcome: "gated",
  },
  {
    label: "command owner, sender revoked, completion routed to another stored DM",
    requester: OWNER,
    revoke: "sender",
    commandOwner: true,
    wildcard: "allow",
    stored: `telegram:${GUEST}`,
    outcome: "gated",
  },
  {
    label: "command owner, completion routed to another stored DM",
    requester: OWNER,
    commandOwner: true,
    stored: `telegram:${GUEST}`,
    outcome: "ran",
  },
  {
    label: "allowed only by a username from launch",
    requester: OWNER,
    revoke: "username only",
    outcome: "gated",
  },
  {
    label: "operator owner, DM revoked before admission",
    requester: OWNER,
    revoke: "DM",
    operatorOwner: true,
    wildcard: "allow",
    outcome: "gated",
  },
  {
    label: "operator owner allowed by their own entry",
    requester: OWNER,
    operatorOwner: true,
    outcome: "ran",
  },
  {
    label: "operator owner, sender revoked, routed to another DM",
    requester: OWNER,
    revoke: "sender",
    commandOwner: true,
    operatorOwner: true,
    wildcard: "allow",
    stored: `telegram:${GUEST}`,
    outcome: "gated",
  },
  {
    label: "command owner allowed only by username, completion routed to another stored DM",
    requester: OWNER,
    revoke: "username only",
    commandOwner: true,
    stored: `telegram:${GUEST}`,
    outcome: "gated",
  },
  {
    label: "Slack DM, threaded completion",
    requester: SLACK_USER,
    on: "slack",
    thread: "123.456",
    outcome: "ran",
  },
  {
    label: "DM revoked, threaded completion",
    requester: OWNER,
    revoke: "DM",
    thread: "7",
    outcome: "gated",
  },
  {
    label: "Signal UUID entry revoked before admission",
    requester: SIGNAL_SENDER,
    on: "signal",
    revoke: "Signal UUID",
    outcome: "gated",
  },
  { label: "Discord guild channel", requester: OWNER, on: "guild", outcome: "ran" },
  { label: "guild revoked", requester: OWNER, on: "guild", revoke: "guild", outcome: "gated" },
  {
    label: "guild channel revoked",
    requester: OWNER,
    on: "guild",
    revoke: "guild channel",
    outcome: "gated",
  },
  { label: "Discord thread", requester: OWNER, on: "thread", outcome: "ran" },
  {
    label: "thread titled like another channel's entry",
    requester: OWNER,
    on: "thread",
    revoke: "channel named like the thread",
    channelName: "ops",
    outcome: "ran",
  },
  {
    label: "thread's parent has no known name and the server has an entry by name",
    requester: OWNER,
    on: "thread",
    revoke: "guild channel",
    outcome: "gated",
  },
  {
    label: "thread's parent has no known name and the server has an entry by a long numeric name",
    requester: OWNER,
    on: "thread",
    revoke: "channel with a long numeric name",
    outcome: "gated",
  },
  {
    label: "thread's parent channel revoked before admission",
    requester: OWNER,
    on: "thread",
    revoke: "parent channel",
    outcome: "gated",
  },
  {
    label: "sender revoked after admission",
    requester: OWNER,
    revoke: "sender",
    after: true,
    outcome: "ran",
  },
  {
    label: "DM revoked after admission",
    requester: OWNER,
    revoke: "DM",
    after: true,
    outcome: "ran",
  },
];

const callTimeRefusal = (details: unknown) =>
  typeof details === "object" && details !== null && Reflect.get(details, "gated") === true;

it.for(rows)(
  "runs completion-side exec only under the requester's current sender and conversation policy: $label",
  async (row, { signal, onTestFinished }) => {
    const { sessionKey, chatType, route, origin } = conversations[row.on ?? "dm"];
    const stored = { ...route, to: row.stored ?? route.to };
    const { channelName } = row;
    const discord: ChannelPlugin = channelName
      ? {
          ...discordPlugin,
          groups: {
            ...discordPlugin.groups,
            resolvePossibleChannelNames: () => [channelName],
          },
        }
      : discordPlugin;
    const scope = { agentId: "main", sessionKey };
    await runEventFixture("session-event-completion-reauthorize", onTestFinished, async (state) => {
      const registry = captureActivePluginRegistrySnapshot();
      onTestFinished(() => restoreActivePluginRegistrySnapshot(registry));
      setActivePluginRegistry(
        createTestRegistry([
          { pluginId: "telegram", source: "test", plugin: telegramPlugin },
          { pluginId: "discord", source: "test", plugin: discord },
          { pluginId: "slack", source: "test", plugin: slackPlugin },
          { pluginId: "signal", source: "test", plugin: signalPlugin },
        ]),
      );
      const config = await configureEventState(
        state,
        policy(undefined, row.commandOwner, row.wildcard),
      );
      await replaceSessionEntry(scope, {
        sessionId: "completion-reauthorize",
        permissionMode: "full",
        updatedAt: Date.now(),
        chatType,
        delivery: {
          kind: "external",
          route: { channel: stored.channel, accountId: ACCOUNT, target: { to: stored.to } },
          context: stored,
          origin: { provider: route.channel, chatType, accountId: ACCOUNT },
        },
      });
      const target = await withGatewayToolCallerIdentity(
        {
          ...scope,
          requesterOrigin: {
            ...scope,
            ...origin,
            messageProvider: route.channel,
            accountId: ACCOUNT,
            chatType,
            senderId: row.requester,
            senderUsername: "alice",
            senderName: "Alice",
          },
          turnSourceChannel: route.channel,
          turnSourceTo: route.to,
          turnSourceAccountId: ACCOUNT,
          turnSourceThreadId: row.thread,
        },
        () =>
          captureSessionEventTargetForHost(scope.agentId, scope.sessionKey, {
            retainRequesterOwner: true,
            operatorAuthority: row.operatorOwner
              ? createTestOperatorAuthority({ profileId: "admin", scopes: ["operator.admin"] })
              : undefined,
          }),
      );
      const revoke = () =>
        setRuntimeConfigSnapshot({
          ...config,
          ...policy(row.revoke, row.commandOwner, row.wildcard),
        });
      if (row.revoke && !row.after) {
        revoke();
      }
      const marker = path.join(state.workspaceDir, "completion-exec.txt");
      const seen: {
        offered?: boolean;
        outcome?: string;
        senderIsOwner?: boolean;
        elevated?: boolean;
      } = {};
      runEmbeddedAgentMock.mockReset().mockImplementation(async (params) => {
        const { tools, close } = await openEventToolHost(params, "completion admission", {
          includeShellTools: true,
        });
        const exec = tools.find((tool) => tool.name === "exec");
        seen.offered = Boolean(exec);
        seen.senderIsOwner = params.senderIsOwner;
        seen.elevated = params.bashElevated?.allowed;
        if (row.after) {
          revoke();
        }
        seen.outcome = await (
          exec
            ? exec.execute("completion-exec", { command: `printf ran > '${marker}'` }).then(
                (result) => (callTimeRefusal(result.details) ? "gated" : "ran"),
                (error: unknown) => (error instanceof Error ? error.message : String(error)),
              )
            : Promise.resolve("absent")
        ).finally(close);
        return { payloads: [{ text: "Completion observed" }], meta: { durationMs: 1 } };
      });
      const receipt = enqueueSessionEventForHost("Background command finished.", {
        ...scope,
        source: "exec",
        expectedTarget: target,
        abortSignal: signal,
        deliver: false,
        deliveryContext: { ...stored, to: row.to ?? stored.to, threadId: row.thread },
      });
      await expect(receipt.settled).resolves.toMatchObject({ status: "completed" });
      const ran = await fs.readFile(marker, "utf8").then(
        (text) => text === "ran",
        () => false,
      );
      expect({ ...seen, ran }).toEqual({
        offered: row.outcome !== "absent",
        outcome: row.outcome,
        senderIsOwner: row.commandOwner === true || row.operatorOwner === true,
        elevated: false,
        ran: row.outcome === "ran",
      });
    });
  },
);
