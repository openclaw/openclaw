import "../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi, type TestContext } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { runEmbeddedAgent } from "../agents/embedded-agent.js";
import { bindCommandOwnerAuthority } from "../auto-reply/command-owner-authority.js";
import { getReplyFromConfig } from "../auto-reply/reply/get-reply.js";
import { captureInboundRequesterOrigin } from "../auto-reply/reply/reply-tool-authority-inbound.js";
import {
  configureEventState,
  openEventToolHost,
  runEventFixture,
} from "../auto-reply/reply/session-event.test-support.js";
import { buildChannelInboundEventContext } from "../channels/inbound-event/context.js";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  commitReplySessionInitialization,
  loadReplySessionInitializationSnapshot,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import { applySessionEntryOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { shellCallReceipt } from "../config/sessions/transcript-shell-receipt.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import { withSessionTurn } from "../sessions/session-controller.admission.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../test-utils/channel-plugins.js";
import { decideChannelOwnerPrincipal } from "./operator-admission.js";
import { captureChannelOperatorRunAuthority } from "./operator-run-authority.js";
import { splitChannelRequesterFacts } from "./operator-run-recovery-source.codec.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import {
  captureSessionRestartOperatorSource,
  withChannelRequesterFacts,
} from "./session-restart-requester-source.js";
import {
  persistRunningSessionsForRestart,
  resumeMarkedSessions,
} from "./session-restart-resume.js";

// mock-isolation: Only model inference is synthetic; inbound reply, restart capture, resume, tool policy and exec stay real.
vi.mock("../agents/embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
const runEmbeddedAgentMock = vi.mocked(runEmbeddedAgent);
await Promise.all([
  import("../auto-reply/dispatch.js"),
  import("../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

const ACCOUNT = "default";
const WILDCARD_DENY = { "*": { deny: ["exec", "process", "nodes", "gateway"] } };

// Signal names a sender by phone number and reports their UUID as an alias (#222513).
const SIGNAL_SENDER = "+15551234567";
const SIGNAL_UUID = "uuid:123e4567-e89b-12d3-a456-426614174000";
const { signalPlugin } = await loadBundledPluginFacade<{ signalPlugin: ChannelPlugin }>({
  pluginId: "signal",
  artifactBasename: "channel-plugin-api.ts",
});
// A Telegram private chat's id is the sender's user id.
const TELEGRAM_SENDER = "2222";
const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
  pluginId: "telegram",
  artifactBasename: "channel-plugin-api.ts",
});
const { discordPlugin } = await loadBundledPluginFacade<{ discordPlugin: ChannelPlugin }>({
  pluginId: "discord",
  artifactBasename: "channel-plugin-api.ts",
});

const requesters = {
  signal: {
    plugin: signalPlugin,
    sender: { id: SIGNAL_SENDER, aliases: [SIGNAL_UUID] },
    chatId: SIGNAL_SENDER,
  },
  telegram: {
    // Thread bindings need a running account's adapter; the DM tool policy stays Telegram's own.
    plugin: { ...telegramPlugin, conversationBindings: undefined },
    sender: { id: TELEGRAM_SENDER },
    chatId: TELEGRAM_SENDER,
  },
  discord: {
    plugin: { ...discordPlugin, conversationBindings: undefined },
    sender: { id: "2222" },
    chatId: "2222",
  },
} satisfies Record<
  string,
  { plugin: ChannelPlugin; sender: { id: string; aliases?: string[] }; chatId: string }
>;

type Row = {
  label: string;
  channel: keyof typeof requesters;
  channels?: OpenClawConfig["channels"];
  toolsBySender?: Record<string, { deny?: string[] }>;
  // The interrupted turn left an exec call unresolved, and a later message in the shared direct
  // session moved its route to another chat, so the turn resumes on the call's saved route.
  movedRoute?: true;
  // The Gateway crashed, so only that exec call's saved notice names the requester.
  crashed?: true;
  // A group shares the direct session and took over its route, so the turn resumes in the group.
  sharedGroup?: true;
  // The turn came from a group that shares the session, not from a direct chat.
  fromGroup?: true;
  // Another group took over the shared session's route, so the turn resumes there.
  otherGroup?: true;
  // The shared session's route moved to another account of the same channel.
  otherAccount?: true;
  // Another direct chat that shares the session took over its route, so the turn resumes there.
  otherChat?: true;
  // The other group wrote to the session before, so its server and parent channel are stored.
  otherGroupStored?: true;
  // The sender has more aliases than the restart record can hold.
  tooManyAliases?: true;
  // The restart record names the sender but no chat, as for a group turn or an older record.
  withoutChatId?: true;
  outcome: "ran" | "gated";
};

const GROUP = "telegram:-100500";
const OTHER_CHAT = "3333";
const groups = {
  telegram: { kind: "group", id: "-100500", from: "telegram:group:-100500", to: GROUP },
  // A thread: its policy comes from the parent channel on the server.
  discord: {
    kind: "channel",
    id: "902",
    parentId: "901",
    spaceId: "900",
    from: "discord:channel:902",
    to: "channel:902",
  },
} as const;
// The Discord one is a thread too, in another channel of another server.
const otherGroups = {
  telegram: { to: "telegram:-100600", routeContext: { peerId: "-100600" } },
  discord: {
    to: "channel:952",
    routeContext: { peerId: "952", guildId: "950", parentPeerId: "951" },
  },
};
const otherChatTarget = (channel: Row["channel"]) =>
  channel === "discord" ? `user:${OTHER_CHAT}` : `${channel}:${OTHER_CHAT}`;
const externalDelivery = (
  route: { channel: string; to: string; accountId: string },
  chatType: "direct" | "group" | "channel" = "direct",
) => ({
  kind: "external" as const,
  route: { channel: route.channel, accountId: route.accountId, target: { to: route.to } },
  context: route,
  origin: { provider: route.channel, chatType, accountId: route.accountId },
});

async function runRequesterTurn(
  row: Row,
  arm: "ordinary" | "resumed",
  { signal, onTestFinished }: TestContext,
) {
  const channel = row.channel;
  const { plugin, sender: baseSender, chatId } = requesters[channel];
  const sender: { id: string; aliases?: string[] } = row.tooManyAliases
    ? { ...baseSender, aliases: [SIGNAL_UUID, "x".repeat(65_536)] }
    : baseSender;
  const group = row.fromGroup && channel !== "signal" ? groups[channel] : undefined;
  const otherGroup = otherGroups[channel === "discord" ? channel : "telegram"];
  const chatType = group?.kind ?? "direct";
  const target = {
    agentId: "main",
    sessionKey:
      row.movedRoute || row.sharedGroup || row.otherAccount || row.otherChat || row.fromGroup
        ? "agent:main:main"
        : `agent:main:${channel}:direct:${chatId}`,
    sessionId: `requester-facts-${arm}`,
  };
  const route = { channel, to: group?.to ?? `${channel}:${chatId}`, accountId: ACCOUNT };
  let result:
    | {
        offered?: boolean;
        outcome?: string;
        savedChat?: string;
        savedGroup?: string;
        ran: boolean;
        warn: number;
      }
    | undefined;
  await runEventFixture(`requester-facts-${arm}`, onTestFinished, async (state) => {
    const registry = captureActivePluginRegistrySnapshot();
    onTestFinished(() => restoreActivePluginRegistrySnapshot(registry));
    setActivePluginRegistry(createTestRegistry([{ pluginId: channel, source: "test", plugin }]));
    const config = await configureEventState(state, {
      commands: { ownerAllowFrom: [`${channel}:${sender.id}`] },
      channels: row.channels ?? {},
      tools: {
        profile: "coding",
        codeMode: false,
        toolSearch: false,
        exec: { host: "gateway", mode: "full" },
        ...(row.toolsBySender ? { toolsBySender: row.toolsBySender } : {}),
      },
    });
    await replaceSessionEntry(target, {
      sessionId: target.sessionId,
      updatedAt: Date.now(),
      permissionMode: "full",
      chatType,
      delivery: externalDelivery(
        row.otherGroupStored ? { ...route, to: otherGroup.to } : route,
        chatType,
      ),
    });
    if (row.otherGroupStored) {
      const scope = {
        ...target,
        storePath: resolveSessionStorePathCore(config.session?.store, { agentId: target.agentId }),
      };
      const snapshot = await loadReplySessionInitializationSnapshot(scope);
      const committed = await commitReplySessionInitialization({
        ...scope,
        activeSessionKey: target.sessionKey,
        expectedRevision: snapshot.revision,
        snapshotEntry: snapshot.currentEntry,
        sessionEntry: expectDefined(snapshot.currentEntry, "session entry"),
        routeContext: otherGroup.routeContext,
      });
      expect(committed.ok).toBe(true);
      await applySessionEntryOperation(target, {
        kind: "fields",
        patch: { delivery: externalDelivery(route, chatType) },
      });
    }
    const owner = expectDefined(
      decideChannelOwnerPrincipal(config, {
        channelId: channel,
        accountId: ACCOUNT,
        senderId: sender.id,
      }),
      "channel owner",
    );
    const operatorAuthority = captureChannelOperatorRunAuthority({
      ...owner,
      getRuntimeConfig: () => config,
    });
    const inbound = buildChannelInboundEventContext({
      channel,
      accountId: ACCOUNT,
      messageId: "101",
      from: group?.from ?? route.to,
      sender: { ...sender, name: "Requester" },
      conversation: {
        ...(group ?? { id: chatId }),
        kind: chatType,
        routePeer: { kind: chatType, id: group?.id ?? chatId },
      },
      route: { agentId: "main", accountId: ACCOUNT, routeSessionKey: target.sessionKey },
      reply: { to: route.to },
      message: { rawBody: "Run the report" },
      access: { commands: { authorized: true } },
    });
    bindCommandOwnerAuthority(inbound, {
      channelPrincipal: { channelId: channel, accountId: ACCOUNT, senderId: sender.id },
      operatorAuthority,
      isCurrent: () => true,
    });
    const marker = path.join(state.workspaceDir, `${arm}-exec.txt`);
    const seen: {
      to?: string;
      offered?: boolean;
      outcome?: string;
      savedChat?: string;
      savedGroup?: string;
    } = {};
    const ran = createDeferred();
    runEmbeddedAgentMock.mockReset().mockImplementation(async (params) => {
      seen.to = params.messageTo;
      if (row.sharedGroup || row.otherChat || row.fromGroup) {
        const saved = captureSessionRestartOperatorSource(params.replyOperation);
        seen.savedChat = saved && "conversationId" in saved ? saved.conversationId : undefined;
        seen.savedGroup = saved && "groupId" in saved ? saved.groupId : undefined;
      }
      const { tools, close } = await openEventToolHost(params, `${arm} turn`, {
        includeShellTools: true,
      });
      const exec = tools.find((tool) => tool.name === "exec");
      seen.offered = Boolean(exec);
      seen.outcome = await (
        exec
          ? exec.execute(`${arm}-exec`, { command: `printf ran > '${marker}'` }).then(
              (output) =>
                typeof output.details === "object" &&
                output.details !== null &&
                Reflect.get(output.details, "gated") === true
                  ? "gated"
                  : "ran",
              (error: unknown) => (error instanceof Error ? error.message : String(error)),
            )
          : Promise.resolve("absent")
      ).finally(close);
      ran.resolve();
      return { payloads: [], meta: { durationMs: 1 } };
    });
    const warn = vi.fn();
    if (arm === "ordinary") {
      await getReplyFromConfig(inbound, undefined, config);
    } else {
      await withSessionTurn(target, async (operation) => {
        await expectDefined(operation, "interrupted turn").bindToolAuthoritySnapshotAsync({
          personalToolOwner: {
            operatorAuthority,
            senderId: sender.id,
            requesterOrigin: captureInboundRequesterOrigin(inbound, target.sessionKey),
          },
          fingerprint: () => "requester-facts",
          fingerprintAsync: async () => "requester-facts",
          project: () => "requester-facts",
          projectAsync: async () => "requester-facts",
        });
        await persistRunningSessionsForRestart({ cfg: config });
      });
      if (row.sharedGroup) {
        await applySessionEntryOperation(target, {
          kind: "fields",
          patch: {
            chatType: "group",
            delivery: externalDelivery({ ...route, to: GROUP }, "group"),
          },
        });
      }
      if (row.otherAccount || row.otherChat || row.otherGroup || row.withoutChatId) {
        const saved = expectDefined(
          (await readSessionEntryReadOnlyInWorker(target))?.resumeAfterRestart,
          "restart marker",
        );
        await applySessionEntryOperation(target, {
          kind: "fields",
          patch: {
            ...(row.otherChat ? { chatType: "direct" as const } : {}),
            delivery: externalDelivery(
              {
                ...route,
                ...(row.otherAccount ? { accountId: "work" } : {}),
                ...(row.otherChat ? { to: otherChatTarget(channel) } : {}),
                ...(row.otherGroup ? { to: otherGroup.to } : {}),
              },
              row.otherChat ? "direct" : chatType,
            ),
            resumeAfterRestart: row.withoutChatId
              ? {
                  ...saved,
                  operatorSource: splitChannelRequesterFacts(
                    expectDefined(saved.operatorSource, "requester source"),
                  ).requester,
                }
              : saved,
          },
        });
      }
      if (row.movedRoute) {
        // A live turn's marker also names its run, which its shell calls are saved under.
        const runId = "interrupted-run";
        const saved = expectDefined(
          (await readSessionEntryReadOnlyInWorker(target))?.resumeAfterRestart,
          "restart marker",
        );
        await applySessionEntryOperation(target, {
          kind: "fields",
          patch: {
            activeWriterRunId: runId,
            resumeAfterRestart: {
              ...saved,
              sourceRunId: runId,
              ...(row.crashed ? { operatorSource: undefined } : {}),
            },
            delivery: externalDelivery({
              ...route,
              to: `${channel}:${row.otherChat ? "4444" : OTHER_CHAT}`,
            }),
          },
        });
        await applySessionEntryOperation(target, {
          kind: "shell-call",
          runId,
          call: {
            callId: "interrupted-exec",
            key: shellCallReceipt(runId, "interrupted-exec").key,
          },
          notice: {
            ...route,
            to: row.sharedGroup ? GROUP : row.otherChat ? `${channel}:${OTHER_CHAT}` : route.to,
            replyToId: "101",
            operatorSource: withChannelRequesterFacts(
              expectDefined(
                captureQueuedOperatorRecoverySource(operatorAuthority),
                "requester source",
              ),
              captureInboundRequesterOrigin(inbound, target.sessionKey),
            ),
          },
        });
      }
      await resumeMarkedSessions({
        context: createContext([], () => config),
        signal: new AbortController().signal,
        log: { warn },
      });
    }
    await withinTest(ran.promise, signal);
    const wrote = await fs.readFile(marker, "utf8").then(
      (text) => text === "ran",
      () => false,
    );
    result = { ...seen, ran: wrote, warn: warn.mock.calls.length };
  });
  return expectDefined(result, `${arm} turn result`);
}

// Channel address entries are matched before the sender id entry.
const senderRules = (channel: string, senderId: string, deny?: string) => ({
  [`id:${senderId}`]: {},
  ...(deny ? { [`channel:${channel}:${deny}`]: { deny: ["exec"] } } : {}),
  ...WILDCARD_DENY,
});
// Telegram resolves a private chat's tool policy from the chat id.
const telegramDmDeny = {
  telegram: { direct: { [TELEGRAM_SENDER]: { tools: { deny: ["exec"] } } } },
};

it.for<Row>([
  {
    label: "Signal sender exception only",
    channel: "signal",
    toolsBySender: senderRules("signal", SIGNAL_SENDER),
    outcome: "ran",
  },
  {
    label: "Signal phone-number deny",
    channel: "signal",
    toolsBySender: senderRules("signal", SIGNAL_SENDER, SIGNAL_SENDER),
    outcome: "gated",
  },
  {
    label: "Signal UUID alias deny",
    channel: "signal",
    toolsBySender: senderRules("signal", SIGNAL_SENDER, SIGNAL_UUID),
    outcome: "gated",
  },
  {
    label: "Telegram sender exception only",
    channel: "telegram",
    toolsBySender: senderRules("telegram", TELEGRAM_SENDER),
    outcome: "ran",
  },
  {
    label: "Telegram sender exception and DM deny",
    channel: "telegram",
    channels: telegramDmDeny,
    toolsBySender: senderRules("telegram", TELEGRAM_SENDER),
    outcome: "gated",
  },
  {
    label: "Telegram sender exception and DM deny, saved without a chat",
    channel: "telegram",
    channels: telegramDmDeny,
    toolsBySender: senderRules("telegram", TELEGRAM_SENDER),
    withoutChatId: true,
    outcome: "gated",
  },
  {
    label: "Telegram DM deny only",
    channel: "telegram",
    channels: telegramDmDeny,
    outcome: "gated",
  },
  {
    label: "Telegram sender exception only, resumed on a moved route",
    channel: "telegram",
    toolsBySender: senderRules("telegram", TELEGRAM_SENDER),
    movedRoute: true,
    outcome: "ran",
  },
  {
    label: "Telegram sender exception and DM deny, resumed on a moved route",
    channel: "telegram",
    channels: telegramDmDeny,
    toolsBySender: senderRules("telegram", TELEGRAM_SENDER),
    movedRoute: true,
    outcome: "gated",
  },
  {
    label: "Telegram sender exception and DM deny, resumed after a crash",
    channel: "telegram",
    channels: telegramDmDeny,
    toolsBySender: senderRules("telegram", TELEGRAM_SENDER),
    movedRoute: true,
    crashed: true,
    outcome: "gated",
  },
])(
  "applies the same tool policy to a turn resumed after a restart: $label",
  async (row, context) => {
    const results = {
      ordinary: await runRequesterTurn(row, "ordinary", context),
      resumed: await runRequesterTurn(row, "resumed", context),
    };
    const expected = {
      // Both arms reply to the requester's chat, not where the shared session moved to.
      to: `${row.channel}:${requesters[row.channel].chatId}`,
      offered: true,
      outcome: row.outcome,
      ran: row.outcome === "ran",
      warn: 0,
    };
    expect(results).toEqual({ ordinary: expected, resumed: expected });
  },
);

const groupDeny = { groups: { "-100500": { tools: { deny: ["exec"] } } } };
const dmDeny = { direct: { [TELEGRAM_SENDER]: { tools: { deny: ["exec"] } } } };
it.for<Row>([
  {
    label: "denied by the group only",
    channel: "telegram",
    channels: { telegram: groupDeny },
    outcome: "gated",
  },
  {
    label: "denied by the direct chat only",
    channel: "telegram",
    channels: { telegram: dmDeny },
    outcome: "gated",
  },
  {
    label: "denied by the group only, on a saved shell route",
    channel: "telegram",
    channels: { telegram: groupDeny },
    movedRoute: true,
    outcome: "gated",
  },
  { label: "allowed by both", channel: "telegram", outcome: "ran" },
  {
    label: "allowed by both, in the direct chat by the sender's own entry",
    channel: "telegram",
    channels: {
      telegram: {
        direct: {
          [TELEGRAM_SENDER]: {
            toolsBySender: { [`id:${TELEGRAM_SENDER}`]: {}, "*": { deny: ["exec"] } },
          },
        },
      },
    },
    outcome: "ran",
  },
])(
  "applies both chats' tool rules to a direct turn resumed in a group that shares its session: $label",
  async (row, context) => {
    expect(await runRequesterTurn({ ...row, sharedGroup: true }, "resumed", context)).toEqual({
      to: GROUP,
      offered: true,
      outcome: row.outcome,
      ran: row.outcome === "ran",
      warn: 0,
      savedChat: TELEGRAM_SENDER,
    });
  },
);

const otherChatDeny = { direct: { [OTHER_CHAT]: { tools: { deny: ["exec"] } } } };
it.for<Row>([
  {
    label: "denied by the receiving chat only",
    channel: "telegram",
    channels: { telegram: otherChatDeny },
    outcome: "gated",
  },
  {
    label: "denied by the receiving chat only, on a saved shell route",
    channel: "telegram",
    channels: { telegram: otherChatDeny },
    movedRoute: true,
    outcome: "gated",
  },
  {
    label: "denied by the original chat only, on a saved shell route",
    channel: "telegram",
    channels: { telegram: dmDeny },
    movedRoute: true,
    outcome: "gated",
  },
  {
    label: "denied by the receiving chat only, saved without a chat",
    channel: "telegram",
    channels: { telegram: otherChatDeny },
    withoutChatId: true,
    outcome: "gated",
  },
  {
    label: "denied by the original chat only",
    channel: "telegram",
    channels: { telegram: dmDeny },
    outcome: "gated",
  },
  { label: "allowed by both", channel: "telegram", outcome: "ran" },
  {
    label: "denied by the receiving chat only, on another account",
    channel: "telegram",
    channels: { telegram: { accounts: { default: {}, work: otherChatDeny } } },
    otherAccount: true,
    outcome: "gated",
  },
  {
    label: "denied by the original chat only, on another account",
    channel: "telegram",
    channels: { telegram: { accounts: { default: dmDeny, work: {} } } },
    otherAccount: true,
    outcome: "gated",
  },
])(
  "applies both chats' tool rules to a direct turn resumed in another direct chat: $label",
  async (row, context) => {
    expect(await runRequesterTurn({ ...row, otherChat: true }, "resumed", context)).toEqual({
      to: `telegram:${OTHER_CHAT}`,
      offered: true,
      outcome: row.outcome,
      ran: row.outcome === "ran",
      warn: 0,
      savedChat: row.withoutChatId ? undefined : TELEGRAM_SENDER,
    });
  },
);

const groupSenderRules = (toolsBySender: Record<string, { deny?: string[] }>) => ({
  telegram: { groups: { "-100500": { toolsBySender } } },
});
const otherGroupDeny = { groups: { "-100600": { tools: { deny: ["exec"] } } } };
const denyExec = { tools: { deny: ["exec"] } };
const discordServer = { guilds: { "900": denyExec, "*": {} } };
it.for<Row>([
  {
    label: "group denies, resumed in a direct chat",
    channel: "telegram",
    channels: { telegram: groupDeny },
    otherChat: true,
    outcome: "gated",
  },
  {
    label: "group denies this sender, resumed in a direct chat",
    channel: "telegram",
    channels: groupSenderRules({ [`id:${TELEGRAM_SENDER}`]: { deny: ["exec"] }, "*": {} }),
    otherChat: true,
    outcome: "gated",
  },
  {
    label: "group allows only this sender, resumed in a direct chat",
    channel: "telegram",
    channels: groupSenderRules({ [`id:${TELEGRAM_SENDER}`]: {}, "*": { deny: ["exec"] } }),
    otherChat: true,
    outcome: "ran",
  },
  {
    label: "direct chat denies, resumed there from a group",
    channel: "telegram",
    channels: { telegram: otherChatDeny },
    otherChat: true,
    outcome: "gated",
  },
  {
    label: "group denies, resumed after a crash in a direct chat",
    channel: "telegram",
    channels: { telegram: groupDeny },
    otherChat: true,
    movedRoute: true,
    crashed: true,
    outcome: "gated",
  },
  {
    label: "group denies, resumed in another group",
    channel: "telegram",
    channels: { telegram: groupDeny },
    otherGroup: true,
    outcome: "gated",
  },
  {
    label: "other group denies, resumed there from a group",
    channel: "telegram",
    channels: { telegram: otherGroupDeny },
    otherGroup: true,
    outcome: "gated",
  },
  {
    label: "group denies, resumed on another account",
    channel: "telegram",
    channels: { telegram: { accounts: { default: groupDeny, work: {} } } },
    otherAccount: true,
    outcome: "gated",
  },
  {
    label: "other account denies, resumed there from a group",
    channel: "telegram",
    channels: { telegram: { accounts: { default: {}, work: groupDeny } } },
    otherAccount: true,
    outcome: "gated",
  },
  {
    label: "thread's parent channel denies, resumed in a DM",
    channel: "discord",
    channels: { discord: { guilds: { "900": { channels: { "901": denyExec } } } } },
    otherChat: true,
    outcome: "gated",
  },
  {
    label: "Discord server denies, resumed on another account",
    channel: "discord",
    channels: { discord: { accounts: { default: discordServer, work: {} } } },
    otherAccount: true,
    outcome: "gated",
  },
  {
    label: "receiving thread's parent channel denies on its own Discord server",
    channel: "discord",
    channels: { discord: { guilds: { "950": { channels: { "951": denyExec } } } } },
    otherGroup: true,
    otherGroupStored: true,
    outcome: "gated",
  },
  {
    label: "only an unrelated Discord server denies",
    channel: "discord",
    channels: { discord: { guilds: { "960": denyExec } } },
    otherGroup: true,
    otherGroupStored: true,
    outcome: "ran",
  },
  {
    label: "receiving Discord server denies, but nothing stored names it",
    channel: "discord",
    channels: { discord: { guilds: { "950": denyExec, "*": {} } } },
    otherGroup: true,
    outcome: "gated",
  },
])(
  "keeps the original group's tool rules when a turn resumes elsewhere: $label",
  async (row, context) => {
    const { channel } = row;
    expect(await runRequesterTurn({ ...row, fromGroup: true }, "resumed", context)).toEqual({
      to: row.otherChat
        ? otherChatTarget(channel)
        : row.otherGroup
          ? otherGroups[channel === "discord" ? channel : "telegram"].to
          : groups[channel === "discord" ? channel : "telegram"].to,
      offered: true,
      outcome: row.outcome,
      ran: row.outcome === "ran",
      warn: 0,
      savedGroup: channel === "discord" ? "902" : "-100500",
    });
  },
);

it.for<Row>([
  {
    label: "the group denies",
    channel: "telegram",
    channels: { telegram: groupDeny },
    outcome: "gated",
  },
  {
    label: "the group allows only this sender",
    channel: "telegram",
    channels: groupSenderRules({ [`id:${TELEGRAM_SENDER}`]: {}, "*": { deny: ["exec"] } }),
    outcome: "ran",
  },
  {
    label: "the thread's Discord server denies",
    channel: "discord",
    channels: { discord: discordServer },
    outcome: "gated",
  },
])("applies a group's own rules to a turn resumed there: $label", async (row, context) => {
  const result = await runRequesterTurn({ ...row, fromGroup: true }, "resumed", context);
  expect(result).toMatchObject({
    to: groups[row.channel === "discord" ? row.channel : "telegram"].to,
    outcome: row.outcome,
    ran: row.outcome === "ran",
    warn: 0,
  });
});

it.for<Row>([
  {
    label: "one alias is denied",
    channel: "signal",
    toolsBySender: senderRules("signal", SIGNAL_SENDER, SIGNAL_UUID),
    outcome: "gated",
  },
  {
    label: "no rule could name an alias",
    channel: "signal",
    toolsBySender: senderRules("signal", SIGNAL_SENDER),
    outcome: "ran",
  },
])("resumes a turn whose sender has too many aliases to save: $label", async (row, context) => {
  expect(
    await runRequesterTurn({ ...row, tooManyAliases: true }, "resumed", context),
  ).toMatchObject({ offered: true, outcome: row.outcome, ran: row.outcome === "ran", warn: 0 });
});

const signalAccounts = { signal: { accounts: { default: {}, work: {} } } };
const signalDeny = (address: string) => ({
  [`channel:signal:${address}`]: { deny: ["exec"] },
});
it.for<Row>([
  {
    label: "denied by the saved sender's alias",
    channel: "signal",
    toolsBySender: signalDeny(SIGNAL_UUID),
    outcome: "gated",
  },
  {
    label: "denied by the saved sender, without a saved chat",
    channel: "signal",
    toolsBySender: signalDeny(SIGNAL_SENDER),
    withoutChatId: true,
    outcome: "gated",
  },
  {
    label: "denied for unknown senders on the other account",
    channel: "signal",
    toolsBySender: senderRules("signal", SIGNAL_SENDER),
    outcome: "gated",
  },
  {
    label: "denied for somebody else only",
    channel: "signal",
    toolsBySender: signalDeny("+15550000000"),
    outcome: "ran",
  },
])(
  "applies the saved sender's tool rules to a direct turn resumed on another account: $label",
  async (row, context) => {
    expect(
      await runRequesterTurn(
        { ...row, channels: signalAccounts, otherAccount: true },
        "resumed",
        context,
      ),
    ).toEqual({
      to: `signal:${SIGNAL_SENDER}`,
      offered: true,
      outcome: row.outcome,
      ran: row.outcome === "ran",
      warn: 0,
    });
  },
);
