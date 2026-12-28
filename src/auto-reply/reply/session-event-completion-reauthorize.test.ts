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

// #177510: a background exec completion continues its requester's own work. The requester is
// allowed only through toolsBySender (never a command owner) and the wildcard denies exec.
// The session lists one tool set (#212963), so a turn that may not use exec is refused at call time.
const OWNER = "100001";
const GUEST = "100002";
const ACCOUNT = "owner-account";
const GUILD = "200001";
const CHANNEL = "300001";
const THREAD = "400001";
const SIGNAL_SENDER = "+15551234567";
const SIGNAL_UUID = "uuid:123e4567-e89b-12d3-a456-426614174000";
const SLACK_USER = "U100001";

// The real channel plugins own the conversation policy: a Telegram DM's entry under
// channels.telegram.direct[chat] (its chat id is the sender id) and a Discord guild channel's
// entry under channels.discord.guilds[guild], which Discord selects by guild id, then by the
// channel's id, its thread parent's id, or its name.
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
  // A Discord thread is its own channel under a parent channel; its name is the thread title.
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
  // Signal names a sender by phone number and reports their UUID as an alias (#222513).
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
  // Keys on the requester's mutable username and display name, not on their id.
  "DM username": direct({ toolsBySender: { "username:alice": denyExec } }),
  "DM name": direct({ toolsBySender: { "name:Alice": denyExec } }),
  guild: { discord: { guilds: { [GUILD]: { tools: denyExec } } } },
  "guild channel": { discord: { guilds: { [GUILD]: { channels: { ops: { tools: denyExec } } } } } },
  "parent channel": {
    discord: { guilds: { [GUILD]: { channels: { [CHANNEL]: { tools: denyExec } } } } },
  },
};
type Revocation = "sender" | "sender ID" | "Signal UUID" | keyof typeof channelRevocations;

function policy(
  revoke?: Revocation,
  commandOwner?: true,
  wildcard?: "allow",
): Partial<OpenClawConfig> {
  return {
    ...(commandOwner ? { commands: { ownerAllowFrom: [OWNER] } } : {}),
    channels:
      revoke && revoke !== "sender" && revoke !== "sender ID" && revoke !== "Signal UUID"
        ? channelRevocations[revoke]
        : {},
    tools: {
      profile: "coding",
      codeMode: false,
      toolSearch: false,
      exec: { host: "gateway", mode: "full" },
      // Names the requester had when the command started. They never raise the completion's access.
      elevated: { allowFrom: { telegram: ["username:alice", "name:Alice"] } },
      toolsBySender: {
        ...(revoke === "sender ID"
          ? { "username:alice": {} }
          : { [`id:${OWNER}`]: revoke === "sender" ? denyExec : {} }),
        [`id:${SIGNAL_SENDER}`]: {},
        [`id:${SLACK_USER}`]: {},
        // Matched before the phone-number entry, as on the sender's ordinary turn.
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
  after?: true;
  stored?: string;
  to?: string;
  thread?: string;
  commandOwner?: true;
  /** The requester is linked to an admin profile, so the completion carries an operator's grant. */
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
  // A turn routed to another chat is not a direct turn, so it cannot carry the DM's requester.
  {
    label: "DM revoked, completion routed to another chat",
    requester: OWNER,
    revoke: "DM",
    to: "telegram:-100200",
    outcome: "gated",
  },
  // The DM session is shared and its stored route names another sender's DM. A completion that
  // brings no route of its own (node system.run outside Telegram) goes there, not to the requester.
  {
    label: "Slack DM, completion routed to another DM stored on the shared session",
    requester: SLACK_USER,
    on: "slack",
    stored: "user:U100002",
    outcome: "gated",
  },
  // An exec completion returns to the requester's own DM, whatever DM the shared session stored.
  {
    label: "completion to the requester's DM while the shared session stores another DM",
    requester: OWNER,
    stored: `telegram:${GUEST}`,
    to: `telegram:${OWNER}`,
    outcome: "ran",
  },
  // There the requester's own restriction applies, even where the wildcard allows exec.
  {
    label: "sender revoked, completion to the requester's DM while another DM is stored",
    requester: OWNER,
    revoke: "sender",
    wildcard: "allow",
    stored: `telegram:${GUEST}`,
    to: `telegram:${OWNER}`,
    outcome: "gated",
  },
  // A command owner's completion keeps owner authority wherever it goes, so it keeps the owner's
  // own ID entry too: a deny outranks a permissive wildcard, and an allowance still applies.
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
  // An operator's owner grant doesn't replace the channel's own rules.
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
  // A username is mutable, so there it grants nothing.
  {
    label: "command owner allowed only by username, completion routed to another stored DM",
    requester: OWNER,
    revoke: "sender ID",
    commandOwner: true,
    stored: `telegram:${GUEST}`,
    outcome: "gated",
  },
  // The stored route has no thread (a Slack DM with replyToMode "off", #212904); the completion
  // returns to the requester's thread in the same DM, under the same DM policy.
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
  // The thread has no entry of its own and its title matches none, so its parent's entry applies.
  {
    label: "thread's parent channel revoked before admission",
    requester: OWNER,
    on: "thread",
    revoke: "parent channel",
    outcome: "gated",
  },
  // Authority is decided once when the completion turn starts (#202513, #204105): a revocation
  // published after admission applies to the next start, so this turn keeps the tool it was given.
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
    const scope = { agentId: "main", sessionKey };
    await runEventFixture("session-event-completion-reauthorize", onTestFinished, async (state) => {
      const registry = captureActivePluginRegistrySnapshot();
      onTestFinished(() => restoreActivePluginRegistrySnapshot(registry));
      setActivePluginRegistry(
        createTestRegistry([
          { pluginId: "telegram", source: "test", plugin: telegramPlugin },
          { pluginId: "discord", source: "test", plugin: discordPlugin },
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
      // The host-owned exec caller supplies the requester, the conversation they spoke in, and
      // the route of their turn.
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
      // A requester allowed only by toolsBySender is not a command owner and never becomes one.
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
