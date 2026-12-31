import { setImmediate as nextTurn } from "node:timers/promises";
import { WebAPIHTTPError, WebAPIPlatformError } from "@slack/web-api";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { describe, expect, it, vi } from "vitest";
import { encodeSlackApprovalAction } from "../../approval-actions.js";
import { getSlackRuntime } from "../../runtime.js";
import { createMonitorTestContext } from "../monitor-context.test-support.js";
import {
  getSlackInteractionMocks,
  registerSlackInteractionEvents,
  setupInteractions as setupRegisteredInteractions,
  verifyInteractionSender,
} from "./interactions.test-runtime.js";
import {
  actionBody,
  approvalButtonBlocks,
  approvalContextOptions,
  approvedPluginBindingResult,
  button,
  createContext,
  plainText,
  singleButtonBlocks,
} from "./interactions.test-support.js";
const {
  enqueueSessionEventMock: enqueueEvent,
  captureChannelInteractionTargetMock: captureInteraction,
  canReportRefusal,
  ack,
  respond,
  readSlackMessagesMock: readMessages,
  dispatchPluginInteractiveHandlerMock: dispatchPlugin,
  resolvePluginConversationBindingApprovalMock: resolveBinding,
  resolveApprovalOverGatewayMock: resolveApproval,
  resolveQuestionOverGatewayMock: resolveQuestion,
} = getSlackInteractionMocks();
const requireRecord = createRequireRecord("object", "expected-label-capitalized");
function routeInput(resolve: Context["resolveSessionKey"]) {
  const input = resolve.mock.calls[0]?.[0];
  return [
    input?.channelId,
    input?.channelType,
    input?.senderId,
    input?.threadTs,
    input?.eventScope?.teamId,
  ];
}
function expectRecordFields(
  actual: Record<string, unknown>,
  expected: Record<string, unknown>,
): void {
  for (const [key, value] of Object.entries(expected)) {
    expect(actual[key]).toEqual(value);
  }
}
function pluginDispatchCall(index = 0) {
  const call = dispatchPlugin.mock.calls[index]?.[0];
  if (!call) {
    throw new Error("Expected plugin interactive dispatch");
  }
  return call;
}
function slackInteractionPayload(callIndex = 0): Record<string, unknown> {
  return JSON.parse(enqueueSystemEventText(callIndex).replace("Slack interaction: ", ""));
}
function eventOptions() {
  return requireRecord(enqueueEvent.mock.calls[0]?.[1], "event options");
}
function enqueueSystemEventText(callIndex = 0): string {
  const eventText = enqueueEvent.mock.calls[callIndex]?.[0];
  if (typeof eventText !== "string") {
    throw new Error("Expected Slack interaction event text");
  }
  return eventText;
}
function chatUpdateCall(app: ReturnType<typeof createContext>["app"], callIndex = 0) {
  return requireRecord(app.client.chat.update.mock.calls[callIndex]?.[0], "chat.update");
}
function inputByActionId(
  inputs: Array<Record<string, unknown>>,
  actionId: string,
): Record<string, unknown> {
  const input = inputs.find((entry) => entry.actionId === actionId);
  if (!input) {
    throw new Error(`Expected input ${actionId}`);
  }
  return input;
}
function control(actionId: string) {
  return { type: "button", action_id: actionId };
}
function buttonMessage(blockId: string, actionId: string, text = "fallback") {
  return { text, blocks: singleButtonBlocks(blockId, actionId) };
}
type Context = ReturnType<typeof createContext>;
type ViewArgs = Parameters<ReturnType<Context["getViewHandler"]>>[0];
type View = NonNullable<ViewArgs["body"]["view"]>;
function viewBody(view: View, userId: string, extra: Omit<ViewArgs["body"], "view" | "user"> = {}) {
  return { user: { id: userId }, view, ...extra };
}
function modalView(
  view: View,
  metadata: Record<string, unknown>,
  values?: NonNullable<View["state"]>["values"],
): View {
  return {
    ...view,
    private_metadata: JSON.stringify(metadata),
    ...(values ? { state: { values } } : {}),
  };
}
function valueInput(type: string, value: unknown) {
  return { type, value };
}
function option(text: string, value: string) {
  return { text: plainText(text), value };
}
function replyButton(value: string, blockId = "exec_actions", label = "Allow once") {
  return button("openclaw:reply_button", blockId, value, label);
}
function approvalButton(value: string, blockId = "exec_actions", label = "Allow once") {
  return button("openclaw:approval_button:1:1", blockId, value, label);
}
const PRIVATE_REPLY = { response_type: "ephemeral", replace_original: false } as const;
function expectPrivateReply(text: string) {
  expect(respond).toHaveBeenCalledWith({ text, ...PRIVATE_REPLY });
}
function expectNotCalled(...mocks: unknown[]) {
  for (const mock of mocks) {
    expect(mock).not.toHaveBeenCalled();
  }
}
function expectApproval(cfg: unknown, overrides: Record<string, unknown> = {}) {
  expect(resolveApproval).toHaveBeenCalledWith({
    cfg,
    approvalId: "req-123",
    approvalKind: "exec",
    decision: "allow-once",
    senderId: "U123",
    channel: "slack",
    accountId: "default",
    ...overrides,
  });
}
function expectSessionEvent(agentId: string, sessionKey: string, senderId: string) {
  expect(eventOptions()).toMatchObject({ agentId, sessionKey, createIfMissing: true });
  expect(captureInteraction).toHaveBeenCalledWith(agentId, sessionKey, {
    context: expect.objectContaining({
      SenderId: senderId,
      AccountId: "default",
      OriginatingChannel: "slack",
      SessionKey: sessionKey,
    }),
    reauthorize: expect.any(Function),
  });
}
const pluginHandled = { matched: true, handled: true, duplicate: false };
function actions(blockId: string, elements: Record<string, unknown>[]) {
  return { type: "actions", block_id: blockId, elements };
}
function section(text: string, blockId?: string) {
  return {
    type: "section",
    ...(blockId ? { block_id: blockId } : {}),
    text: { type: "mrkdwn", text },
  };
}
function richText(...texts: string[]) {
  return {
    type: "rich_text",
    elements: [
      { type: "rich_text_section", elements: texts.map((text) => ({ type: "text", text })) },
    ],
  };
}
function currentMessage(blocks: unknown[]) {
  readMessages.mockResolvedValueOnce({
    messages: [{ ts: "100.200", blocks }],
    hasMore: false,
  });
}
function shortcutBody() {
  return {
    type: "shortcut" as const,
    callback_id: "capture-note",
    trigger_id: "123.trigger",
    user: { id: "U123", username: "ada", team_id: "T9" },
    team: { id: "T9", domain: "example" },
    token: "secret",
    action_ts: "100.200",
  };
}
function messageShortcutBody() {
  return {
    ...shortcutBody(),
    type: "message_action" as const,
    callback_id: "summarize-message",
    trigger_id: "456.trigger",
    response_url: "https://hooks.slack.test/response",
    message_ts: "200.300",
    message: {
      type: "message" as const,
      user: "U456",
      ts: "200.300",
      text: "Selected message",
      thread_ts: "200.100",
    },
    user: { id: "U123", name: "ada", team_id: "T9" },
    channel: { id: "C1", name: "ops" },
    action_ts: "200.400",
  };
}
function confirmation(text: string) {
  return { type: "context", elements: [{ type: "mrkdwn", text }] };
}
function setupInteractions(options?: Parameters<typeof createContext>[0]) {
  return withActions(setupRegisteredInteractions(options));
}
type ActionArgs = Parameters<ReturnType<Context["getHandler"]>>[0];
function interactionContext(options?: Parameters<typeof createContext>[0]) {
  return withActions(createContext(options));
}
function withActions(context: ReturnType<typeof createContext>) {
  return {
    ...context,
    act: (
      body: ActionArgs["body"],
      action: ActionArgs["action"],
      extra: Omit<ActionArgs, "ack" | "body" | "action"> = {},
    ) => context.getHandler()({ ack, body, action, ...extra }),
    approve: (
      value: string,
      {
        message = {},
        ...body
      }: Parameters<typeof actionBody>[1] & {
        message?: Parameters<typeof actionBody>[0];
      } = {},
    ) =>
      context.getHandler()({
        ack,
        body: actionBody(message, body),
        action: approvalButton(value),
        respond,
      }),
    submit: (view: View, userId: string, extra: Parameters<typeof viewBody>[2] = {}) =>
      context.getViewHandler()({ ack, body: viewBody(view, userId, extra) }),
    close: (view: View, userId: string, extra: Parameters<typeof viewBody>[2] = {}) =>
      context.getViewClosedHandler()({ ack, body: viewBody(view, userId, extra) }),
  };
}
function execApprovalOptions() {
  return {
    allowFrom: ["U999"],
    cfg: {
      channels: {
        slack: { execApprovals: { enabled: true, approvers: ["u123"], target: "both" } },
      },
    },
  };
}
function mpimPolicy() {
  return {
    allowFrom: ["U_OWNER"],
    resolveChannelName: async () => ({ name: "group-dm", type: "mpim" as const }),
  };
}
function interactionInputs(payload: Record<string, unknown>) {
  if (!Array.isArray(payload.inputs)) {
    throw new Error("Expected interaction inputs");
  }
  return payload.inputs.map((input) => requireRecord(input, "interaction input"));
}
describe("registerSlackInteractionEvents", () => {
  const missingScope = new WebAPIPlatformError({ ok: false, error: "missing_scope" });
  const profile = { ok: true, user: { id: "U123", name: "Ada" } };
  function setupProfileLookup(error: Error, allowedUser = "U123") {
    const monitor = createMonitorTestContext();
    const info = vi.fn().mockRejectedValue(error);
    Object.assign(monitor.app.client, { users: { info } });
    const handlers = setupInteractions({
      allowFrom: [],
      allowNameMatching: true,
      channelsConfig: { C1: { users: [allowedUser] } },
      resolveUserName: monitor.resolveUserName,
    });
    return { ...handlers, monitor, info };
  }

  it.each(["ada", "U123"])(
    "stops a verified shortcut on the first missing scope response and checks the next one (%s)",
    async (allowedUser) => {
      await verifyInteractionSender();
      const { monitor, info, getShortcutHandler, resolveSessionKey } = setupProfileLookup(
        missingScope,
        allowedUser,
      );
      using warning = vi.spyOn(monitor.logger, "warn").mockImplementation(() => {});
      for (const action_ts of ["200.400", "200.401"]) {
        await getShortcutHandler()({ ack, body: { ...messageShortcutBody(), action_ts }, respond });
      }
      expect(ack).toHaveBeenCalledTimes(2);
      expect(info).toHaveBeenCalledTimes(2);
      expect(warning).toHaveBeenCalledExactlyOnceWith(
        "OpenClaw can't verify the Slack interaction sender. Add the users:read scope to the Slack app and reauthorize it in your workspace.",
      );
      expectNotCalled(captureInteraction, enqueueEvent);
      if (allowedUser === "U123") {
        expect(respond).toHaveBeenCalledTimes(2);
        expectPrivateReply("This shortcut didn't reach the agent. Send your request as a message.");
      } else {
        expectNotCalled(resolveSessionKey, respond);
      }

      info.mockResolvedValue(profile);
      await getShortcutHandler()({
        ack,
        body: { ...messageShortcutBody(), action_ts: "200.402" },
        respond,
      });
      expect(enqueueEvent).toHaveBeenCalledOnce();
      await expect(captureInteraction.mock.lastCall?.[2].reauthorize()).resolves.toEqual({
        senderName: "Ada",
      });
      expect(info).toHaveBeenCalledTimes(4);
      expect(warning).toHaveBeenCalledOnce();
    },
  );

  it.each(["revoked", "retired", "reassigned", "unavailable", "missing URL", "wildcard", "plugin"])(
    "keeps a blocked shortcut private when access or delivery is uncertain (%s)",
    async (reason) => {
      await verifyInteractionSender();
      const { monitor, info, ctx, resolveSessionKey, getShortcutHandler } = setupProfileLookup(
        missingScope,
        reason === "wildcard" ? "*" : "U123",
      );
      using warning = vi.spyOn(monitor.logger, "warn").mockImplementation(() => {});
      let allowed = true;
      ctx.isChannelAllowed = () => allowed;
      resolveSessionKey.mockImplementationOnce(async () => {
        if (reason === "unavailable") {
          throw new Error("Binding unavailable");
        }
        allowed = reason !== "revoked";
        ctx.isInstallationCurrent = () => reason !== "retired";
        return {
          agentId: "ops",
          sessionKey: reason === "reassigned" ? "agent:ops:main" : "agent:ops:slack:channel:C1",
          bindingPluginId: reason === "plugin" ? "room-owner" : undefined,
        };
      });
      const body = messageShortcutBody();
      await getShortcutHandler()({
        ack,
        body: reason === "missing URL" ? { ...body, response_url: "" } : body,
        respond,
      });
      expect(ack).toHaveBeenCalledOnce();
      expect(info).toHaveBeenCalledOnce();
      expect(warning).toHaveBeenCalledOnce();
      expectNotCalled(respond, captureInteraction, enqueueEvent);
    },
  );

  it.each(["general", "restricted", "renamed", "outage", "nameless", "wrong room"])(
    "checks the current room separately when profile scope is missing (%s)",
    async (state) => {
      await verifyInteractionSender();
      const channelsConfig = {
        "*": { users: ["U123"] },
        "#restricted": { enabled: false, users: [] },
      };
      const monitor = createMonitorTestContext({ channelsConfig, allowNameMatching: true });
      using warning = vi.spyOn(monitor.logger, "warn").mockImplementation(() => {});
      const user = vi.fn().mockRejectedValue(missingScope);
      const channel = { id: "C1", name: "general", is_channel: true };
      const room = vi.fn().mockResolvedValueOnce({ ok: true, channel });
      if (state === "outage") {
        room.mockRejectedValue(new Error("unavailable"));
      } else {
        room.mockResolvedValue({
          ok: true,
          channel:
            state === "wrong room"
              ? { ...channel, id: "C2" }
              : { ...channel, name: state === "nameless" ? "" : state },
        });
      }
      Object.assign(monitor.app.client, { users: { info: user }, conversations: { info: room } });
      const { getShortcutHandler, app } = setupInteractions({
        allowFrom: [],
        channelsConfig,
        allowNameMatching: true,
        resolveChannelName: monitor.resolveChannelName,
        isChannelAllowed: monitor.isChannelAllowed.bind(monitor),
        resolveUserName: monitor.resolveUserName,
      });
      await getShortcutHandler()({ ack, body: messageShortcutBody(), respond });
      expect(warning).toHaveBeenNthCalledWith(1, expect.stringContaining("users:read"));
      expect(warning).toHaveBeenCalledTimes(state === "restricted" ? 2 : 1);
      if (state === "restricted") {
        expect(warning).toHaveBeenLastCalledWith(
          expect.objectContaining({ channelId: "C1", cause: "channel_disabled" }),
          "Slack channel denied by configuration",
        );
      }
      expect(user).toHaveBeenCalledOnce();
      expectNotCalled(captureInteraction, enqueueEvent, app.client.chat.update);
      expect(respond).toHaveBeenCalledTimes(state === "general" ? 1 : 0);
      if (state === "general") {
        expectPrivateReply("This shortcut didn't reach the agent. Send your request as a message.");
      }
      expect(room).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    "declined",
    "unmatched",
    "handled",
    "duplicate",
    "revoked",
    "reassigned",
    "wildcard",
    "claimed",
  ])(
    "waits for plugin decline before a private button refusal on missing scope (%s)",
    async (state) => {
      await verifyInteractionSender();
      const { ctx, monitor, info, app, act, resolveSessionKey } = setupProfileLookup(
        missingScope,
        state === "wildcard" ? "*" : "U123",
      );
      using warning = vi.spyOn(monitor.logger, "warn").mockImplementation(() => {});
      const destination = {
        agentId: "ops",
        sessionKey: "agent:ops:slack:channel:C1",
        bindingPluginId: state === "unmatched" ? undefined : "room-owner",
      };
      resolveSessionKey.mockResolvedValue(destination);
      dispatchPlugin.mockImplementationOnce(async () => {
        expectNotCalled(respond, canReportRefusal);
        ctx.isChannelAllowed = () => state !== "revoked";
        if (state === "reassigned") {
          resolveSessionKey.mockResolvedValue({ ...destination, sessionKey: "agent:ops:other" });
        }
        canReportRefusal.mockReturnValue(state !== "claimed");
        return {
          matched: state !== "unmatched",
          handled: state === "handled" || state === "duplicate",
          duplicate: state === "duplicate",
        };
      });
      await act(
        actionBody({}, { response_url: "https://hooks.slack.test/response" }),
        button("openclaw:callback_button:1:1", "actions", "pick", "Pick"),
        { respond },
      );
      expect(ack).toHaveBeenCalledOnce();
      expect(dispatchPlugin).toHaveBeenCalledOnce();
      expect(info).toHaveBeenCalledOnce();
      expect(warning).toHaveBeenCalledOnce();
      expectNotCalled(captureInteraction, enqueueEvent, app.client.chat.update);
      if (state === "declined" || state === "unmatched") {
        expect(respond).toHaveBeenCalledExactlyOnceWith({
          ...PRIVATE_REPLY,
          text: "This action didn't reach the agent. Send your request as a message.",
        });
        expect(resolveSessionKey.mock.calls.map(([event]) => event.interaction)).toEqual([
          "revalidate",
          "revalidate",
        ]);
      } else {
        expect(respond).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["unclaimed", "claimed"])(
    "uses the live claim for private shortcuts without profile scope (%s)",
    async (state) => {
      await verifyInteractionSender();
      const { monitor, info, resolveSessionKey, getShortcutHandler } =
        setupProfileLookup(missingScope);
      using warning = vi.spyOn(monitor.logger, "warn").mockImplementation(() => {});
      resolveSessionKey.mockResolvedValue({
        agentId: "ops",
        sessionKey: "agent:ops:slack:channel:C1",
        bindingPluginId: "room-owner",
      });
      canReportRefusal.mockReturnValue(state === "unclaimed");
      await getShortcutHandler()({ ack, body: messageShortcutBody(), respond });
      expect(warning).toHaveBeenCalledOnce();
      expect(info).toHaveBeenCalledOnce();
      expectNotCalled(captureInteraction, enqueueEvent);
      expect(respond).toHaveBeenCalledTimes(state === "unclaimed" ? 1 : 0);
      expect(canReportRefusal).toHaveBeenCalledExactlyOnceWith({ bindingPluginId: "room-owner" });
    },
  );

  it.each(["button", "modal", "session-bound modal"])(
    "keeps the authorized %s plugin callback without queuing a follow-up after missing scope",
    async (kind) => {
      await verifyInteractionSender();
      const { monitor, info, app, act, submit, resolveSessionKey } =
        setupProfileLookup(missingScope);
      using warning = vi.spyOn(monitor.logger, "warn").mockImplementation(() => {});
      if (kind === "button") {
        await act(
          actionBody({}),
          button("openclaw:callback_button:1:1", "actions", "pick", "Pick"),
          { respond },
        );
      } else {
        await submit(
          modalView(
            { id: "V123", callback_id: "openclaw:deploy_form" },
            {
              channelId: "C1",
              channelType: "channel",
              userId: "U123",
              sessionKey: kind === "session-bound modal" ? "agent:ops:slack:channel:C1" : undefined,
            },
          ),
          "U123",
        );
      }
      expect(ack).toHaveBeenCalledOnce();
      expect(dispatchPlugin).toHaveBeenCalledOnce();
      expect(info).toHaveBeenCalledOnce();
      expect(warning).toHaveBeenCalledOnce();
      if (kind === "session-bound modal") {
        expect(resolveSessionKey).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ interaction: "revalidate" }),
        );
      } else {
        expect(resolveSessionKey).not.toHaveBeenCalled();
      }
      expectNotCalled(captureInteraction, enqueueEvent, app.client.chat.update, respond);
    },
  );

  it.each([
    new WebAPIHTTPError(503, "Service Unavailable", {}, "outage"),
    new Error("missing_scope"),
  ])("keeps ID authorization on a recoverable or unconfirmed first lookup (%s)", async (error) => {
    await verifyInteractionSender();
    const { monitor, info, getShortcutHandler } = setupProfileLookup(error);
    using warning = vi.spyOn(monitor.logger, "warn").mockImplementation(() => {});
    await getShortcutHandler()({ ack, body: messageShortcutBody() });
    expect(info).toHaveBeenCalledOnce();
    info.mockResolvedValue(profile);
    await expect(captureInteraction.mock.lastCall?.[2].reauthorize()).resolves.toEqual({
      senderName: "Ada",
    });
    expect(info).toHaveBeenCalledTimes(2);
    expect(warning).not.toHaveBeenCalled();
  });

  it("leaves ordinary profile lookups and unverified shortcuts out of the scope warning", async () => {
    const { monitor, info, getShortcutHandler } = setupProfileLookup(missingScope);
    using warning = vi.spyOn(monitor.logger, "warn").mockImplementation(() => {});
    await expect(monitor.resolveUserName("U123")).resolves.toEqual({ error: missingScope });
    await getShortcutHandler()({ ack, body: messageShortcutBody() });
    expect(info).toHaveBeenCalledTimes(2);
    expect(warning).not.toHaveBeenCalled();
  });

  it("binds interaction capture only when the channel registers its handlers", async () => {
    const { getShortcutHandler, submit, runtimeLog } = withActions(
      setupRegisteredInteractions({}, () => {
        Reflect.deleteProperty(getSlackRuntime().system, "captureChannelInteractionTargetV1");
      }),
    );
    await getShortcutHandler()({ ack, body: shortcutBody() });
    expect(ack).toHaveBeenCalledOnce();
    expect(runtimeLog).toHaveBeenCalledWith(expect.stringContaining("registered Slack channel"));
    await submit(modalView({ callback_id: "openclaw:routing_form" }, { userId: "U444" }), "U444");
    expect(ack).toHaveBeenCalledTimes(2);
    expect(captureInteraction).not.toHaveBeenCalled();
    expect(enqueueEvent).not.toHaveBeenCalled();
    Object.assign(getSlackRuntime().system, {
      captureChannelInteractionTargetV1: captureInteraction,
    });
    await getShortcutHandler()({ ack, body: shortcutBody() });
    expectNotCalled(captureInteraction, enqueueEvent);
    const registered = setupRegisteredInteractions();
    await registered.getShortcutHandler()({ ack, body: shortcutBody() });
    expect(captureInteraction).toHaveBeenCalledOnce();
    expect(enqueueEvent).toHaveBeenCalledOnce();
  });

  it("routes global shortcuts to the actor's direct session", async () => {
    const { ctx, getShortcutHandler, resolveSessionKey } = interactionContext({
      installationIdentity: { kind: "enterprise", enterpriseId: "E1" },
    });
    const trackEvent = vi.fn();
    registerSlackInteractionEvents({ ctx: ctx as never, handleSlackMessage: vi.fn(), trackEvent });
    await getShortcutHandler()({ ack, context: { teamId: "T9" }, body: shortcutBody() });
    expect(ack).toHaveBeenCalledOnce();
    expect(trackEvent).toHaveBeenCalledOnce();
    expectSessionEvent("ops", "agent:ops:slack:channel:C1", "U123");
    expect(captureInteraction.mock.calls[0]?.[2]?.context.ChatType).toBe("direct");
    expect(routeInput(resolveSessionKey)).toEqual([undefined, "im", "U123", undefined, "T9"]);
    expect(slackInteractionPayload()).toMatchObject({
      interactionType: "global_shortcut",
      actionId: "shortcut:capture-note",
      callbackId: "capture-note",
      userId: "U123",
      teamId: "T9",
      triggerId: "[redacted]",
      actionTs: "100.200",
    });
    expect(enqueueSystemEventText()).not.toContain("secret");
    expect(eventOptions()).toMatchObject({
      sessionKey: "agent:ops:slack:channel:C1",
      deliveryContext: { channel: "slack", to: "team:T9:user:U123", accountId: "default" },
    });
  });

  it("routes message shortcuts with selected-message context", async () => {
    const { getShortcutHandler, resolveSessionKey } = setupInteractions({
      installationIdentity: { kind: "enterprise", enterpriseId: "E1" },
      resolveChannelName: async () => ({ name: "ops", type: "channel" }),
      resolveUserName: async () => ({ name: "Ada Lovelace" }),
    });
    await getShortcutHandler()({
      ack,
      context: { teamId: "T9" },
      body: messageShortcutBody(),
    });
    expectSessionEvent("ops", "agent:ops:slack:channel:C1", "U123");
    expect(captureInteraction.mock.calls[0]?.[2]?.context.SenderName).toBe("Ada Lovelace");
    expect(routeInput(resolveSessionKey)).toEqual(["C1", "channel", "U123", "200.100", "T9"]);
    expect(slackInteractionPayload()).toMatchObject({
      interactionType: "message_shortcut",
      actionId: "shortcut:summarize-message",
      callbackId: "summarize-message",
      channelId: "C1",
      channelName: "ops",
      messageTs: "200.300",
      threadTs: "200.100",
      messageUserId: "U456",
      messageText: "Selected message",
      triggerId: "[redacted]",
      responseUrl: "[redacted]",
    });
    expect(enqueueSystemEventText()).not.toContain("secret");
    expect(eventOptions()).toMatchObject({
      deliveryContext: {
        channel: "slack",
        to: "team:T9:channel:C1",
        accountId: "default",
        threadId: "200.100",
      },
    });
  });

  it.each([
    ["shortcut", "U_DM", false],
    ["shortcut", "U_ALLOWED", true],
    ["shortcut", "U_OWNER", true],
    ["modal", "U_DM", false],
    ["modal", "U_ALLOWED", true],
    ["modal", "U_OWNER", true],
  ] as const)("applies channel users to %s from %s", async (kind, senderId, allowed) => {
    const { getShortcutHandler, submit } = setupInteractions({
      cfg: { commands: { ownerAllowFrom: ["slack:U_OWNER"] } },
      allowFrom: ["U_DM"],
      channelsConfig: { C1: { users: ["U_ALLOWED"] } },
    });
    if (kind === "shortcut") {
      await getShortcutHandler()({
        ack,
        body: {
          ...shortcutBody(),
          type: "message_action",
          user: { id: senderId, name: senderId, team_id: "T9" },
          channel: { id: "C1", name: "ops" },
          response_url: "https://hooks.slack.test/response",
          message: { type: "message", user: senderId, ts: "200.300", text: "Selected message" },
          message_ts: "200.300",
        },
      });
    } else {
      await submit(
        modalView(
          { id: "V123", callback_id: "openclaw:deploy_form" },
          { channelId: "C1", channelType: "channel", userId: senderId },
        ),
        senderId,
      );
    }
    expect(ack).toHaveBeenCalledOnce();
    expect(enqueueEvent).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (!allowed) {
      expect(dispatchPlugin).not.toHaveBeenCalled();
    }
  });

  it.each([
    "ACP",
    "unsupported registration",
    "retired",
    "revoked",
    "inactive",
    "reassigned",
    "unavailable",
    "missing URL",
  ])(
    "limits private shortcut feedback on capture refusal to the current sender and room (%s)",
    async (reason) => {
      let allowed = true;
      const { getShortcutHandler, resolveSessionKey, ctx } = setupRegisteredInteractions(
        {
          isChannelAllowed: () => allowed,
          resolveUserName: async (_user, _scope, mode) =>
            reason === "inactive" && mode === "fresh" ? { inactive: true } : { name: "Ada" },
        },
        () => {
          if (reason === "unsupported registration") {
            Reflect.deleteProperty(getSlackRuntime().system, "captureChannelInteractionTargetV1");
          }
        },
      );
      const acp = { agentId: "work", sessionKey: "agent:work:acp:binding:slack:default:room" };
      resolveSessionKey.mockImplementation(async ({ interaction }) => {
        if (interaction === "capture") {
          allowed = reason !== "revoked";
          ctx.isInstallationCurrent = () => reason !== "retired";
        } else if (reason === "reassigned") {
          return { agentId: "ops", sessionKey: "agent:ops:main" };
        } else if (reason === "unavailable") {
          throw new Error("Binding unavailable");
        }
        return reason === "unsupported registration"
          ? { agentId: "main", sessionKey: "agent:main:slack:channel:c1" }
          : acp;
      });
      const body = messageShortcutBody();
      await getShortcutHandler()({
        ack,
        body: reason === "missing URL" ? { ...body, response_url: "" } : body,
        respond,
      });
      expect(ack).toHaveBeenCalledOnce();
      expectNotCalled(captureInteraction, enqueueEvent);
      if (reason === "ACP" || reason === "unsupported registration") {
        expect(respond).toHaveBeenCalledOnce();
        expectPrivateReply("This shortcut didn't reach the agent. Send your request as a message.");
      } else {
        expect(respond).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["unstarted", "started", "committed", "delivered", "retired", "revoked", "reassigned"])(
    "limits private shortcut feedback to unstarted failures with current access (%s)",
    async (phase) => {
      const settled = createDeferred<Awaited<ReturnType<typeof enqueueEvent>["settled"]>>();
      enqueueEvent.mockReturnValueOnce({
        id: "shortcut",
        cancel: () => false,
        accepted: Promise.resolve({ ok: true }),
        settled: settled.promise,
      });
      let allowed = true;
      const { ctx, getShortcutHandler, resolveSessionKey } = setupInteractions({
        isChannelAllowed: () => allowed,
      });
      await getShortcutHandler()({ ack, body: messageShortcutBody(), respond });
      expect(ack).toHaveBeenCalledOnce();
      expect(enqueueEvent).toHaveBeenCalledOnce();
      expect(respond).not.toHaveBeenCalled();
      allowed = phase !== "revoked";
      ctx.isInstallationCurrent = () => phase !== "retired";
      if (phase === "reassigned") {
        resolveSessionKey.mockResolvedValue({ agentId: "main", sessionKey: "agent:main:main" });
      }
      settled.resolve({
        status: "failed",
        executionStarted: phase === "started",
        delivered: phase === "delivered",
        previouslyCommitted: phase === "committed" ? true : undefined,
        error: "Profile unavailable",
      });
      await nextTurn();
      if (phase === "unstarted") {
        expect(respond).toHaveBeenCalledExactlyOnceWith({
          ...PRIVATE_REPLY,
          text: "This shortcut didn't reach the agent. Send your request as a message.",
        });
      } else {
        expect(respond).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["queued", "full"])(
    "keeps shortcut execution denied after a missing scope refresh (%s)",
    async (queue) => {
      await verifyInteractionSender();
      const { monitor, info, getShortcutHandler, resolveSessionKey } =
        setupProfileLookup(missingScope);
      using warning = vi.spyOn(monitor.logger, "warn").mockImplementation(() => {});
      info.mockResolvedValueOnce(profile);
      const settled = createDeferred<Awaited<ReturnType<typeof enqueueEvent>["settled"]>>();
      enqueueEvent.mockImplementationOnce(() => {
        if (queue === "full") {
          throw Object.assign(new Error("Queue saturated"), { name: "SystemEventQueueFullError" });
        }
        return {
          id: "shortcut",
          cancel: () => false,
          accepted: Promise.resolve({ ok: true }),
          settled: settled.promise,
        };
      });
      await getShortcutHandler()({ ack, body: messageShortcutBody(), respond });
      expect(enqueueEvent).toHaveBeenCalledOnce();
      const source = captureInteraction.mock.lastCall?.[2];
      if (queue === "queued") {
        await expect(source?.reauthorize()).resolves.toBe(false);
        expect(respond).not.toHaveBeenCalled();
        settled.resolve({
          status: "failed",
          executionStarted: false,
          delivered: false,
          error: "Refused",
        });
        await nextTurn();
      }
      await expect(source?.reauthorize()).resolves.toBe(false);
      expect(info).toHaveBeenCalledTimes(2);
      expect(warning).toHaveBeenCalledOnce();
      expect(respond).toHaveBeenCalledExactlyOnceWith({
        ...PRIVATE_REPLY,
        text: "This shortcut didn't reach the agent. Send your request as a message.",
      });
      expect(resolveSessionKey).toHaveBeenLastCalledWith(
        expect.objectContaining({ interaction: "revalidate" }),
      );
    },
  );

  it.each(["full", "revoked", "reassigned", "duplicate", "no response URL"])(
    "limits private shortcut feedback before a receipt to queue saturation (%s)",
    async (state) => {
      let allowed = true;
      const { getShortcutHandler, resolveSessionKey } = setupInteractions({
        isChannelAllowed: () => allowed,
      });
      enqueueEvent.mockImplementationOnce(() => {
        allowed = state !== "revoked";
        if (state === "reassigned") {
          resolveSessionKey.mockResolvedValue({ agentId: "ops", sessionKey: "agent:ops:other" });
        }
        if (state === "duplicate") {
          throw new Error(
            "Session event was not enqueued: an identical occurrence is already pending",
          );
        }
        throw Object.assign(new Error("Queue saturated"), { name: "SystemEventQueueFullError" });
      });
      const body = messageShortcutBody();
      await getShortcutHandler()({
        ack,
        body: state === "no response URL" ? { ...body, response_url: "" } : body,
        respond,
      });
      expect(enqueueEvent).toHaveBeenCalledOnce();
      if (state === "full") {
        expect(respond).toHaveBeenCalledExactlyOnceWith({
          ...PRIVATE_REPLY,
          text: "This shortcut didn't reach the agent. Send your request as a message.",
        });
      } else {
        expect(respond).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["unclaimed", "claimed", "takeover", "retired", "unsupported"])(
    "checks the live host claim before reporting a saturated fallback queue (%s)",
    async (state) => {
      await verifyInteractionSender();
      const { getShortcutHandler, resolveSessionKey } = setupRegisteredInteractions({}, () => {
        if (state === "unsupported") {
          Reflect.deleteProperty(getSlackRuntime().system, "canReportChannelInteractionRefusalV1");
        }
      });
      resolveSessionKey.mockResolvedValue({
        agentId: "ops",
        sessionKey: "agent:ops:slack:channel:C1",
        bindingPluginId: "room-owner",
      });
      canReportRefusal.mockReturnValue(state !== "claimed");
      enqueueEvent.mockImplementationOnce(() => {
        if (state === "takeover") {
          canReportRefusal.mockReturnValue(false);
        } else if (state === "retired") {
          canReportRefusal.mockImplementation(() => {
            throw new Error("retired");
          });
        }
        throw Object.assign(new Error("Queue saturated"), { name: "SystemEventQueueFullError" });
      });
      await getShortcutHandler()({ ack, body: messageShortcutBody(), respond });
      expect(enqueueEvent).toHaveBeenCalledOnce();
      if (state === "unclaimed") {
        expect(respond).toHaveBeenCalledExactlyOnceWith({
          ...PRIVATE_REPLY,
          text: "This shortcut didn't reach the agent. Send your request as a message.",
        });
      } else {
        expect(respond).not.toHaveBeenCalled();
      }
      if (state !== "unsupported") {
        expect(canReportRefusal).toHaveBeenCalledExactlyOnceWith({ bindingPluginId: "room-owner" });
      }
    },
  );

  it("acknowledges mismatched shortcuts before dropping them", async () => {
    const order: string[] = [];
    const { getShortcutHandler } = setupInteractions({
      shouldDropMismatchedSlackEvent: () => {
        order.push("filter");
        return true;
      },
    });
    await getShortcutHandler()({
      ack: vi.fn(async () => {
        order.push("ack");
      }),
      body: shortcutBody(),
    });
    expect(order).toEqual(["ack", "filter"]);
    expect(enqueueEvent).not.toHaveBeenCalled();
  });

  it("enforces DM policy for global shortcuts", async () => {
    const { getShortcutHandler } = setupInteractions({ dmEnabled: false, dmPolicy: "disabled" });
    await getShortcutHandler()({ ack, body: shortcutBody() });
    expect(enqueueEvent).not.toHaveBeenCalled();
  });

  it("rechecks the global shortcut after the last direct allowlist entry is removed", async () => {
    const { ctx, getShortcutHandler } = setupInteractions({
      dmPolicy: "allowlist",
      allowFrom: ["U123"],
    });
    await getShortcutHandler()({ ack, body: shortcutBody() });
    const source = captureInteraction.mock.calls[0]?.[2];
    await expect(source?.reauthorize()).resolves.toBeTruthy();
    ctx.allowFrom = [];
    await expect(source?.reauthorize()).resolves.toBe(false);
  });

  it("enqueues structured events and updates button rows", async () => {
    const { ctx, app, act, resolveSessionKey } = interactionContext({
      installationIdentity: { kind: "enterprise", enterpriseId: "E1" },
    });
    const trackEvent = vi.fn();
    registerSlackInteractionEvents({ ctx: ctx as never, handleSlackMessage: vi.fn(), trackEvent });
    const untouched = () => [{ type: "divider" }, actions("deploy_row", [control("deploy")])];
    await act(
      actionBody(
        {
          text: "fallback",
          blocks: [...untouched(), actions("verify_block", [control("openclaw:verify")])],
        },
        {
          threadTs: "100.100",
          team: { id: "T9" },
          trigger_id: "123.trigger",
          response_url: "https://hooks.slack.test/response",
        },
      ),
      button("openclaw:verify", "verify_block", "approved", "Approve"),
      { respond, context: { teamId: "T9" } },
    );
    expect(ack).toHaveBeenCalled();
    expect(routeInput(resolveSessionKey)).toEqual(["C1", "channel", "U123", "100.100", "T9"]);
    expect(enqueueSystemEventText().startsWith("Slack interaction: ")).toBe(true);
    const payload = slackInteractionPayload();
    expectRecordFields(payload, {
      actionId: "openclaw:verify",
      actionType: "button",
      value: "approved",
      userId: "U123",
      teamId: "T9",
      triggerId: "[redacted]",
      responseUrl: "[redacted]",
      channelId: "C1",
      messageTs: "100.200",
      threadTs: "100.100",
    });
    expect(eventOptions()).toMatchObject({ deliveryContext: { to: "team:T9:channel:C1" } });
    expect(trackEvent).toHaveBeenCalledTimes(1);
    expectRecordFields(chatUpdateCall(app), {
      channel: "C1",
      ts: "100.200",
      blocks: [...untouched(), confirmation(":white_check_mark: *Approve* selected by <@U123>")],
    });
  });

  it("routes plugin controls in a DM thread to the actor's canonical conversation", async () => {
    const { act } = setupInteractions({
      allowFrom: ["U_BINDER"],
      resolveChannelName: async () => ({ type: "im" }),
    });
    await act(actionBody({}, { userId: "U_BINDER", channelId: "D123", threadTs: "200.200" }), {
      type: "button",
      action_id: "qa",
      value: "bind",
    });
    expect(pluginDispatchCall().conversation).toEqual({
      channel: "slack",
      accountId: "default",
      conversationId: "200.200",
      parentConversationId: "user:U_BINDER",
      threadId: "200.200",
    });
    expect(pluginDispatchCall().ctx).toMatchObject({
      conversationId: "D123",
      threadId: "200.200",
      auth: { isAuthorizedSender: true },
    });
  });

  it("passes false command auth to Slack plugin interactions for non-allowlisted senders", async () => {
    dispatchPlugin.mockResolvedValueOnce({ ...pluginHandled });
    const { act } = setupInteractions({
      cfg: {
        commands: { allowFrom: { slack: ["U_OWNER"] } },
      },
    });
    await act(
      actionBody(buttonMessage("codex_actions", "codex"), {
        userId: "U_ALLOWED",
        threadTs: "100.100",
      }),
      { ...control("codex"), block_id: "codex_actions", value: "approve:thread-1" },
    );
    expect(pluginDispatchCall().ctx.auth.isAuthorizedSender).toBe(false);
  });

  it("treats Slack reply buttons as plain interaction events instead of plugin dispatch", async () => {
    const { act } = setupInteractions();
    await act(
      actionBody({
        thread_ts: "100.100",
        text: "fallback",
        blocks: singleButtonBlocks("reply_actions", "openclaw:reply_button"),
      }),
      {
        type: "button",
        action_id: "openclaw:reply_button",
        block_id: "reply_actions",
        action_ts: "100.201",
        value: "codex",
        text: plainText("codex"),
      },
    );
    expect(dispatchPlugin).not.toHaveBeenCalled();
    expect(enqueueSystemEventText()).toContain('"actionId":"openclaw:reply_button"');
    expectRecordFields(eventOptions(), {
      contextKey: "slack:interaction:C1:100.200:openclaw:reply_button:100.201",
      deliveryContext: {
        accountId: "default",
        channel: "slack",
        threadId: "100.100",
        to: "channel:C1",
      },
      sessionKey: "agent:ops:slack:channel:C1",
    });
    expectSessionEvent("ops", "agent:ops:slack:channel:C1", "U123");
  });

  it("keeps typed callback payloads opaque even when they resemble approval commands", async () => {
    dispatchPlugin.mockResolvedValue({ ...pluginHandled });
    const { act } = setupInteractions();
    await act(actionBody({ text: "Choose", blocks: [] }), {
      type: "button",
      action_id: "openclaw:callback_button:1:1",
      value: "/approve req-1 deny",
      text: plainText("Choose"),
    });
    expect(resolveApproval).not.toHaveBeenCalled();
    expect(pluginDispatchCall().data).toBe("/approve req-1 deny");
    expect(enqueueEvent).not.toHaveBeenCalled();
  });

  it("uses unique interaction ids for repeated Slack actions on the same message", async () => {
    dispatchPlugin.mockResolvedValue({
      matched: true,
      handled: false,
      duplicate: false,
    });
    const { act } = setupInteractions();
    for (const trigger_id of ["trigger-1", "trigger-2"]) {
      await act(
        actionBody(buttonMessage("codex_actions", "codex"), { threadTs: "100.100", trigger_id }),
        button("codex", "codex_actions", "approve:thread-1", "Approve"),
      );
    }
    expect(dispatchPlugin).toHaveBeenCalledTimes(2);
    const firstCall = pluginDispatchCall(0);
    const secondCall = pluginDispatchCall(1);
    expect(firstCall.dedupeId).toContain(":trigger-1:");
    expect(secondCall.dedupeId).toContain(":trigger-2:");
    expect(firstCall.dedupeId).not.toBe(secondCall.dedupeId);
  });

  it("resolves plugin binding approvals even when the agent route is unavailable", async () => {
    resolveBinding.mockResolvedValueOnce(approvedPluginBindingResult());
    const { app, act, resolveSessionKey } = setupInteractions();
    resolveSessionKey.mockRejectedValueOnce(new Error("Binding unavailable"));
    await act(
      actionBody(buttonMessage("bind_actions", "openclaw:reply_button", "Approve this bind?"), {
        threadTs: "100.100",
      }),
      button("openclaw:reply_button", "bind_actions", "pluginbind:approval-123:o", "Allow once"),
      { respond },
    );
    expect(resolveBinding).toHaveBeenCalledWith({
      approvalId: "approval-123",
      decision: "allow-once",
      senderId: "U123",
    });
    expect(dispatchPlugin).not.toHaveBeenCalled();
    expectRecordFields(chatUpdateCall(app), {
      channel: "C1",
      ts: "100.200",
      text: "Approve this bind?",
      blocks: [],
    });
    expectPrivateReply("Binding updated.");
    expect(enqueueEvent).not.toHaveBeenCalled();
  });

  it("requires a matching disclosed Slack message before resolving a login", async () => {
    const { slackApprovalNativeRuntime } = await import("../../approval-handler.runtime.js");
    const nowMs = Date.now();
    const expiresAtMs = nowMs + 60_000;
    const warningText =
      "The same command can behave differently if your shell configuration changes. This approval covers both the command shown and anything your shell runs automatically at startup.\n\nAlways allow lets this agent repeat the exact command on this host without asking again, even if what runs at startup changes.";
    const id = "req-123";
    const request = {
      id,
      createdAtMs: nowMs,
      expiresAtMs,
      request: { command: "/bin/sh -lc 'echo ok'", warningText, loginOperation: "a".repeat(64) },
    };
    const view = {
      approvalId: id,
      approvalKind: "exec" as const,
      phase: "pending" as const,
      title: "Exec approval",
      metadata: [],
      commandText: request.request.command,
      warningText,
      expiresAtMs,
      actions: (["allow-once", "deny"] as const).map((decision) => ({
        decision,
        label: decision === "deny" ? "Deny" : "Allow once",
        style: decision === "deny" ? ("danger" as const) : ("success" as const),
        command: "/approve " + id + " " + decision,
        action: {
          type: "approval" as const,
          approvalId: id,
          approvalKind: "exec" as const,
          decision,
          ...(decision === "allow-once" ? { reviewedOperation: "dynamic-login" as const } : {}),
        },
      })),
    };
    const params = {
      cfg: {},
      accountId: "default",
      context: {},
      request,
      view,
      approvalKind: "exec" as const,
      nowMs,
    };
    const pendingPayload =
      await slackApprovalNativeRuntime.presentation.buildPendingPayload(params);
    expect(JSON.stringify(pendingPayload)).toContain(warningText.split("\n\n")[0]);
    expect(JSON.stringify(pendingPayload)).not.toContain("lets this agent repeat");

    const value = JSON.stringify(pendingPayload.blocks).match(
      /openclaw:approval:login:allow-once:[a-zA-Z0-9_-]+/,
    )?.[0];
    expect(value).toBeDefined();
    const { ctx, approve } = setupInteractions(execApprovalOptions());
    currentMessage([
      actions("exec_actions", [{ ...control("openclaw:approval_button:1:1"), value }]),
    ]);
    await approve(value!);
    await slackApprovalNativeRuntime.interactions?.bindPending?.({
      ...params,
      pendingPayload,
      entry: { channelId: "C1", messageTs: "100.200" },
    });
    await approve(value!, { channelId: "C2" });
    await approve(value!, { userId: "U333" });
    expect(resolveApproval).not.toHaveBeenCalled();
    await approve(value!);
    await approve(value!);
    expectApproval(ctx.cfg, { reviewedOperation: "dynamic-login" });
    expect(resolveApproval).toHaveBeenCalledOnce();
    const cut = await slackApprovalNativeRuntime.presentation.buildPendingPayload({
      ...params,
      view: { ...view, commandText: "a".repeat(3600) },
    });
    expect(JSON.stringify(cut.blocks)).not.toContain("allow-once");
    expect(JSON.stringify(cut.blocks)).toContain("deny");
  });

  it("resolves typed exec approvals from Slack-private action data", async () => {
    const value =
      'openclaw:approval:v1:{"approvalId":"plugin:looks-plugin","approvalKind":"exec","decision":"allow-once"}';
    currentMessage([
      actions("exec_actions", [
        { ...control("openclaw:approval_button:1:1"), value },
        control("openclaw:reply_button"),
      ]),
    ]);
    const { ctx, app, approve } = setupInteractions(execApprovalOptions());
    await approve(value, { threadTs: "100.100" });
    expectApproval(ctx.cfg, { approvalId: "plugin:looks-plugin" });
    expectNotCalled(resolveBinding, dispatchPlugin, enqueueEvent);
    expectRecordFields(chatUpdateCall(app), {
      channel: "C1",
      ts: "100.200",
      text: "Resolved: Allowed once",
      blocks: [
        section("*Resolved: Allowed once*"),
        actions("exec_actions", [control("openclaw:reply_button")]),
      ],
    });
    expect(respond).not.toHaveBeenCalled();
  });

  it.each([
    { name: "a missing current message", current: "missing" },
    { name: "a replacement approval card", current: "replacement" },
    { name: "a card for a different approval kind", current: "different-kind" },
  ] as const)(
    "registered approval handler reads $name after mocked resolution",
    async ({ current }) => {
      const approvalId = "system-agent:0d939e63-1c97-4b53-9c6f-6caae6d95bd0";
      readMessages.mockResolvedValueOnce({
        messages:
          current === "missing"
            ? []
            : [
                {
                  ts: "100.200",
                  blocks:
                    current === "replacement"
                      ? approvalButtonBlocks("replacement", "system-agent", "allow-once")
                      : approvalButtonBlocks(approvalId, "exec", "allow-once"),
                },
              ],
        hasMore: false,
      });
      const { ctx, app, approve } = setupInteractions(execApprovalOptions());
      await approve(
        encodeSlackApprovalAction({
          type: "approval",
          approvalId,
          approvalKind: "system-agent",
          decision: "allow-once",
        }),
        {
          threadTs: "100.100",
          message: { blocks: approvalButtonBlocks(approvalId, "system-agent", "allow-once") },
        },
      );
      expectApproval(ctx.cfg, { approvalId, approvalKind: "system-agent" });
      expect(readMessages).toHaveBeenCalled();
      expect(app.client.chat.update).not.toHaveBeenCalled();
      expectPrivateReply("Approval resolved: Allowed once.");
    },
  );

  it("blocks non-approvers from resolving system-agent approvals before resolution", async () => {
    const { approve } = setupInteractions(execApprovalOptions());
    await approve(
      'openclaw:approval:v1:{"approvalId":"system-agent:0d939e63-1c97-4b53-9c6f-6caae6d95bd0","approvalKind":"system-agent","decision":"deny"}',
      { userId: "U999", threadTs: "100.100" },
    );
    expect(resolveApproval).not.toHaveBeenCalled();
    expectPrivateReply("You are not authorized to approve this request.");
  });

  it("authorizes plugin approval buttons only in the configured Grid workspace", async () => {
    currentMessage(approvalButtonBlocks("req-123", "plugin", "allow-once"));
    const { ctx, act } = setupInteractions({
      installationIdentity: { kind: "enterprise", enterpriseId: "E1" },
      cfg: {
        channels: {
          slack: {
            accounts: {
              default: {
                allowFrom: ["team:T11111111:user:U123OWNER"],
                execApprovals: { enabled: "auto", target: "dm" },
              },
            },
          },
        },
      },
    });
    const invoke = async (teamId: string) =>
      await act(
        actionBody(
          { text: "Plugin approval required", blocks: [] },
          { userId: "U123OWNER", channelId: "C11111111", team: { id: teamId } },
        ),
        approvalButton(
          'openclaw:approval:v1:{"approvalId":"req-123","approvalKind":"plugin","decision":"allow-once"}',
          "plugin_actions",
        ),
        { respond, context: { teamId } },
      );
    await invoke("T11111111");
    await invoke("T22222222");
    expect(readMessages).toHaveBeenCalledOnce();
    expect(resolveApproval).toHaveBeenCalledOnce();
    expectApproval(ctx.cfg, { approvalKind: "plugin", senderId: "team:T11111111:user:U123OWNER" });
    expectPrivateReply("You are not authorized to approve this request.");
  });

  it("resolves typed question buttons without enqueueing an agent interaction", async () => {
    const questionId = "ask_0123456789abcdef0123456789abcdef";
    const { ctx, getHandler, handleSlackMessage } = setupRegisteredInteractions();
    await getHandler()({
      ack,
      body: actionBody({ text: "Question", blocks: [] }),
      action: button(
        "openclaw:question_button:1:2",
        "openclaw_reply_buttons_1",
        `slq1:${questionId}:1`,
        "Production",
      ),
      respond,
    });
    expect(resolveQuestion).toHaveBeenCalledWith({
      cfg: ctx.cfg,
      questionId,
      optionIndex: 1,
      version: 2,
      caller: { channelId: "slack", accountId: "default", senderId: "U123" },
      clientDisplayName: "Slack question (default)",
    });
    expectPrivateReply("Answer submitted.");
    expect(enqueueEvent).not.toHaveBeenCalled();
    expect(handleSlackMessage).not.toHaveBeenCalled();
  });

  it("cleans stale typed buttons and shows the canonical first-answer winner", async () => {
    currentMessage([
      section("Current approval header", "openclaw_approval_header"),
      section("Command preview"),
      ...approvalButtonBlocks("req-123", "exec", "allow-once"),
      ...approvalButtonBlocks("req-123", "exec", "deny"),
    ]);
    resolveApproval.mockResolvedValueOnce({
      applied: false,
      approval: { status: "denied", decision: "deny", presentation: { kind: "exec" } },
    });
    const { ctx, app, approve } = setupInteractions();
    await approve(
      'openclaw:approval:v1:{"approvalId":"req-123","approvalKind":"exec","decision":"allow-once"}',
      { message: { text: "Stale snapshot", blocks: [] } },
    );
    expectApproval(ctx.cfg);
    expectRecordFields(chatUpdateCall(app), {
      channel: "C1",
      ts: "100.200",
      text: "Already resolved: Denied",
      blocks: [section("*Already resolved: Denied*"), section("Command preview")],
    });
    expectPrivateReply("This approval was already resolved: Denied.");
    expect(enqueueEvent).not.toHaveBeenCalled();
  });

  it.each([
    { name: "message update fails", updateFails: true, text: "Approval resolved: Allowed once." },
    {
      name: "the Gateway does not resolve the clicked approval",
      updateFails: false,
      text: "OpenClaw couldn't apply this decision. Open the Control UI to see pending approvals.",
    },
  ])("reports canonical approval truth when $name", async ({ updateFails, text }) => {
    const { app, approve } = setupInteractions();
    if (updateFails) {
      currentMessage(approvalButtonBlocks("req-123", "exec", "allow-once"));
      app.client.chat.update.mockRejectedValueOnce(new Error("message update failed"));
    } else {
      resolveApproval.mockRejectedValueOnce(new Error("unknown or expired approval id"));
    }
    await approve(
      'openclaw:approval:v1:{"approvalId":"req-123","approvalKind":"exec","decision":"allow-once"}',
    );
    expect(app.client.chat.update).toHaveBeenCalledTimes(updateFails ? 1 : 0);
    expectPrivateReply(text);
  });

  it("fails closed for malformed Slack approval envelopes", async () => {
    const { app, approve } = setupInteractions();
    await approve('openclaw:approval:v1:{"approvalId":"req-123","decision":"allow-once"}');
    expectNotCalled(resolveApproval, app.client.chat.update, enqueueEvent);
    expectPrivateReply("This approval action is invalid or expired.");
  });

  it("preserves legacy unprefixed fallback when the sender may approve either kind", async () => {
    resolveApproval.mockRejectedValueOnce(new Error("unknown or expired approval id"));
    const { app, act } = setupInteractions(approvalContextOptions("U123OWNER", "U123OWNER"));
    await act(
      actionBody(
        buttonMessage("plugin_actions", "openclaw:reply_button", "Plugin approval required"),
        { userId: "U123OWNER" },
      ),
      replyButton("/approve req-legacy allow-once", "plugin_actions"),
    );
    const expectedCommon = {
      approvalId: "req-legacy",
      decision: "allow-once",
      senderId: "U123OWNER",
    };
    expect(resolveApproval.mock.calls).toEqual([
      [expect.objectContaining({ ...expectedCommon, resolveMethod: "exec" })],
      [expect.objectContaining({ ...expectedCommon, resolveMethod: "plugin" })],
    ]);
    expectRecordFields(chatUpdateCall(app), {
      channel: "C1",
      ts: "100.200",
      text: "Plugin approval required",
      blocks: [],
    });
    expect(enqueueEvent).not.toHaveBeenCalled();
  });

  it("does not treat a plugin-looking legacy id as an owner signal", async () => {
    const { ctx, app, act } = setupInteractions(approvalContextOptions("U123OWNER", "U999EXEC"));
    await act(
      actionBody(
        buttonMessage("plugin_actions", "openclaw:reply_button", "Plugin approval required"),
        { userId: "U999EXEC" },
      ),
      replyButton("/approve plugin:req-123 allow-always", "plugin_actions", "Always allow"),
      { respond },
    );
    expect(resolveApproval).toHaveBeenCalledWith({
      cfg: ctx.cfg,
      approvalId: "plugin:req-123",
      decision: "allow-always",
      senderId: "U999EXEC",
      resolveMethod: "exec",
      channel: "slack",
      accountId: "default",
    });
    expectNotCalled(resolveBinding, dispatchPlugin, enqueueEvent, respond);
    expectRecordFields(chatUpdateCall(app), {
      channel: "C1",
      ts: "100.200",
      text: "Plugin approval required",
      blocks: [],
    });
  });

  it("keeps exec approval buttons when gateway resolution fails", async () => {
    resolveApproval.mockRejectedValueOnce(new Error("gateway down"));
    const { app, act } = setupInteractions();
    await expect(
      act(
        actionBody(
          buttonMessage("exec_actions", "openclaw:reply_button", "Exec approval required"),
        ),
        replyButton("/approve req-123 allow-once"),
      ),
    ).rejects.toThrow("gateway down");
    expect(resolveApproval).toHaveBeenCalledTimes(1);
    expectNotCalled(app.client.chat.update, enqueueEvent);
  });

  it("rejects unauthorized exec approval interactions without enqueueing them", async () => {
    const { app, act } = setupInteractions({
      cfg: {
        channels: {
          slack: { execApprovals: { enabled: true, approvers: ["U999"], target: "both" } },
        },
      },
    });
    await act(
      actionBody(buttonMessage("exec_actions", "openclaw:reply_button", "Exec approval required")),
      replyButton("/approve req-123 allow-once"),
      { respond },
    );
    expectNotCalled(resolveApproval, enqueueEvent, app.client.chat.update);
    expectPrivateReply("You are not authorized to approve this request.");
  });

  it("drops block actions when mismatch guard triggers", async () => {
    const { app, act } = setupInteractions({
      shouldDropMismatchedSlackEvent: () => true,
    });
    await act(
      actionBody({ text: "fallback", blocks: [] }, { team: { id: "T9" } }),
      control("openclaw:verify"),
      { respond },
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expectNotCalled(enqueueEvent, app.client.chat.update, respond);
  });

  it.each([
    { kind: "submission", callbackId: "openclaw:deploy_form", acknowledged: true },
    { kind: "closed", callbackId: "openclaw:deploy_form", acknowledged: true },
    { kind: "submission", callbackId: "third_party_modal", acknowledged: false },
  ])(
    "filters $kind modal $callbackId before dispatch",
    async ({ kind, callbackId, acknowledged }) => {
      const { getViewHandler, getViewClosedHandler } = setupInteractions({
        shouldDropMismatchedSlackEvent: () => callbackId !== "third_party_modal",
      });
      const handler = kind === "closed" ? getViewClosedHandler() : getViewHandler();
      await handler({
        ack,
        body: viewBody(
          {
            id: "V123",
            callback_id: callbackId,
            ...(acknowledged ? { private_metadata: JSON.stringify({ userId: "U123" }) } : {}),
          },
          "U123",
          { team: { id: "T9" } },
        ),
      });
      expect(ack).toHaveBeenCalledTimes(acknowledged ? 1 : 0);
      expectNotCalled(enqueueEvent, dispatchPlugin);
    },
  );

  it.each([
    ["global allowlist", { allowFrom: ["U_OWNER"] }, "U_ATTACKER", "C1", "250.251", false],
    [
      "DM allowlist does not override channel users",
      { allowFrom: ["U_OWNER"], channelsConfig: { C1: { users: ["U_ALLOWED"] } } },
      "U_OWNER",
      "C1",
      "252.253",
      false,
    ],
    [
      "configured command owner",
      {
        cfg: { commands: { ownerAllowFrom: ["slack:U_OWNER"] } },
        channelsConfig: { C1: { users: ["U_ALLOWED"] } },
      },
      "U_OWNER",
      "C1",
      "254.255",
      true,
    ],
    [
      "channel allowlist",
      { allowFrom: ["U_OWNER"], channelsConfig: { C1: { users: ["U_ALLOWED"] } } },
      "U_ALLOWED",
      "C1",
      "260.261",
      true,
    ],
    [
      "channel allowlist overrides wildcard",
      { allowFrom: ["*"], channelsConfig: { C1: { users: ["U_ALLOWED"] } } },
      "U_ATTACKER",
      "C1",
      "270.271",
      false,
    ],
    ["no allowlists", { allowFrom: [] }, "U_ANYONE", "C1", "305.306", true],
    [
      "DM allowlist",
      { dmPolicy: "allowlist", allowFrom: ["U_OWNER"] },
      "U_ATTACKER",
      "D222",
      "301.302",
      false,
    ],
    ["MPIM denied", mpimPolicy(), "U_ATTACKER", "G_MPIM", "311.312", false],
    ["MPIM allowed", mpimPolicy(), "U_OWNER", "G_MPIM", "313.314", true],
  ] satisfies Array<
    [string, Parameters<typeof createContext>[0], string, string, string, boolean]
  >)(
    "authorizes block actions: %s",
    async (_name, overrides, senderId, channelId, timestamp, allowed) => {
      enqueueEvent.mockClear();
      const { app, act } = setupInteractions(overrides);
      await act(
        actionBody(
          { blocks: [actions("verify_block", [])] },
          { userId: senderId, channelId, ts: timestamp, container: false },
        ),
        { type: "button", action_id: "openclaw:verify", block_id: "verify_block" },
        { respond },
      );
      if (allowed) {
        expect(respond).not.toHaveBeenCalled();
        expect(enqueueEvent).toHaveBeenCalledOnce();
        return;
      }
      expectNotCalled(enqueueEvent, app.client.chat.update);
      expectPrivateReply("You are not authorized to use this control.");
    },
  );

  it.each([
    ["a plugin control", button("codex", "codex_actions", "approve:thread-1", "Approve")],
    ["a reply button", replyButton("codex", "reply_actions", "codex")],
    [
      "a question button",
      button(
        "openclaw:question_button:1:2",
        "openclaw_reply_buttons_1",
        "slq1:ask_0123456789abcdef0123456789abcdef:1",
        "Production",
      ),
    ],
  ])("asks for a retry of %s when the conversation lookup fails", async (_name, action) => {
    const named = { channelsConfig: { "#ops": {} }, allowNameMatching: true };
    const monitor = createMonitorTestContext(named);
    for (const policy of [
      {},
      { ...named, isChannelAllowed: monitor.isChannelAllowed.bind(monitor) },
    ]) {
      respond.mockClear();
      const registered = setupRegisteredInteractions({
        allowFrom: ["U123"],
        resolveChannelName: async () => ({ lookupFailureCategory: "rate_limited" }),
        ...policy,
      });
      const { app, act } = withActions(registered);
      await act(actionBody({ text: "fallback", blocks: [] }), action, { respond });
      expect(respond).toHaveBeenCalledExactlyOnceWith({
        text: "Couldn't verify this conversation right now. Try again.",
        ...PRIVATE_REPLY,
      });
      expectNotCalled(
        dispatchPlugin,
        registered.handleSlackMessage,
        enqueueEvent,
        resolveQuestion,
        app.client.chat.update,
      );
    }
  });

  it("dispatches a plugin control on the retry once the conversation type resolves", async () => {
    dispatchPlugin.mockResolvedValue({ ...pluginHandled });
    const resolveChannelName = vi
      .fn<() => Promise<{ type?: "channel"; lookupFailureCategory?: "network" }>>()
      .mockResolvedValueOnce({ lookupFailureCategory: "network" })
      .mockResolvedValue({ type: "channel" });
    const { act } = setupInteractions({ allowFrom: ["U123"], resolveChannelName });
    const tap = (actionTs: string) =>
      act(
        actionBody({ text: "fallback", blocks: [] }),
        { ...button("codex", "codex_actions", "approve:thread-1", "Approve"), action_ts: actionTs },
        { respond },
      );
    await tap("100.301");
    expect(dispatchPlugin).not.toHaveBeenCalled();
    await tap("100.302");
    expect(pluginDispatchCall().data).toBe("codex:approve:thread-1");
    expect(pluginDispatchCall().ctx.auth.isAuthorizedSender).toBe(true);
    expect(respond).toHaveBeenCalledOnce();
  });

  it("ignores malformed action payloads after ack and logs warning", async () => {
    const { app, act, runtimeLog } = setupInteractions();
    await act(
      actionBody(buttonMessage("verify_block", "openclaw:verify"), {
        userId: "U666",
        ts: "777.888",
        container: false,
      }),
      "not-an-action-object" as unknown as Record<string, unknown>,
    );
    expect(ack).toHaveBeenCalled();
    expectNotCalled(app.client.chat.update, enqueueEvent);
    expect(runtimeLog).toHaveBeenCalledWith(
      "slack:interaction malformed action payload channel=C1 user=U666",
    );
  });

  it.each([
    [
      "static_select",
      { selected_option: { text: plainText("Canary_*`~<&>"), value: "canary" } },
      "Canary_*`~&lt;&amp;&gt;",
    ],
    [
      "multi_static_select",
      {
        selected_options: ["Alpha", "Beta", "Gamma", "Delta"].map((label) =>
          option(label, label.toLowerCase()),
        ),
      },
      "Alpha, Beta, Gamma +1",
    ],
    ["datepicker", { selected_date: "2026-02-16" }, "2026-02-16"],
    ["timepicker", { selected_time: "14:30" }, "14:30"],
    [
      "datetimepicker",
      { selected_date_time: 1_771_632_300 },
      new Date(1_771_632_300 * 1000).toISOString(),
    ],
    ["datetimepicker", { selected_date_time: 9_000_000_000_000 }, "openclaw:datetimepicker"],
  ] satisfies Array<[string, Record<string, unknown>, string]>)(
    "renders %s confirmation",
    async (type, selection, label) => {
      const actionId = `openclaw:${type}`;
      const { app, act } = setupInteractions();
      const otherBlocks =
        type === "datepicker"
          ? [
              actions("time_block", [{ type: "timepicker", action_id: "openclaw:time" }]),
              actions("datetime_block", [
                { type: "datetimepicker", action_id: "openclaw:datetime" },
              ]),
            ]
          : [];
      await act(
        actionBody(
          {
            text: "fallback",
            blocks: [
              actions(
                "select_block",
                type === "static_select" ? [] : [{ type, action_id: actionId }],
              ),
              ...otherBlocks,
            ],
          },
          { userId: "U333", channelId: "C3", ts: "555.666", container: false },
        ),
        { type, action_id: actionId, block_id: "select_block", ...selection },
      );
      if (type === "static_select") {
        expect(slackInteractionPayload()).toMatchObject({
          actionType: "static_select",
          selectedValues: ["canary"],
          selectedLabels: ["Canary_*`~<&>"],
        });
      }
      expectRecordFields(chatUpdateCall(app), {
        channel: "C3",
        ts: "555.666",
        blocks: [confirmation(`:white_check_mark: *${label}* selected by <@U333>`), ...otherBlocks],
      });
    },
  );

  it("falls back to container channel and message timestamps", async () => {
    const { app, act } = setupInteractions();
    await act(
      {
        user: { id: "U111" },
        team: { id: "T111" },
        container: { channel_id: "C222", message_ts: "222.333", thread_ts: "222.111" },
      },
      button("openclaw:container", "container_block", "ok", "Container"),
    );
    const payload = slackInteractionPayload();
    expectRecordFields(payload, {
      channelId: "C222",
      messageTs: "222.333",
      threadTs: "222.111",
      teamId: "T111",
    });
    expect(app.client.chat.update).not.toHaveBeenCalled();
  });

  it("captures expanded selection and temporal payload fields", async () => {
    const { act } = setupInteractions();
    await act(
      actionBody({}, { userId: "U321", channelId: "C2", ts: "222.333", container: false }),
      {
        type: "multi_conversations_select",
        action_id: "openclaw:route",
        selected_user: "U777",
        selected_users: ["U777", "U888"],
        selected_channel: "C777",
        selected_channels: ["C777", "C888"],
        selected_conversation: "G777",
        selected_conversations: ["G777", "G888"],
        selected_options: [
          { text: plainText("Alpha"), value: "alpha" },
          { text: plainText("Alpha"), value: "alpha" },
          { text: plainText("Beta"), value: "beta" },
        ],
        selected_date: "2026-02-16",
        selected_time: "14:30",
        selected_date_time: 1_771_700_200,
      },
    );
    const payload = slackInteractionPayload();
    expect(payload.actionType).toBe("multi_conversations_select");
    expect(payload.selectedValues).toEqual("alpha beta U777 U888 C777 C888 G777 G888".split(" "));
    expect(payload.selectedUsers).toEqual(["U777", "U888"]);
    expect(payload.selectedChannels).toEqual(["C777", "C888"]);
    expect(payload.selectedConversations).toEqual(["G777", "G888"]);
    expect(payload.selectedLabels).toEqual(["Alpha", "Beta"]);
    expect(payload.selectedDate).toBe("2026-02-16");
    expect(payload.selectedTime).toBe("14:30");
    expect(payload.selectedDateTime).toBe(1_771_700_200);
  });

  it("captures workflow button trigger metadata", async () => {
    const { act } = setupInteractions();
    await act(actionBody({}), {
      type: "workflow_button",
      action_id: "openclaw:workflow",
      block_id: "workflow_block",
      text: plainText("Launch workflow"),
      workflow: {
        trigger_url: "https://slack.com/workflows/triggers/T420/12345",
        workflow_id: "Wf12345",
      },
    });
    const payload = slackInteractionPayload();
    expectRecordFields(payload, {
      actionType: "workflow_button",
      workflowTriggerUrl: "[redacted]",
      workflowId: "Wf12345",
    });
  });

  it("captures modal submissions and enqueues view submission event", async () => {
    const { ctx, getViewHandler, resolveSessionKey } = interactionContext({
      installationIdentity: { kind: "enterprise", enterpriseId: "E1" },
    });
    const trackEvent = vi.fn();
    registerSlackInteractionEvents({ ctx: ctx as never, handleSlackMessage: vi.fn(), trackEvent });
    await getViewHandler()({
      ack,
      context: { teamId: "T1" },
      body: viewBody(
        modalView(
          {
            id: "V123",
            callback_id: "openclaw:deploy_form",
            root_view_id: "VROOT",
            previous_view_id: "VPREV",
            external_id: "deploy-ext-1",
            hash: "view-hash-1",
          },
          { channelId: "D123", channelType: "im", userId: "U777" },
          {
            env_block: {
              env_select: { type: "static_select", selected_option: option("Production", "prod") },
            },
            notes_block: { notes_input: valueInput("plain_text_input", "ship now") },
          },
        ),
        "U777",
        { team: { id: "T1" } },
      ),
    });
    expect(ack).toHaveBeenCalled();
    expect(routeInput(resolveSessionKey)).toEqual(["D123", "im", "U777", undefined, "T1"]);
    expect(eventOptions()).toMatchObject({
      sessionKey: "agent:ops:slack:channel:C1",
      deliveryContext: { channel: "slack", to: "team:T1:user:U777", accountId: "default" },
    });
    expectSessionEvent("ops", "agent:ops:slack:channel:C1", "U777");
    const payload = slackInteractionPayload();
    expectRecordFields(payload, {
      interactionType: "view_submission",
      actionId: "view:openclaw:deploy_form",
      callbackId: "openclaw:deploy_form",
      viewId: "V123",
      userId: "U777",
      routedChannelId: "D123",
      rootViewId: "VROOT",
      previousViewId: "VPREV",
      externalId: "deploy-ext-1",
      viewHash: "[redacted]",
      isStackedView: true,
    });
    const inputs = interactionInputs(payload);
    expect(inputByActionId(inputs, "env_select").selectedValues).toEqual(["prod"]);
    expect(inputByActionId(inputs, "notes_input").inputValue).toBe("ship now");
    expect(trackEvent).toHaveBeenCalledTimes(1);
  });

  it("routes accepted view_closed events back to their authorized Slack channel", async () => {
    const { close } = setupInteractions();
    await close(
      modalView(
        { id: "V777", callback_id: "openclaw:deploy_form" },
        { channelId: "C777", channelType: "channel", userId: "U777" },
      ),
      "U777",
    );
    expect(eventOptions()).toMatchObject({
      deliveryContext: { channel: "slack", to: "channel:C777", accountId: "default" },
    });
    expect(slackInteractionPayload()).toMatchObject({
      interactionType: "view_closed",
      isCleared: false,
    });
  });

  it("dispatches plugin-owned modal submissions with full view state before compacting events", async () => {
    dispatchPlugin.mockResolvedValueOnce({
      matched: true,
      handled: true,
      duplicate: false,
      result: {
        systemEvent: { summary: "Contract form stored", reference: "contract-submission-123" },
      },
    });
    const { submit } = setupInteractions();
    const values: Record<string, Record<string, Record<string, unknown>>> = {};
    for (let index = 0; index < 8; index += 1) {
      values[`field_block_${index}`] = {
        [`field_${index}`]: valueInput("plain_text_input", `value-${index}-${"x".repeat(500)}`),
      };
    }
    await submit(
      modalView(
        { id: "V777", callback_id: "contract_confirm_hearing" },
        {
          channelId: "D777",
          channelType: "im",
          userId: "U777",
          pluginInteractiveData: "dean.contract:confirm_hearing",
        },
        values,
      ),
      "U777",
      { team: { id: "T1" }, trigger_id: "trigger-777" },
    );
    const dispatchCall = pluginDispatchCall();
    expect(dispatchCall).toMatchObject({
      data: "dean.contract:confirm_hearing",
      dedupeId: "view_submission:contract_confirm_hearing:V777:U777",
    });
    expect(dispatchCall.conversation).toMatchObject({
      conversationId: "user:U777",
      parentConversationId: undefined,
      threadId: undefined,
    });
    expect(dispatchCall.ctx.auth.isAuthorizedSender).toBe(true);
    const interaction = requireRecord(dispatchCall.ctx.interaction, "registration interaction");
    expectRecordFields(interaction, {
      kind: "view_submission",
      triggerId: "trigger-777",
    });
    expect(interaction.inputs).toHaveLength(8);
    expect(interaction.stateValues).toEqual(values);
    const eventText = enqueueSystemEventText();
    expect(eventText.length).toBeLessThanOrEqual(2400);
    const payload = slackInteractionPayload();
    expectRecordFields(payload, { pluginHandled: true, pluginNamespace: "dean.contract" });
    expect(payload.pluginSystemEvent).toEqual({
      summary: "Contract form stored",
      reference: "contract-submission-123",
    });
    expect(Array.isArray(payload.inputs) ? payload.inputs.length : 0).toBeLessThanOrEqual(3);
    expect(payload.inputsOmitted).toBe(5);
    expect(payload.payloadTruncated).toBe(true);
  });

  it("dispatches callback-id-only plugin modal submissions without agent routing metadata", async () => {
    dispatchPlugin.mockResolvedValueOnce({ ...pluginHandled });
    const { submit } = setupInteractions();
    await submit(
      {
        id: "V778",
        callback_id: "openclaw:dean.contract:confirm_hearing",
      },
      "U777",
    );
    const dispatchCall = pluginDispatchCall();
    expect(dispatchCall).toMatchObject({
      data: "dean.contract:confirm_hearing",
      dedupeId: "view_submission:openclaw:dean.contract:confirm_hearing:V778:U777",
    });
    const registrationCtx = dispatchCall.ctx;
    expect(registrationCtx.auth.isAuthorizedSender).toBe(false);
    expectRecordFields(requireRecord(registrationCtx.interaction, "registration interaction"), {
      kind: "view_submission",
      callbackId: "openclaw:dean.contract:confirm_hearing",
      viewId: "V778",
    });
    expect(enqueueEvent).not.toHaveBeenCalled();
  });

  it("blocks modal events when private metadata userId does not match submitter", async () => {
    const { submit } = setupInteractions();
    await submit(
      modalView(
        { callback_id: "openclaw:deploy_form" },
        { channelId: "D123", channelType: "im", userId: "U111" },
      ),
      "U222",
    );
    expect(enqueueEvent).not.toHaveBeenCalled();
  });

  it.each([{ dmEnabled: false }, { allowFrom: [] }])(
    "requires direct access for a workspace modal with only a user (%j)",
    async (policy) => {
      const { submit } = setupInteractions(policy);
      await submit(modalView({ callback_id: "openclaw:routing_form" }, { userId: "U444" }), "U444");
      expect(ack).toHaveBeenCalledOnce();
      expect(captureInteraction).not.toHaveBeenCalled();
      expect(enqueueEvent).not.toHaveBeenCalled();
    },
  );

  it("captures typed modal inputs with normalized, UTF-16-safe rich text", async () => {
    const { submit, ctx } = setupInteractions({ dmPolicy: "allowlist", allowFrom: ["U444"] });
    await submit(
      modalView(
        { id: "V400", callback_id: "openclaw:routing_form" },
        { userId: "U444" },
        {
          number_block: { number_input: valueInput("number_input", "42.5") },
          email_block: { email_input: valueInput("email_text_input", "team@openclaw.ai") },
          url_block: { url_input: valueInput("url_text_input", "https://docs.openclaw.ai") },
          richtext_block: {
            richtext_input: {
              type: "rich_text_input",
              rich_text_value: richText(`  ${"x".repeat(117)}\t`, "😀y  "),
            },
          },
        },
      ),
      "U444",
    );
    const source = captureInteraction.mock.calls[0]?.[2];
    expect(source?.context).toMatchObject({ ChatType: "direct", SenderId: "U444" });
    expect(eventOptions().deliveryContext).not.toHaveProperty("to", expect.any(String));
    await expect(source?.reauthorize()).resolves.toBeTruthy();
    ctx.dmEnabled = false;
    await expect(source?.reauthorize()).resolves.toBe(false);
    const inputs = interactionInputs(slackInteractionPayload());
    expectRecordFields(inputByActionId(inputs, "number_input"), {
      inputKind: "number",
      inputNumber: 42.5,
    });
    expectRecordFields(inputByActionId(inputs, "email_input"), {
      inputKind: "email",
      inputEmail: "team@openclaw.ai",
    });
    expectRecordFields(inputByActionId(inputs, "url_input"), {
      inputKind: "url",
      inputUrl: "https://docs.openclaw.ai/",
    });
    expectRecordFields(inputByActionId(inputs, "richtext_input"), {
      inputKind: "rich_text",
      richTextPreview: `${"x".repeat(117)} …`,
      richTextValue: richText("x".repeat(117), "😀y"),
    });
  });

  it.each([
    { grid: false, explicit: false },
    { grid: false, explicit: true },
    { grid: true, explicit: false },
    { grid: true, explicit: true },
  ])(
    "keeps a threaded modal in its room with DMs disabled (Grid $grid, explicit channel $explicit)",
    async ({ grid, explicit }) => {
      const teamId = "T11111111";
      const userId = "U12345678";
      const threadId = "1712345678.123456";
      const sessionKey =
        "agent:main:slack:channel:team:T11111111:channel:C01234567:thread:1712345678.123456";
      let allowed = true;
      const { ctx, submit, resolveSessionKey } = setupInteractions({
        installationIdentity: grid
          ? { kind: "enterprise", enterpriseId: "E1" }
          : { kind: "workspace", teamId },
        dmEnabled: false,
        isChannelAllowed: (room) =>
          allowed && room.teamId === teamId && room.channelId === "C01234567",
      });
      Object.assign(ctx, { teamId });
      resolveSessionKey.mockImplementation(
        createMonitorTestContext({ teamId }).resolveSlackSystemEventRoute,
      );
      await submit(
        modalView(
          { callback_id: "openclaw:routing_form", app_installed_team_id: teamId },
          {
            sessionKey,
            userId,
            channelId: explicit ? "C01234567" : undefined,
          },
        ),
        userId,
      );
      expectSessionEvent(
        "main",
        grid ? sessionKey.toLowerCase() : `agent:main:slack:channel:c01234567:thread:${threadId}`,
        userId,
      );
      const source = captureInteraction.mock.calls[0]?.[2];
      expect(source?.context).toMatchObject({
        ChatType: "channel",
        ChatId: "C01234567",
        GroupSpace: teamId,
        MessageThreadId: threadId,
      });
      expect(eventOptions().deliveryContext).toHaveProperty("threadId", threadId);
      expect(pluginDispatchCall().conversation).toMatchObject({
        threadId: grid ? `team:${teamId}:${threadId}` : threadId,
        parentConversationId: grid ? `team:${teamId}:C01234567` : "C01234567",
      });
      if (explicit) {
        expect(eventOptions().deliveryContext).toHaveProperty(
          "to",
          grid ? "team:T11111111:channel:C01234567" : "channel:C01234567",
        );
      } else {
        expect(eventOptions().deliveryContext).not.toHaveProperty("to", expect.any(String));
      }
      await expect(source?.reauthorize()).resolves.toEqual({ senderName: undefined });
      expect(resolveSessionKey).toHaveBeenCalledWith(
        expect.objectContaining({
          channelId: "C01234567",
          threadTs: threadId,
          interaction: "revalidate",
        }),
      );
      allowed = false;
      await expect(source?.reauthorize()).resolves.toBe(false);
    },
  );

  it("checks the Grid room's users even when only the session identifies the room", async () => {
    const userId = "U12345678";
    const { submit } = setupInteractions({
      installationIdentity: { kind: "enterprise", enterpriseId: "E1" },
      allowFrom: ["team:T11111111:user:U12345678"],
      channelsConfig: {
        "team:T11111111:channel:C01234567": { users: ["team:T11111111:user:U87654321"] },
      },
    });
    await submit(
      modalView(
        { callback_id: "openclaw:routing_form", app_installed_team_id: "T11111111" },
        { userId, sessionKey: "agent:main:slack:channel:team:t11111111:channel:c01234567" },
      ),
      userId,
    );
    expect(ack).toHaveBeenCalledOnce();
    expectNotCalled(dispatchPlugin, captureInteraction, enqueueEvent);
  });

  it("keeps a workspace DM modal on the same peer and thread across session key normalization", async () => {
    const { submit, resolveSessionKey } = setupInteractions();
    resolveSessionKey.mockImplementation(
      createMonitorTestContext({ cfg: { session: { dmScope: "per-channel-peer" } } })
        .resolveSlackSystemEventRoute,
    );
    const userId = "U12345678";
    const sessionKey = "agent:main:slack:direct:U12345678:thread:1777244748.777299";
    await submit(
      modalView(
        { callback_id: "openclaw:routing_form" },
        { userId, sessionKey, channelType: "im" },
      ),
      userId,
    );
    expectSessionEvent("main", sessionKey.toLowerCase(), userId);
    expect(eventOptions().deliveryContext).toMatchObject({
      to: "user:U12345678",
      threadId: "1777244748.777299",
    });
    await expect(captureInteraction.mock.calls[0]?.[2]?.reauthorize()).resolves.toBeTruthy();
  });

  it("does not redirect a Grid modal to a different agent after its room moves", async () => {
    const { close, resolveSessionKey } = setupInteractions({
      installationIdentity: { kind: "enterprise", enterpriseId: "E1" },
    });
    resolveSessionKey.mockImplementation(createMonitorTestContext().resolveSlackSystemEventRoute);
    await close(
      modalView(
        { callback_id: "openclaw:routing_form", app_installed_team_id: "T11111111" },
        {
          channelId: "C01234567",
          userId: "U12345678",
          sessionKey: "agent:previous:slack:channel:team:t11111111:channel:c01234567",
        },
      ),
      "U12345678",
    );
    expect(ack).toHaveBeenCalledOnce();
    expectNotCalled(dispatchPlugin, captureInteraction, enqueueEvent);
  });

  it("uses the authorized group DM type for a modal before the channel is cached", async () => {
    const { submit, resolveSessionKey } = setupInteractions(mpimPolicy());
    resolveSessionKey.mockImplementation(createMonitorTestContext().resolveSlackSystemEventRoute);
    await submit(
      modalView(
        { callback_id: "openclaw:routing_form" },
        { channelId: "G01234567", userId: "U_OWNER" },
      ),
      "U_OWNER",
    );
    expectSessionEvent("main", "agent:main:slack:group:g01234567", "U_OWNER");
    await expect(captureInteraction.mock.calls[0]?.[2]?.reauthorize()).resolves.toBeTruthy();
  });

  it.each([
    ["T11111111", "C87654321"],
    ["T22222222", "C01234567"],
  ])("drops a modal whose explicit room disagrees with session %s/%s", async (team, room) => {
    const teamId = "T11111111";
    const userId = "U12345678";
    const { ctx, submit } = setupInteractions({
      installationIdentity: { kind: "workspace", teamId },
    });
    Object.assign(ctx, { teamId });
    await submit(
      modalView(
        { callback_id: "openclaw:routing_form" },
        {
          sessionKey: `agent:main:slack:channel:team:${team}:channel:${room}:thread:1712345678.123456`,
          channelId: "C01234567",
          channelType: "channel",
          userId,
        },
      ),
      userId,
    );
    expect(ack).toHaveBeenCalledOnce();
    expectNotCalled(dispatchPlugin, captureInteraction, enqueueEvent);
  });

  it("does not route a modal for another workspace as a direct message", async () => {
    const teamId = "T11111111";
    const userId = "U12345678";
    const { ctx, close } = setupInteractions({
      installationIdentity: { kind: "workspace", teamId },
    });
    Object.assign(ctx, { teamId });
    await close(
      modalView(
        { callback_id: "openclaw:routing_form" },
        { sessionKey: "agent:main:slack:channel:team:t22222222:channel:c01234567", userId },
      ),
      userId,
    );
    expect(ack).toHaveBeenCalledOnce();
    expectNotCalled(captureInteraction, enqueueEvent, dispatchPlugin);
  });

  it("captures modal close events and enqueues view closed event", async () => {
    const { ctx, close, resolveSessionKey } = interactionContext();
    resolveSessionKey.mockImplementation(createMonitorTestContext().resolveSlackSystemEventRoute);
    const trackEvent = vi.fn();
    registerSlackInteractionEvents({ ctx: ctx as never, handleSlackMessage: vi.fn(), trackEvent });
    await close(
      modalView(
        {
          id: "V900",
          callback_id: "openclaw:deploy_form",
        },
        { sessionKey: "agent:main:slack:channel:C99", userId: "U900" },
      ),
      "U900",
      { team: { id: "T1" }, is_cleared: true },
    );
    expect(ack).toHaveBeenCalled();
    expect(routeInput(resolveSessionKey)).toEqual(["C99", "channel", "U900", undefined, undefined]);
    const options = eventOptions() as { sessionKey?: string };
    const payload = slackInteractionPayload();
    expectRecordFields(payload, {
      interactionType: "view_closed",
      isCleared: true,
      privateMetadata: "[redacted]",
    });
    expect(trackEvent).toHaveBeenCalledTimes(1);
    expect(options.sessionKey).toBe("agent:main:slack:channel:c99");
    expect(options).toMatchObject({ deliveryContext: { channel: "slack", accountId: "default" } });
    expectSessionEvent("main", "agent:main:slack:channel:c99", "U900");
    expect(captureInteraction.mock.calls[0]?.[2]?.context).toMatchObject({
      ChatType: "channel",
      ChatId: "C99",
      From: "slack:channel:C99",
    });
    expect(eventOptions().deliveryContext).not.toHaveProperty("to", expect.any(String));
  });

  it("sends a workspace-qualified reviewer for plugin buttons on workspace installs", async () => {
    currentMessage(approvalButtonBlocks("req-123", "plugin", "allow-once"));
    const { ctx, act } = interactionContext({
      installationIdentity: { kind: "workspace", teamId: "T11111111" },
      cfg: {
        approvals: { plugin: { slack: { approvers: ["team:T11111111:user:U123OWNER"] } } },
        channels: { slack: { allowFrom: ["U999LEGACY"] } },
      },
    });
    Object.assign(ctx, { teamId: "T11111111" });
    registerSlackInteractionEvents({ ctx: ctx as never, handleSlackMessage: vi.fn() });
    await act(
      {
        user: { id: "U123OWNER" },
        team: { id: "T11111111" },
        channel: { id: "C11111111" },
        container: { channel_id: "C11111111", message_ts: "100.200" },
        message: { ts: "100.200", text: "Plugin approval required", blocks: [] },
      },
      button(
        "openclaw:approval_button:1:1",
        "plugin_actions",
        'openclaw:approval:v1:{"approvalId":"req-123","approvalKind":"plugin","decision":"allow-once"}',
        "Allow once",
      ),
      { respond },
    );
    expect(resolveApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        approvalId: "req-123",
        approvalKind: "plugin",
        senderId: "team:T11111111:user:U123OWNER",
      }),
    );
  });

  async function clickLinkButton(actionId: string, value?: string) {
    const { app, act } = setupInteractions();
    await act(actionBody(buttonMessage("reply_actions", actionId)), {
      type: "button",
      action_id: actionId,
      block_id: "reply_actions",
      url: "https://example.com/app",
      ...(value ? { value } : {}),
      text: plainText("Launch"),
    });
    return app;
  }

  it.each([
    { name: "current", actionId: "openclaw:reply_link:1:1", value: undefined },
    { name: "additional session", actionId: "openclaw:session_link:1", value: undefined },
    { name: "legacy", actionId: "openclaw:reply_button:1:1", value: "/approve req-1 allow-once" },
  ])("ignores $name Slack callbacks emitted for link-only reply buttons", async (testCase) => {
    const app = await clickLinkButton(testCase.actionId, testCase.value);
    expectNotCalled(resolveApproval, dispatchPlugin, enqueueEvent, app.client.chat.update);
  });

  it("routes unrelated buttons that only share the session-link prefix", async () => {
    await clickLinkButton("openclaw:session_linked");
    expect(dispatchPlugin).toHaveBeenCalled();
  });
});
