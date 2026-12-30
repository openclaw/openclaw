import { createChannelPairingController } from "openclaw/plugin-sdk/channel-pairing";
import {
  createPluginRuntimeMock,
  expectPairingReplyText,
} from "openclaw/plugin-sdk/channel-test-helpers";
import { buildPairingReply } from "openclaw/plugin-sdk/conversation-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import type * as SessionTranscriptRuntime from "openclaw/plugin-sdk/session-transcript-runtime";
import { createMockIncomingRequest, createMockServerResponse } from "openclaw/plugin-sdk/test-env";
import { withinTest } from "openclaw/plugin-sdk/test-fixtures";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { expect, it, onTestFinished, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  authorize: vi.fn(),
  buildEventPlan: vi.fn(),
  buildPreparedModelsProviderData: vi.fn(),
  deliverReply: vi.fn(),
  dispatch: vi.fn(),
  parseContext: vi.fn(),
  registerRoute: vi.fn(
    (_params: Parameters<typeof import("./runtime-api.js").registerPluginHttpRoute>[0]) => () => {},
  ),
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
  registerPluginHttpRoute: mocks.registerRoute,
}));

import { resolveMattermostAccount } from "./accounts.js";
import { createMattermostClient } from "./client.js";
import { buildButtonAttachments, setInteractionSecret } from "./interactions.js";
import { registerMattermostInteractions } from "./monitor-interactions.js";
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
      cfg: {},
      channelId: "channel-1",
      channelInfo: { id: "channel-1", team_id: "team-1", type: "O" },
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

it("keeps a picker on its admitted route while channel preparation waits", async ({ signal }) => {
  onTestFinished(clearRuntimeConfigSnapshot);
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
  const lookupStarted = createDeferred<void>();
  const releaseLookup = createDeferred<void>();
  let firstLookup = true;
  resources.resolveChannelInfo = async () => {
    if (firstLookup) {
      firstLookup = false;
      lookupStarted.resolve();
      await releaseLookup.promise;
    }
    return { id: "dm-1", type: "D" };
  };
  const { buildMattermostEventPlan, createMattermostRoutingConfigReader } =
    await vi.importActual<typeof import("./monitor-event-plan.js")>("./monitor-event-plan.js");
  setRuntimeConfigSnapshot(cfg, cfg);
  resources.updateModelPickerPost = async () => ({});
  const monitor: MattermostMonitorContext = {
    account: resolveMattermostAccount({ cfg }),
    cfg,
    readConfig: createMattermostRoutingConfigReader(cfg),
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
  mocks.buildEventPlan.mockReset().mockImplementation(buildMattermostEventPlan);
  mocks.buildPreparedModelsProviderData.mockResolvedValue({ providers: [] });
  setInteractionSecret("default", "fixture-token");
  const attachments = buildButtonAttachments({
    callbackUrl: "https://gateway.example/callback",
    accountId: "default",
    buttons: [
      {
        id: "models",
        name: "Models",
        context: { __openclaw_channel_id: "dm-1" },
      },
    ],
  });
  vi.spyOn(client, "request").mockResolvedValue({
    id: "picker-1",
    channel_id: "dm-1",
    message: "picker",
    props: { attachments },
  });
  registerMattermostInteractions({
    monitor,
    interactionPath: "/mattermost/interactions/default",
    allowedSourceIps: ["127.0.0.1"],
    handleModelPickerInteraction: createMattermostModelPickerInteractionHandler(monitor),
  });
  const route = mocks.registerRoute.mock.calls.at(-1)![0];
  const request = async () => {
    const req = createMockIncomingRequest([
      JSON.stringify({
        channel_id: "dm-1",
        post_id: "picker-1",
        team_id: "team-1",
        user_id: "user-1",
        user_name: "tester",
        context: attachments[0]!.actions[0]!.integration.context,
      }),
    ]);
    req.method = "POST";
    Object.defineProperty(req.socket, "remoteAddress", { value: "127.0.0.1" });
    const res = createMockServerResponse();
    await route.handler(req, res);
    expect(res.statusCode).toBe(200);
    return res;
  };
  const isolated: MattermostMonitorContext["cfg"] = {
    ...cfg,
    session: { ...cfg.session, dmScope: "per-channel-peer" },
  };
  setRuntimeConfigSnapshot(isolated, isolated);
  const pending = request();
  try {
    await withinTest(lookupStarted.promise, signal);
    const rebound: MattermostMonitorContext["cfg"] = {
      ...isolated,
      bindings: [{ agentId: "ops", match: { channel: "mattermost", accountId: "default" } }],
    };
    setRuntimeConfigSnapshot(rebound, rebound);
  } finally {
    releaseLookup.resolve();
    await pending;
  }
  expect(mocks.recordDeliveredCommandExchange).toHaveBeenCalledWith(
    expect.objectContaining({
      agentId: "chat",
      sessionKey: "agent:chat:mattermost:direct:user-1",
      replyText: "No models available.",
    }),
  );
  await request();
  expect(
    mocks.recordDeliveredCommandExchange.mock.calls.map(([entry]) => [
      entry.agentId,
      entry.sessionKey,
    ]),
  ).toEqual([
    ["chat", "agent:chat:mattermost:direct:user-1"],
    ["ops", "agent:ops:mattermost:direct:user-1"],
  ]);
});
