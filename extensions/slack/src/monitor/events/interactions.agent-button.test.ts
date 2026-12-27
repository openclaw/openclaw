import type { App } from "@slack/bolt";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  clearPluginInteractiveHandlers,
  registerPluginInteractiveHandler,
} from "openclaw/plugin-sdk/plugin-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, expect, it, vi } from "vitest";
import { installSlackTestRuntime } from "../../test-runtime.test-support.js";
import { createSlackMessageHandler } from "../message-handler.js";
import { createSlackSessionStoreFixture } from "../message-handler/prepare.test-helpers.js";
import type { PreparedSlackMessage } from "../message-handler/types.js";
import { createMonitorTestContext } from "../monitor-context.test-support.js";
import type { SlackBlockActionHandlerArgs } from "./interactions.block-actions.context.js";
import { registerSlackInteractionEvents } from "./interactions.js";

const dispatched = vi.hoisted(() =>
  vi.fn(async (prepared: PreparedSlackMessage) => {
    await prepared.turnAdoptionLifecycle?.onAdopted();
  }),
);
vi.mock("../message-handler/pipeline.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../message-handler/pipeline.runtime.js")>()),
  dispatchPreparedSlackMessage: dispatched,
}));
vi.mock("openclaw/plugin-sdk/system-event-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/system-event-runtime")>()),
  enqueueRoutedSystemEvent: vi.fn(),
}));

const store = createSlackSessionStoreFixture("slack-agent-button-");
const OWNER = "U0OWNER";
const AGENT_BUTTON = { action_id: "openclaw:callback_button:1:1", value: "::pick:a" };
const PLUGIN_BUTTON = { action_id: "openclaw:callback_button:1:1", value: "::probe:go" };
afterEach(() => {
  clearPluginInteractiveHandlers();
  clearRuntimeConfigSnapshot();
  dispatched.mockClear();
});

let tapId = 0;
function registerProbePlugin() {
  const handler = vi.fn(async () => ({ handled: true }));
  registerPluginInteractiveHandler("probe", { channel: "slack", namespace: "probe", handler });
  return handler;
}
function setup({
  debounceMs = 0,
  agentView = false,
  channelLookupFails = false,
  groupPolicy = "open" as "open" | "allowlist",
} = {}) {
  const lookup = {
    fails: channelLookupFails,
    category: "rate_limited" as "rate_limited" | "permission" | "not_found" | "other",
  };
  const cfg: OpenClawConfig = {
    session: { store: store.makeTmpStorePath().storePath },
    messages: { inbound: { debounceMs } },
    channels: {
      slack: {
        enabled: true,
        groupPolicy,
        channels: {
          "#c0named": {},
          C0OPEN: { requireMention: true },
          C0OWNERS: { users: [OWNER] },
          C0THREADS: { replyToMode: "all" },
        },
      },
    },
  };
  setRuntimeConfigSnapshot(cfg, cfg);
  let handler: ((args: SlackBlockActionHandlerArgs) => Promise<void>) | undefined;
  const respond = vi.fn(async () => {});
  const app = {
    action: (_: unknown, listener: typeof handler) => {
      handler = listener;
    },
    shortcut: () => {},
    view: () => {},
    client: {
      chat: { update: vi.fn(async () => ({ ok: true })) },
      reactions: { add: vi.fn(async () => ({ ok: true })) },
      conversations: { replies: vi.fn(async () => ({ messages: [] })) },
    },
  } as unknown as App;
  const runtime = installSlackTestRuntime({
    channel: { inbound: { buildContext: buildChannelInboundEventContext } },
  });
  const ctx = createMonitorTestContext({
    cfg,
    app,
    channelRuntime: runtime.channel,
    allowFrom: [OWNER],
    allowNameMatching: true,
    groupPolicy,
    channelsConfig: cfg.channels?.slack?.channels,
  });
  ctx.readRuntimeContext = async () => ctx;
  ctx.isRuntimePolicyCurrent = () => true;
  ctx.resolveUserName = async (id) => ({ name: `name-${id}` });
  ctx.resolveChannelName = async (id) =>
    lookup.fails
      ? { lookupFailureCategory: lookup.category }
      : { name: id.toLowerCase(), type: "channel" };
  ctx.isSlackAgentView = async () => agentView;
  const account = new AbortController();
  registerSlackInteractionEvents({
    ctx,
    handleSlackMessage: createSlackMessageHandler({ ctx, abortSignal: account.signal }),
  });
  const actionTs = `1700000000.${String(++tapId).padStart(6, "0")}`;
  const tap = (userId: string, channelId: string, tapTs = actionTs, control = AGENT_BUTTON) =>
    handler!({
      ack: async () => {},
      respond,
      context: {},
      body: {
        type: "block_actions",
        user: { id: userId },
        channel: { id: channelId },
        container: { channel_id: channelId, message_ts: "1699999999.000001" },
        message: {
          ts: "1699999999.000001",
          text: "Pick one",
          blocks: [
            {
              type: "actions",
              block_id: "choices",
              elements: [{ type: "button", action_id: "openclaw:callback_button:1:1" }],
            },
          ],
        },
      },
      action: {
        type: "button",
        ...control,
        block_id: "choices",
        action_ts: tapTs,
        text: { type: "plain_text", text: "A" },
      },
    } as unknown as SlackBlockActionHandlerArgs);
  return {
    tap,
    lookup,
    respond,
    update: vi.mocked(app.client.chat.update),
    stopAccount: () => account.abort(),
  };
}

it("acknowledges every tap when inbound debouncing would batch them", async () => {
  const { tap, update } = setup({ debounceMs: 500 });
  await Promise.all([
    tap(OWNER, "D0OWNER", "1700000001.000001"),
    tap(OWNER, "D0OWNER", "1700000001.000002"),
  ]);
  expect(dispatched).toHaveBeenCalledTimes(2);
  expect(update).toHaveBeenCalledTimes(2);
});

it("runs the owner's DM tap as the owner's command-authorized message", async () => {
  const { tap } = setup();
  await tap(OWNER, "D0OWNER");
  expect(dispatched).toHaveBeenCalledOnce();
  expect(dispatched.mock.calls[0]?.[0].ctxPayload).toMatchObject({
    SenderId: OWNER,
    CommandAuthorized: true,
    BodyForAgent: "callback_data: pick:a",
  });
});

it("runs an allowed non-owner's channel tap as theirs, without owner authority", async () => {
  const { tap, respond } = setup();
  await tap("U0OTHER", "C0OPEN");
  expect(dispatched).toHaveBeenCalledOnce();
  expect(dispatched.mock.calls[0]?.[0].ctxPayload).toMatchObject({
    SenderId: "U0OTHER",
    CommandAuthorized: false,
  });
  expect(respond).not.toHaveBeenCalled();
});

it.each([
  ["a room in reply mode off", "C0OPEN", false, undefined],
  ["a room in reply mode all", "C0THREADS", false, "1699999999.000001"],
  ["an Agent View DM", "D0OWNER", true, "1699999999.000001"],
] as const)(
  "threads a top-level tap in %s under the button's message only where replies thread",
  async (_place, channelId, agentView, replyThreadTs) => {
    const { tap } = setup({ agentView });
    await tap(OWNER, channelId);
    expect(dispatched).toHaveBeenCalledOnce();
    const prepared = dispatched.mock.calls[0]![0];
    expect(prepared.message.thread_ts).toBe(replyThreadTs);
    expect(prepared.forcedReplyThreadTs ?? prepared.ctxPayload.MessageThreadId).toBe(replyThreadTs);
  },
);

it("gives two taps on one message their own identities downstream", async () => {
  const { tap } = setup();
  await tap("U0OTHER", "C0OPEN", "1700000002.000001");
  await tap("U0OTHER", "C0OPEN", "1700000002.000002");
  expect(dispatched).toHaveBeenCalledTimes(2);
  expect(dispatched.mock.calls.map(([prepared]) => prepared.ctxPayload.MessageSid)).toEqual([
    "1700000002.000001",
    "1700000002.000002",
  ]);
});

it("cancels a running tap turn when its Slack account stops", async () => {
  const { tap, stopAccount } = setup();
  await tap("U0OTHER", "C0OPEN");
  const turnSignal = dispatched.mock.calls[0]![0].turnAdoptionLifecycle?.abortSignal;
  expect(turnSignal?.aborted).toBe(false);
  stopAccount();
  expect(turnSignal?.aborted).toBe(true);
});

it("changes the button once the tap is admitted, while the turn still runs", async () => {
  const { tap, update } = setup();
  const turn = createDeferred<void>();
  dispatched.mockImplementationOnce(async (prepared) => {
    await prepared.turnAdoptionLifecycle?.onAdopted();
    await turn.promise;
  });
  const tapping = tap("U0OTHER", "C0OPEN");
  await vi.waitFor(() => expect(dispatched).toHaveBeenCalledOnce());
  expect(update).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      channel: "C0OPEN",
      ts: "1699999999.000001",
      blocks: [expect.objectContaining({ type: "context" })],
    }),
  );
  turn.resolve();
  await tapping;
  expect(update).toHaveBeenCalledOnce();
});

it("refuses a tap from someone the channel does not admit, and tells them", async () => {
  const { tap, respond, update } = setup();
  await tap("U0STRANGER", "C0OWNERS");
  expect(dispatched).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
  expect(respond).toHaveBeenCalledWith(
    expect.objectContaining({
      response_type: "ephemeral",
      text: "You are not authorized to use this control.",
    }),
  );
});

it.each([
  ["an agent button", AGENT_BUTTON],
  [
    "an agent reply button that only looks like a plugin's",
    { action_id: "openclaw:reply_button:1:1", value: "::probe:go" },
  ],
])("runs %s in an ID-allowed channel when the lookup fails", async (_name, control) => {
  const handler = registerProbePlugin();
  const { tap, respond, update } = setup({ channelLookupFails: true, groupPolicy: "allowlist" });
  await tap(OWNER, "C0OPEN", undefined, control);
  expect(dispatched).toHaveBeenCalledOnce();
  expect(update).toHaveBeenCalledOnce();
  expect(handler).not.toHaveBeenCalled();
  expect(respond).not.toHaveBeenCalled();
});

it.each([
  ["ID", "C0OPEN"],
  ["name", "C0NAMED"],
])(
  "keeps a plugin's agent-stamped button for the plugin in a channel allowed by %s",
  async (_by, channelId) => {
    const handler = registerProbePlugin();
    const { tap, lookup, respond, update } = setup({
      channelLookupFails: true,
      groupPolicy: "allowlist",
    });
    await tap(OWNER, channelId, "1700000003.000001", PLUGIN_BUTTON);
    expect(handler).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        response_type: "ephemeral",
        text: "Couldn't verify this conversation right now. Try again.",
      }),
    );

    lookup.fails = false;
    await tap(OWNER, channelId, "1700000003.000002", PLUGIN_BUTTON);
    expect(handler).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ auth: { isAuthorizedSender: true } }),
    );
    expect(respond).toHaveBeenCalledOnce();
    expect(dispatched).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  },
);

it.each(["permission", "not_found", "other"] as const)(
  "does not ask for a retry when the lookup failure is not known to be temporary: %s",
  async (category) => {
    const handler = registerProbePlugin();
    const { tap, lookup, respond } = setup({ channelLookupFails: true, groupPolicy: "allowlist" });
    lookup.category = category;
    await tap(OWNER, "C0OPEN", undefined, PLUGIN_BUTTON);
    expect(dispatched).toHaveBeenCalledOnce();
    expect(respond).not.toHaveBeenCalled();

    await tap(OWNER, "C0NAMED", "1700000004.000001", PLUGIN_BUTTON);
    expect(dispatched).toHaveBeenCalledOnce();
    expect(handler).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ text: "You are not authorized to use this control." }),
    );
  },
);

it("asks for a retry of an agent button when the room name cannot be looked up", async () => {
  const { tap, respond } = setup({ channelLookupFails: true, groupPolicy: "allowlist" });
  await tap(OWNER, "C0NAMED");
  expect(dispatched).not.toHaveBeenCalled();
  expect(respond).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ text: "Couldn't verify this conversation right now. Try again." }),
  );
});

it("runs a DM tap even when the conversation lookup fails", async () => {
  const { tap, respond } = setup({ channelLookupFails: true });
  await tap(OWNER, "D0OWNER");
  expect(dispatched).toHaveBeenCalledOnce();
  expect(respond).not.toHaveBeenCalled();
});

it("runs one turn when Slack redelivers the same action", async () => {
  const { tap } = setup();
  await tap(OWNER, "D0OWNER");
  await tap(OWNER, "D0OWNER");
  expect(dispatched).toHaveBeenCalledOnce();
});
