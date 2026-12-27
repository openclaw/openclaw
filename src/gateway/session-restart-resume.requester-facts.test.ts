import "../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi, type TestContext } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { runEmbeddedAgent } from "../agents/embedded-agent.js";
import { bindCommandOwnerAuthority } from "../auto-reply/command-owner-authority.js";
import { getReplyFromConfig } from "../auto-reply/reply/get-reply.js";
import {
  configureEventState,
  openEventToolHost,
  runEventFixture,
} from "../auto-reply/reply/session-event.test-support.js";
import { buildChannelInboundEventContext } from "../channels/inbound-event/context.js";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { applySessionEntryOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { shellCallReceipt } from "../config/sessions/transcript-shell-receipt.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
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
  // The turn starts a background command, whose result comes in without another restart.
  background?: true;
  // A group shares the direct session and took over its route, so the turn resumes in the group.
  sharedGroup?: true;
  // That group is reached through another of the channel's accounts.
  otherAccount?: true;
  // The interrupted turn also answered an earlier message, sent under these other details.
  earlier?: { senderName?: string; senderUsername?: string };
  outcome: "ran" | "gated";
};

const GROUP = "telegram:-100500";
const externalDelivery = (
  route: { channel: string; to: string; accountId: string },
  chatType: "direct" | "group" = "direct",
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
      row.movedRoute || row.sharedGroup
        ? "agent:main:main"
        : `agent:main:${channel}:direct:${chatId}`,
    sessionId: `requester-facts-${arm}`,
  };
  const route = { channel, to: `${channel}:${chatId}`, accountId: ACCOUNT };
  let result:
    | { offered?: boolean; outcome?: string; savedChat?: string | null; ran: boolean; warn: number }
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
      chatType: "direct",
      delivery: externalDelivery(route),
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
      from: route.to,
      sender: { ...sender, name: "Requester" },
      conversation: { kind: "direct", id: chatId, routePeer: { kind: "direct", id: chatId } },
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
      await getReplyFromConfig(inbound, undefined, config);
      if (row.sharedGroup) {
        await applySessionEntryOperation(target, {
          kind: "fields",
          patch: {
            chatType: "group",
            delivery: externalDelivery(
              { ...route, to: GROUP, ...(row.otherAccount && { accountId: "second" }) },
              "group",
            ),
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
