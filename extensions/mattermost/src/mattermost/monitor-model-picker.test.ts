import { createChannelPairingController } from "openclaw/plugin-sdk/channel-pairing";
import {
  createPluginRuntimeMock,
  expectPairingReplyText,
} from "openclaw/plugin-sdk/channel-test-helpers";
import { buildPairingReply } from "openclaw/plugin-sdk/conversation-runtime";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import type * as SessionTranscriptRuntime from "openclaw/plugin-sdk/session-transcript-runtime";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { expect, it, onTestFinished, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  authorize: vi.fn(),
  buildEventPlan: vi.fn(),
  buildPreparedModelsProviderData: vi.fn(),
  deliverReply: vi.fn(),
  dispatch: vi.fn(),
  parseContext: vi.fn(),
  runDetachedWebhookWork: vi.fn(),
  recordDeliveredCommandExchange: vi.fn(
    async (
      _params: Parameters<typeof SessionTranscriptRuntime.recordDeliveredCommandExchange>[0],
    ) => ({ ok: true }),
  ),
}));

vi.mock("openclaw/plugin-sdk/webhook-request-guards", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/webhook-request-guards")>()),
  runDetachedWebhookWork: mocks.runDetachedWebhookWork,
}));

vi.mock("openclaw/plugin-sdk/session-transcript-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof SessionTranscriptRuntime>()),
  recordDeliveredCommandExchange: mocks.recordDeliveredCommandExchange,
}));

vi.mock("./model-picker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-picker.js")>()),
  parseMattermostModelPickerContext: mocks.parseContext,
  resolveMattermostModelPickerCurrentModel: async () => "openai/gpt-5.4",
}));

vi.mock("./monitor-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./monitor-auth.js")>()),
  authorizeMattermostCommandInvocation: mocks.authorize,
}));

vi.mock("./monitor-event-plan.js", () => ({
  buildMattermostEventPlan: mocks.buildEventPlan,
}));

vi.mock("./reply-delivery.js", () => ({
  deliverMattermostReplyPayload: mocks.deliverReply,
}));

vi.mock("./runtime-api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./runtime-api.js")>()),
  buildPreparedModelsProviderData: mocks.buildPreparedModelsProviderData,
}));

import { resolveMattermostAccount } from "./accounts.js";
import { createMattermostClient } from "./client.js";
import {
  buildButtonProps,
  createMattermostInteractionHandler,
  setInteractionSecret,
} from "./interactions.js";
import { createMattermostModelPickerInteractionHandler } from "./monitor-model-picker.js";
import { createMattermostMonitorResources } from "./monitor-resources.js";
import type { MattermostMonitorContext } from "./monitor-types.js";

const scenarios = [
  { action: "providers", catalogStatus: "ready" },
  { action: "list", catalogStatus: "ready" },
  { action: "select", catalogStatus: "ready" },
  { action: "select", catalogStatus: "empty" },
  ...["removed-model", "unlisted-provider"].map((catalogStatus) => ({
    action: "select",
    catalogStatus,
  })),
];
const replyToId = "interaction:picker-post-1:select:openai/gpt-5.4";
it.each(scenarios)(
  "handles the $action picker with $catalogStatus catalog availability",
  async ({ action, catalogStatus }) => {
    vi.clearAllMocks();
    mocks.authorize.mockResolvedValue({
      ok: true,
      commandAuthorized: true,
      channelInfo: { id: "channel-1", team_id: "team-1", type: "O" },
    });
    mocks.deliverReply.mockResolvedValue({
      outcome: "text",
      visibleReplySent: true,
      messageIds: ["confirmation-1"],
      content: "model updated",
    });
    mocks.buildEventPlan.mockResolvedValue({
      channelId: "channel-1",
      channelDisplay: "Lifecycle",
      kind: "channel",
      roomLabel: "#lifecycle",
      route: { agentId: "main", dmScope: "per-peer", sessionKey: "agent:main:mm" },
      thread: { sessionKey: "agent:main:mm", effectiveReplyToId: undefined },
      to: "channel:channel-1",
      turn: () => ({}),
      buildContext: (turn: Record<string, unknown>) => turn,
      createReplyPlan: () => ({
        replyOptions: {},
        replyPipeline: {},
        tableMode: "off",
        textLimit: 4000,
      }),
    });
    mocks.dispatch.mockImplementation(
      async (
        params: Parameters<MattermostMonitorContext["core"]["channel"]["inbound"]["dispatch"]>[0],
      ) => {
        await params.delivery.deliver({ text: "model updated", replyToId }, { kind: "final" });
        return {};
      },
    );
    const order: string[] = [];
    const hasModels = catalogStatus !== "empty";
    const mixedSelection = action === "select" && !hasModels;
    const refreshWarning =
      catalogStatus === "ready" ? undefined : "Some models could not be refreshed.";
    mocks.parseContext.mockReturnValue({
      action,
      ownerUserId: "user-1",
      provider: mixedSelection ? "OpenAI" : "openai",
      model: mixedSelection ? " GPT-5.4 " : "gpt-5.4",
      page: 0,
    });
    mocks.buildPreparedModelsProviderData.mockImplementationOnce(async () => {
      order.push("load");
      return {
        providers: hasModels
          ? [catalogStatus === "unlisted-provider" ? "anthropic" : "openai"]
          : [],
        byProvider: new Map(
          hasModels
            ? [["openai", new Set([catalogStatus === "removed-model" ? "gpt-4.1" : "gpt-5.4"])]]
            : [],
        ),
        modelNames: new Map(),
        modelCatalog: [],
        resolvedDefault: { provider: "openai", model: "gpt-5.4" },
        refreshWarning,
      };
    });
    let detachedRun: (() => Promise<void>) | undefined;
    mocks.runDetachedWebhookWork.mockImplementation((run: () => Promise<void>) => {
      order.push("detach");
      detachedRun = run;
      return Promise.resolve();
    });
    const updateModelPickerPost = vi.fn<
      MattermostMonitorContext["resources"]["updateModelPickerPost"]
    >(async () => {
      expect(mocks.recordDeliveredCommandExchange).not.toHaveBeenCalled();
      order.push("update");
      return {};
    });
    const monitor = {
      account: { accountId: "default", config: {} },
      cfg: {},
      core: {
        channel: {
          commands: { shouldHandleTextCommands: vi.fn(() => true) },
          inbound: { dispatch: mocks.dispatch },
          text: {
            convertMarkdownTables: vi.fn((text: string) => text),
            hasControlCommand: vi.fn(() => true),
          },
        },
      },
      pairing: { readAllowFromStore: vi.fn(async () => []) },
      resources: {
        resolveChannelInfo: vi.fn(async () => ({ id: "channel-1", type: "O" })),
        updateModelPickerPost,
      },
      runtime: { error: vi.fn() },
    } as unknown as MattermostMonitorContext;
    const handler = createMattermostModelPickerInteractionHandler(monitor);

    const response = await handler({
      payload: {
        channel_id: "channel-1",
        post_id: "picker-post-1",
        team_id: "team-1",
        user_id: "user-1",
        ...(catalogStatus === "empty" ? {} : { trigger_id: `trigger-${action}` }),
      },
      userName: "tester",
      context: {},
      post: { id: "picker-post-1", channel_id: "channel-1", message: "picker" },
    });

    expect(mocks.dispatch).not.toHaveBeenCalled();
    if (catalogStatus === "removed-model" || catalogStatus === "unlisted-provider") {
      expect(response).toEqual({
        ephemeral_text: "That model is no longer available: openai/gpt-5.4",
      });
      expect(order).toEqual(["load"]);
      expect(mocks.recordDeliveredCommandExchange).not.toHaveBeenCalled();
      return;
    }
    expect(response).toEqual({});
    const selectsModel = action === "select" && hasModels;
    const visibleText = !hasModels
      ? "No models available."
      : selectsModel
        ? "Select a model to switch immediately."
        : action === "list"
          ? "Select a model"
          : "Select a provider";
    if (selectsModel) {
      expect(order).toEqual(["load", "detach"]);
      await detachedRun?.();
      expect(mocks.deliverReply).toHaveBeenCalledWith(
        expect.objectContaining({ channelId: "channel-1", replyToId: "picker-post-1" }),
      );
    } else {
      expect(detachedRun).toBeUndefined();
    }
    expect(order).toEqual(selectsModel ? ["load", "detach", "update"] : ["load", "update"]);
    const sent = updateModelPickerPost.mock.calls[0]?.[0];
    expect(sent?.message).toContain(visibleText);
    expect(sent?.message.includes("Some models could not be refreshed.")).toBe(
      refreshWarning !== undefined,
    );
    if (hasModels) {
      expect(JSON.stringify(sent?.buttons)).toContain(
        action === "list" || selectsModel ? '"model":"gpt-5.4"' : '"provider":"openai"',
      );
    }
    expect(mocks.recordDeliveredCommandExchange.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: "agent:main:mm",
      commandText:
        action === "select"
          ? mixedSelection
            ? "/model OpenAI/ GPT-5.4 "
            : "/model openai/gpt-5.4"
          : action === "list"
            ? "/models openai"
            : "/models",
      commandId:
        action === "select"
          ? '["mattermost","default","channel:channel-1","interaction:picker-post-1:select:openai/gpt-5.4"]'
          : catalogStatus === "empty"
            ? expect.stringMatching(/^mattermost:default:channel-1:picker-post-1:/)
            : `mattermost:default:channel-1:trigger-${action}`,
      replyText: expect.stringContaining(visibleText),
    });
  },
);

it.each([
  { code: "PAIR1234", pairing: true },
  { code: "", pairing: false },
])("answers a DM pairing picker action with code=$code", async ({ code, pairing }) => {
  vi.clearAllMocks();
  mocks.parseContext.mockReturnValue({ action: "providers", ownerUserId: "user-1" });
  mocks.authorize.mockResolvedValue({ ok: false, denyReason: "dm-pairing" });
  mocks.buildEventPlan.mockResolvedValue({ turn: () => ({}) });
  const buildReply = vi.fn(buildPairingReply);
  const monitor = {
    account: { accountId: "default", config: {} },
    cfg: {},
    core: {
      channel: {
        commands: { shouldHandleTextCommands: vi.fn(() => true) },
        pairing: { buildPairingReply: buildReply },
        text: { hasControlCommand: vi.fn(() => true) },
      },
    },
    pairing: {
      readAllowFromStore: vi.fn(async () => []),
      upsertPairingRequest: vi.fn(async () => ({ code, created: false })),
    },
    resources: {
      resolveChannelInfo: vi.fn(async () => ({ id: "channel-1", type: "D" })),
      updateModelPickerPost: vi.fn(),
    },
    runtime: { error: vi.fn() },
  } as unknown as MattermostMonitorContext;

  const response = await createMattermostModelPickerInteractionHandler(monitor)({
    payload: {
      channel_id: "channel-1",
      post_id: "picker-post-1",
      user_id: "user-1",
    },
    userName: "tester",
    context: {},
    post: { id: "picker-post-1", channel_id: "channel-1", message: "picker" },
  });

  if (pairing) {
    expectPairingReplyText(response?.ephemeral_text ?? "", {
      channel: "mattermost",
      idLine: "Your Mattermost user id: user-1",
      code,
    });
    expect(buildReply).toHaveBeenCalledOnce();
  } else {
    expect(response?.ephemeral_text).toContain("DM pairing is full");
    expect(response?.ephemeral_text).toContain("no pairing request was saved");
    expect(response?.ephemeral_text).not.toContain("pairing approve");
    expect(buildReply).not.toHaveBeenCalled();
  }
  expect(mocks.dispatch).not.toHaveBeenCalled();
});

it("records a DM picker against its conversation's agent", async () => {
  vi.clearAllMocks();
  const state = await createOpenClawTestState({
    label: "mattermost-picker-route",
    applyEnv: false,
  });
  onTestFinished(() => state.cleanup());
  const cfg: MattermostMonitorContext["cfg"] = {
    agents: { ownership: "explicit", entries: { chat: {}, ops: {} } },
    session: { store: state.path("{agentId}", "sessions.json") },
    bindings: [
      { agentId: "chat", match: { channel: "mattermost", accountId: "default" } },
      { agentId: "ops", match: { channel: "mattermost", teamId: "team-1" } },
    ],
  };
  const core = createPluginRuntimeMock();
  core.channel.routing.resolveAgentRoute = resolveAgentRoute;
  const client = createMattermostClient({
    baseUrl: "https://mattermost.example",
    botToken: "fixture-token",
  });
  const resources = createMattermostMonitorResources({
    accountId: "default",
    callbackUrl: "https://gateway.example/callback",
    client,
    logger: {},
    mediaMaxBytes: 1024,
    saveRemoteMedia: async () => ({ path: state.path("media") }),
    mediaKindFromMime: () => null,
  });
  resources.resolveChannelInfo = async () => ({ id: "dm-1", type: "D" });
  resources.updateModelPickerPost = async () => ({});
  const monitor: MattermostMonitorContext = {
    account: resolveMattermostAccount({ cfg }),
    cfg,
    core,
    client,
    resources,
    pairing: createChannelPairingController({ core, channel: "mattermost", accountId: "default" }),
    botUserId: "bot-1",
    groupPolicy: "allowlist",
    runtime: { log: () => {}, error: () => {}, exit: () => {} },
    logDebugMessage: () => {},
    logVerboseMessage: () => {},
  };
  mocks.parseContext.mockReturnValue({ action: "providers", ownerUserId: "user-1" });
  mocks.authorize.mockResolvedValue({ ok: true, commandAuthorized: true });
  const { buildMattermostEventPlan } =
    await vi.importActual<typeof import("./monitor-event-plan.js")>("./monitor-event-plan.js");
  mocks.buildEventPlan.mockImplementationOnce(buildMattermostEventPlan);
  mocks.buildPreparedModelsProviderData.mockResolvedValueOnce({ providers: [] });
  await createMattermostModelPickerInteractionHandler(monitor)({
    payload: { channel_id: "dm-1", post_id: "picker-1", team_id: "team-1", user_id: "user-1" },
    userName: "tester",
    context: {},
    post: { id: "picker-1", channel_id: "dm-1", message: "picker" },
  });
  expect(mocks.recordDeliveredCommandExchange).toHaveBeenCalledWith(
    expect.objectContaining({
      agentId: "chat",
      sessionKey: "agent:chat:main",
      replyText: "No models available.",
    }),
  );
});

it.each([503, 404])(
  "returns a safe picker retry after channel cache expiry and HTTP %s",
  async (status) => {
    vi.clearAllMocks();
    const actualPicker =
      await vi.importActual<typeof import("./model-picker.js")>("./model-picker.js");
    const actualPlan =
      await vi.importActual<typeof import("./monitor-event-plan.js")>("./monitor-event-plan.js");
    mocks.parseContext.mockImplementation(actualPicker.parseMattermostModelPickerContext);
    mocks.buildEventPlan.mockImplementation(actualPlan.buildMattermostEventPlan);
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
    onTestFinished(() => now.mockRestore());
    let channelStatus = 200;
    const requests: Array<{ method: string; url: string }> = [];
    const accountId = "expired-picker";
    setInteractionSecret(accountId, "synthetic-test-token");
    const props = buildButtonProps({
      accountId,
      channelId: "channel-1",
      callbackUrl: "http://localhost/callback",
      buttons: [
        {
          id: "picker-action",
          text: "Select model",
          context: {
            oc_model_picker: true,
            action: "select",
            ownerUserId: "user-1",
            provider: "openai",
            model: "gpt-5.4",
            page: 1,
          },
        },
      ],
    });
    const attachments = props?.attachments as Array<{
      actions: Array<{ integration: { context: Record<string, unknown> } }>;
    }>;
    const context = attachments[0]!.actions[0]!.integration.context;
    const post = { id: "picker-post", channel_id: "channel-1", message: "Pick a model", props };
    const channel = { id: "channel-1", type: "O" };
    await withServer(
      (req, res) => {
        requests.push({ method: req.method!, url: req.url! });
        const lookup = req.url === "/api/v4/channels/channel-1";
        res.writeHead(lookup ? channelStatus : 200, { "content-type": "application/json" });
        res.end(
          JSON.stringify(
            lookup ? (channelStatus === 200 ? channel : { message: "lookup unavailable" }) : post,
          ),
        );
      },
      async (baseUrl) => {
        const client = createMattermostClient({
          baseUrl,
          botToken: "synthetic-test-token",
          allowPrivateNetwork: true,
        });
        const resources = createMattermostMonitorResources({
          accountId,
          callbackUrl: "http://localhost/callback",
          client,
          logger: {},
          mediaMaxBytes: 1024,
          saveRemoteMedia: vi.fn(),
          mediaKindFromMime: () => null,
        });
        await expect(resources.resolveChannelInfo("channel-1")).resolves.toEqual(channel);
        now.mockReturnValue(310_001);
        channelStatus = status;
        const monitor = {
          account: { accountId, config: {} },
          cfg: {},
          resources,
          logVerboseMessage: () => {},
        } as unknown as MattermostMonitorContext;
        const handle = createMattermostInteractionHandler({
          client,
          accountId,
          handleInteraction: createMattermostModelPickerInteractionHandler(monitor),
        });
        await withServer(
          (req, res) => {
            void handle(req, res).catch((error: unknown) => {
              res.writeHead(500).end(String(error));
            });
          },
          async (callbackUrl) => {
            const invoke = (userId: string) =>
              fetch(callbackUrl, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  channel_id: "channel-1",
                  post_id: "picker-post",
                  user_id: userId,
                  context,
                }),
              });
            const denied = await invoke("another-user");
            expect(denied.status).toBe(200);
            expect(await denied.json()).toEqual({
              ephemeral_text: "Only the person who opened this picker can use it.",
            });
            const response = await invoke("user-1");
            const body = await response.json();
            expect(response.status).toBe(200);
            expect(body).toEqual({
              ephemeral_text:
                "Temporary error: unable to determine channel type. Please try again.",
            });
            expect(mocks.authorize).not.toHaveBeenCalled();
            expect(mocks.buildPreparedModelsProviderData).not.toHaveBeenCalled();
            expect(mocks.runDetachedWebhookWork).not.toHaveBeenCalled();
            expect(mocks.dispatch).not.toHaveBeenCalled();
            expect(requests.every((request) => request.method === "GET")).toBe(true);
            expect(
              requests.filter((request) => request.url === "/api/v4/channels/channel-1"),
            ).toHaveLength(2);
          },
        );
      },
    );
  },
);
