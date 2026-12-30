import "../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi, type TestContext } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { runEmbeddedAgent } from "../agents/embedded-agent.js";
import { bindCommandOwnerAuthority } from "../auto-reply/command-owner-authority.js";
import { getReplyFromConfig } from "../auto-reply/reply/get-reply.js";
import { finalizeInboundContext } from "../auto-reply/reply/inbound-context.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "../auto-reply/reply/session-event-handoff.js";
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
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { TEST_SCHEDULED_TURN } from "../cron/scheduled-occurrence.test-support.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { getSessionControllerEntryForOperation } from "../sessions/session-controller.identity.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../test-utils/channel-plugins.js";
import { decideChannelOwnerPrincipal } from "./operator-admission.js";
import { captureChannelOperatorRunAuthority } from "./operator-run-authority.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { captureSessionRestartSource } from "./session-restart-requester-source.js";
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

// What each channel's inbound context reports for a direct message from the requester.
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
  // The Gateway crashed, so only that exec call's saved notice knows the requester.
  crashed?: true;
  probe?: "write";
  // The turn starts a background command, whose result comes in without another restart.
  background?: true;
  // A group shares the direct session and took over its route, so the turn resumes in the group.
  sharedGroup?: true;
  // That group is reached through another of the channel's accounts.
  otherAccount?: true;
  // The interrupted turn came from that group, and the direct chat took over the route.
  fromGroup?: true;
  // The shared session's route moved to this chat, so the turn resumes there.
  elsewhere?: {
    to: string;
    chatType: "direct" | "group" | "channel";
    accountId?: string;
    // The message that moved the route also stored that chat's server and parent channel.
    routeContext?: { peerId: string; guildId?: string; parentPeerId?: string };
  };
  // The interrupted turn also answered an earlier message, sent under these other details.
  earlier?: { senderName?: string; senderUsername?: string };
  outcome: "ran" | "gated";
};

const GROUP = "telegram:-100500";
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
const externalDelivery = (
  route: { channel: string; to: string; accountId: string },
  chatType: "direct" | "group" | "channel" = "direct",
) => ({
  kind: "external" as const,
  route: { channel: route.channel, accountId: route.accountId, target: { to: route.to } },
  context: route,
  origin: { provider: route.channel, chatType, accountId: route.accountId },
});

// Runs the requester's direct message once as an ordinary turn, or interrupts it with a real
// shutdown capture and resumes it through startup, then reports whether its exec call ran.
async function runRequesterTurn(
  row: Row,
  arm: "ordinary" | "resumed",
  { signal, onTestFinished }: TestContext,
) {
  const channel = row.channel;
  const { plugin, sender, chatId } = requesters[channel];
  const target = {
    agentId: "main",
    sessionKey:
      row.movedRoute || row.sharedGroup || row.elsewhere
        ? "agent:main:main"
        : `agent:main:${channel}:direct:${chatId}`,
    sessionId: `requester-facts-${arm}`,
  };
  const direct = { channel, to: `${channel}:${chatId}`, accountId: ACCOUNT };
  const group = row.fromGroup && channel !== "signal" ? groups[channel] : undefined;
  const route = { ...direct, to: group?.to ?? direct.to };
  const chatType = group?.kind ?? "direct";
  const { elsewhere } = row;
  const moved = elsewhere
    ? {
        chatType: elsewhere.chatType,
        delivery: externalDelivery(
          { channel, to: elsewhere.to, accountId: elsewhere.accountId ?? ACCOUNT },
          elsewhere.chatType,
        ),
      }
    : row.fromGroup
      ? ({ chatType: "direct", delivery: externalDelivery(direct) } as const)
      : ({
          chatType: "group",
          delivery: externalDelivery(
            { ...route, to: GROUP, ...(row.otherAccount && { accountId: "second" }) },
            "group",
          ),
        } as const);
  let result:
    | {
        to?: string;
        offered?: boolean;
        outcome?: string;
        savedChat?: string | null;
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
      delivery: externalDelivery(route, chatType),
    });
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
    const seen: { to?: string; offered?: boolean; outcome?: string; savedChat?: string | null } =
      {};
    const ran = createDeferred();
    const context = createContext([], () => config);
    let interrupting = arm === "resumed";
    let starting = Boolean(row.background);
    runEmbeddedAgentMock.mockReset().mockImplementation(async (params) => {
      if (interrupting) {
        interrupting = false;
        const operation = expectDefined(params.replyOperation, "interrupted turn");
        if (row.earlier) {
          const claim = expectDefined(
            getSessionControllerEntryForOperation(operation).mailbox?.claim,
            "interrupted claim",
          );
          const latest = expectDefined(claim.sources[0], "latest message");
          const requesterOrigin = {
            ...expectDefined(latest.run.requesterOrigin, "latest sender"),
            ...row.earlier,
          };
          claim.sources = [{ ...latest, run: { ...latest.run, requesterOrigin } }, latest];
        }
        await persistRunningSessionsForRestart({ cfg: config });
        operation.abortForRestart();
        operation.abortSignal.throwIfAborted();
      }
      if (starting) {
        starting = false;
        const { tools, close } = await openEventToolHost(params, "background turn", {
          includeShellTools: true,
        });
        const exec = expectDefined(
          tools.find((tool) => tool.name === "exec"),
          "exec tool",
        );
        await withPluginRuntimeGatewayContextResolver(
          () => context,
          () => exec.execute("background-exec", { command: "echo built", background: true }),
        ).finally(close);
        return { payloads: [], meta: { durationMs: 1 } };
      }
      seen.to = params.messageTo;
      if (row.sharedGroup) {
        // What another restart would save for this turn.
        seen.savedChat = captureSessionRestartSource(
          params.replyOperation,
        )?.sourcePolicy?.sender?.conversationId;
      }
      const { tools, close } = await openEventToolHost(params, `${arm} turn`, {
        includeShellTools: true,
      });
      const probe = tools.find((tool) => tool.name === (row.probe ?? "exec"));
      const args = row.probe
        ? { path: marker, content: "ran" }
        : { command: `printf ran > '${marker}'` };
      seen.offered = Boolean(probe);
      seen.outcome = await (
        probe
          ? probe.execute(`${arm}-probe`, args).then(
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
      await getReplyFromConfig(inbound, undefined, config);
      if (row.sharedGroup || elsewhere) {
        await applySessionEntryOperation(target, {
          kind: "fields",
          patch: moved,
        });
      }
      if (elsewhere?.routeContext) {
        const scope = {
          ...target,
          storePath: resolveSessionStorePathCore(config.session?.store, {
            agentId: target.agentId,
          }),
        };
        const snapshot = await loadReplySessionInitializationSnapshot(scope);
        const committed = await commitReplySessionInitialization({
          ...scope,
          activeSessionKey: target.sessionKey,
          expectedRevision: snapshot.revision,
          snapshotEntry: snapshot.currentEntry,
          sessionEntry: expectDefined(snapshot.currentEntry, "session entry"),
          routeContext: elsewhere.routeContext,
        });
        expect(committed.ok).toBe(true);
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
              ...(row.crashed && { operatorSource: undefined, sourcePolicy: undefined }),
            },
            delivery: externalDelivery({ ...route, to: `${channel}:3333` }),
          },
        });
        // What the exec tool saves for a call it started: the chat, and who the turn ran for.
        await applySessionEntryOperation(target, {
          kind: "shell-call",
          runId,
          call: {
            callId: "interrupted-exec",
            key: shellCallReceipt(runId, "interrupted-exec").key,
          },
          notice: {
            ...route,
            replyToId: "101",
            operatorSource: captureQueuedOperatorRecoverySource(operatorAuthority),
            sourcePolicy: saved.sourcePolicy,
          },
        });
      }
      await resumeMarkedSessions({
        context,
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

// A sender's exception to a wildcard deny, and optionally a deny for one of the sender's channel
// addresses, which is matched before the sender id entry.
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
    label: "exception for a sender's name, result of a background command",
    channel: "telegram",
    toolsBySender: { "name:Requester": {}, ...WILDCARD_DENY },
    background: true,
    outcome: "ran",
  },
  {
    label: "deny for a sender's name, changed since their earlier message",
    channel: "telegram",
    toolsBySender: { "name:Requester": { deny: ["exec"] } },
    earlier: { senderName: "Former name" },
    outcome: "gated",
  },
  {
    label: "exception for a sender's name, changed since their earlier message",
    channel: "telegram",
    toolsBySender: { "name:Requester": {}, ...WILDCARD_DENY },
    earlier: { senderName: "Former name" },
    outcome: "ran",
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
    };
    expect(results).toEqual({
      ordinary: { ...expected, warn: 0 },
      // The first turn's own reply has no Telegram account to go out through.
      resumed: { ...expected, warn: row.background ? 1 : 0 },
    });
  },
);

const groupDeny = { groups: { "-100500": { tools: { deny: ["exec"] } } } };
const groupDenyWrite = { groups: { "-100500": { tools: { deny: ["write"] } } } };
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
    label: "denied by the direct chat only, in a group of another account",
    channel: "telegram",
    channels: { telegram: dmDeny },
    otherAccount: true,
    outcome: "gated",
  },
  {
    label: "denied by name only, in a group of another account",
    channel: "telegram",
    toolsBySender: { "name:Requester": { deny: ["exec"] } },
    otherAccount: true,
    outcome: "gated",
  },
  {
    label: "allowed by both, in a group of another account",
    channel: "telegram",
    otherAccount: true,
    outcome: "ran",
  },
  {
    label: "denied by a username that only the earlier message had",
    channel: "telegram",
    toolsBySender: { "username:requester": { deny: ["exec"] } },
    earlier: { senderUsername: "requester" },
    outcome: "gated",
  },
  { label: "allowed by both", channel: "telegram", outcome: "ran" },
  {
    label: "allowed by name, in the result of a command the resumed turn started",
    channel: "telegram",
    toolsBySender: { "name:Requester": {}, ...WILDCARD_DENY },
    background: true,
    outcome: "ran",
  },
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
      // The first turn's own reply has no Telegram account to go out through.
      warn: row.background ? 1 : 0,
      savedChat: TELEGRAM_SENDER,
    });
  },
);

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
  { label: "allowed by both", channel: "telegram", outcome: "ran" },
  {
    label: "denied by the group only, in the result of a command the resumed turn started",
    channel: "telegram",
    channels: { telegram: groupDenyWrite },
    probe: "write",
    background: true,
    outcome: "gated",
  },
  {
    label: "allowed by both, in the result of a command the resumed turn started",
    channel: "telegram",
    background: true,
    outcome: "ran",
  },
])(
  "applies both chats' tool rules to a group turn resumed in the direct chat that shares its session: $label",
  async (row, context) => {
    const group = { ...row, sharedGroup: true, fromGroup: true } as const;
    const ordinary = await runRequesterTurn(
      { ...group, background: undefined },
      "ordinary",
      context,
    );
    const resumed = await runRequesterTurn(group, "resumed", context);
    const groupAllows = row.channels?.telegram === dmDeny || row.outcome === "ran";
    expect([ordinary, resumed].map(({ to, ran }) => ({ to, ran }))).toEqual([
      { to: GROUP, ran: groupAllows },
      { to: `telegram:${TELEGRAM_SENDER}`, ran: row.outcome === "ran" },
    ]);
  },
);

const denyExec = { tools: { deny: ["exec"] } };
const discordServer = { guilds: { "900": denyExec, "*": {} } };
const otherDirectChat = { to: "telegram:3333", chatType: "direct" } as const;
const otherGroup = { to: "telegram:-100600", chatType: "group" } as const;
const otherThread = {
  to: "channel:952",
  chatType: "channel",
  routeContext: { peerId: "952", guildId: "950", parentPeerId: "951" },
} as const;
const groupSenderRules = (toolsBySender: Record<string, { deny?: string[] }>) => ({
  telegram: { groups: { "-100500": { toolsBySender } } },
});
it.for<Row>([
  {
    label: "a direct chat denies, resumed in another direct chat",
    channel: "telegram",
    channels: { telegram: dmDeny },
    elsewhere: otherDirectChat,
    outcome: "gated",
  },
  {
    label: "another direct chat denies, resumed there",
    channel: "telegram",
    channels: { telegram: { direct: { "3333": denyExec } } },
    elsewhere: otherDirectChat,
    outcome: "gated",
  },
  {
    label: "neither direct chat denies",
    channel: "telegram",
    elsewhere: otherDirectChat,
    outcome: "ran",
  },
  {
    label: "a direct chat denies, resumed in another one on another account",
    channel: "telegram",
    channels: { telegram: { accounts: { default: dmDeny, work: {} } } },
    elsewhere: { ...otherDirectChat, accountId: "work" },
    outcome: "gated",
  },
  {
    label: "another account's direct chat denies, resumed there",
    channel: "telegram",
    channels: {
      telegram: { accounts: { default: {}, work: { direct: { "3333": denyExec } } } },
    },
    elsewhere: { ...otherDirectChat, accountId: "work" },
    outcome: "gated",
  },
  {
    label: "a group denies, resumed in another person's direct chat",
    channel: "telegram",
    channels: { telegram: groupDeny },
    fromGroup: true,
    elsewhere: otherDirectChat,
    outcome: "gated",
  },
  {
    label: "a group denies this sender, resumed in a direct chat",
    channel: "telegram",
    channels: groupSenderRules({ [`id:${TELEGRAM_SENDER}`]: { deny: ["exec"] }, "*": {} }),
    fromGroup: true,
    elsewhere: otherDirectChat,
    outcome: "gated",
  },
  {
    label: "a group allows only this sender, resumed in a direct chat",
    channel: "telegram",
    channels: groupSenderRules({ [`id:${TELEGRAM_SENDER}`]: {}, "*": { deny: ["exec"] } }),
    fromGroup: true,
    elsewhere: otherDirectChat,
    outcome: "ran",
  },
  {
    label: "a group denies, resumed in another group",
    channel: "telegram",
    channels: { telegram: groupDeny },
    fromGroup: true,
    elsewhere: otherGroup,
    outcome: "gated",
  },
  {
    label: "another group denies, resumed there",
    channel: "telegram",
    channels: { telegram: { groups: { "-100600": denyExec } } },
    fromGroup: true,
    elsewhere: otherGroup,
    outcome: "gated",
  },
  {
    label: "a group denies, resumed on another account",
    channel: "telegram",
    channels: { telegram: { accounts: { default: groupDeny, work: {} } } },
    fromGroup: true,
    elsewhere: { to: GROUP, chatType: "group", accountId: "work" },
    outcome: "gated",
  },
  {
    label: "another account's group denies, resumed there",
    channel: "telegram",
    channels: { telegram: { accounts: { default: {}, work: groupDeny } } },
    fromGroup: true,
    elsewhere: { to: GROUP, chatType: "group", accountId: "work" },
    outcome: "gated",
  },
  {
    label: "a thread's parent channel denies, resumed in a direct chat",
    channel: "discord",
    channels: { discord: { guilds: { "900": { channels: { "901": denyExec } } } } },
    fromGroup: true,
    elsewhere: { to: "user:3333", chatType: "direct" },
    outcome: "gated",
  },
  {
    label: "a thread's server denies, resumed on another account",
    channel: "discord",
    channels: { discord: { accounts: { default: discordServer, work: {} } } },
    fromGroup: true,
    elsewhere: { to: "channel:902", chatType: "channel", accountId: "work" },
    outcome: "gated",
  },
  {
    label: "another thread's parent channel denies, resumed there",
    channel: "discord",
    channels: { discord: { guilds: { "950": { channels: { "951": denyExec } } } } },
    fromGroup: true,
    elsewhere: otherThread,
    outcome: "gated",
  },
  {
    label: "only an unrelated server denies, resumed in another thread",
    channel: "discord",
    channels: { discord: { guilds: { "960": denyExec } } },
    fromGroup: true,
    elsewhere: otherThread,
    outcome: "ran",
  },
  {
    label: "the sender's alias is denied, resumed on another account",
    channel: "signal",
    channels: { signal: { accounts: { default: {}, work: {} } } },
    toolsBySender: { [`channel:signal:${SIGNAL_UUID}`]: { deny: ["exec"] } },
    elsewhere: { to: `signal:${SIGNAL_SENDER}`, chatType: "direct", accountId: "work" },
    outcome: "gated",
  },
  {
    label: "somebody else is denied, resumed on another account",
    channel: "signal",
    channels: { signal: { accounts: { default: {}, work: {} } } },
    toolsBySender: { "channel:signal:+15550000000": { deny: ["exec"] } },
    elsewhere: { to: `signal:${SIGNAL_SENDER}`, chatType: "direct", accountId: "work" },
    outcome: "ran",
  },
])("keeps both chats' tool rules when a turn resumes elsewhere: $label", async (row, context) => {
  expect(await runRequesterTurn(row, "resumed", context)).toMatchObject({
    to: row.elsewhere?.to,
    offered: true,
    outcome: row.outcome,
    ran: row.outcome === "ran",
    warn: 0,
  });
});

it.for(["the Control UI", "an automation", "a visible subagent"])(
  "keeps the tools for the result of a command started from %s when no chat rule applies",
  async (origin, { signal, onTestFinished }) => {
    await runEventFixture("command-origin", onTestFinished, async (state) => {
      const registry = captureActivePluginRegistrySnapshot();
      onTestFinished(() => restoreActivePluginRegistrySnapshot(registry));
      const { plugin } = requesters.telegram;
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: "telegram", source: "test", plugin }]),
      );
      const config = await configureEventState(state, {
        channels: { telegram: groupDeny },
        tools: {
          profile: "coding",
          codeMode: false,
          toolSearch: false,
          exec: { host: "gateway", mode: "full" },
        },
      });
      const scope = {
        agentId: "main",
        sessionKey: "agent:main:dashboard:command-origin",
      };
      await replaceSessionEntry(scope, {
        sessionId: "command-origin",
        updatedAt: Date.now(),
        permissionMode: "full",
        ...(origin === "a visible subagent"
          ? { spawnedBy: "agent:main:main", spawnDepth: 1, createdVia: "spawn" }
          : {}),
      });
      const context = createContext([], () => config);
      const turns: string[][] = [];
      const finished = createDeferred();
      runEmbeddedAgentMock.mockReset().mockImplementation(async (params) => {
        const { tools, close } = await openEventToolHost(params, "command origin", {
          includeOpenClawTools: true,
          includeShellTools: true,
        });
        turns.push(tools.map((tool) => tool.name).toSorted());
        if (turns.length === 1) {
          const exec = expectDefined(
            tools.find((tool) => tool.name === "exec"),
            "exec tool",
          );
          await withPluginRuntimeGatewayContextResolver(
            () => context,
            () => exec.execute("background-exec", { command: "echo built", background: true }),
          ).finally(close);
        } else {
          close();
          finished.resolve();
        }
        return { payloads: [{ text: "NO_REPLY" }], meta: { durationMs: 1 } };
      });
      if (origin === "an automation") {
        const receipt = enqueueSessionEventForHost("Run the build", {
          ...scope,
          source: "cron",
          contextKey: "cron:command-origin",
          expectedTarget: await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey),
          abortSignal: signal,
          deliver: false,
          scheduledAutomation: {
            ...TEST_SCHEDULED_TURN,
            job: makeCronJob({ sessionTarget: `session:${scope.sessionKey}` }),
            assertCurrent() {},
          },
        });
        await withinTest(receipt.settled, signal);
      } else {
        await getReplyFromConfig(
          finalizeInboundContext({
            Body: "Run the build",
            Provider: "webchat",
            Surface: "webchat",
            OriginatingChannel: "webchat",
            OriginatingTo: scope.sessionKey,
            ChatType: "direct",
            SessionKey: scope.sessionKey,
            CommandAuthorized: true,
          }),
          undefined,
          config,
        );
      }
      await withinTest(finished.promise, signal);
      const [started = [], result = []] = turns;
      expect(result).toEqual(expect.arrayContaining(["exec", "process", "read", "write"]));
      expect(result.filter((name) => !started.includes(name))).toEqual([]);
      expect(started.filter((name) => name !== "message" && !result.includes(name))).toEqual([
        "automations",
        "conversations_list",
        "conversations_send",
        "conversations_turn",
        "gateway",
        "plugins",
        "portal",
        "screen",
        "terminal",
      ]);
    });
  },
);
