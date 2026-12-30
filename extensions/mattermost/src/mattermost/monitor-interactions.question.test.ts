import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createMockIncomingRequest, createMockServerResponse } from "openclaw/plugin-sdk/test-env";
import { beforeEach, expect, it, vi } from "vitest";
import { resolveMattermostAccount } from "./accounts.js";
import type { MattermostModelPickerInteractionHandler } from "./monitor-model-picker.js";

const resolveOptionMock = vi.hoisted(() => vi.fn());
const authorizeMock = vi.hoisted(() => vi.fn());
type InteractionOptions = Parameters<
  typeof import("./interactions.js").createMattermostInteractionHandler
>[0];
const createInteractionHandlerMock = vi.hoisted(() =>
  vi.fn((_options: InteractionOptions) => async () => {}),
);
const registerRouteMock = vi.hoisted(() =>
  vi.fn(
    (_options: Parameters<typeof import("./runtime-api.js").registerPluginHttpRoute>[0]) =>
      () => {},
  ),
);

vi.mock("openclaw/plugin-sdk/question-gateway-runtime", () => ({
  questionGatewayRuntime: { resolveOption: resolveOptionMock },
}));
vi.mock("./monitor-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./monitor-auth.js")>()),
  authorizeMattermostCommandInvocation: authorizeMock,
}));
vi.mock("./interactions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./interactions.js")>()),
  createMattermostInteractionHandler: createInteractionHandlerMock,
}));
const dispatchReplyMock = vi.hoisted(() => vi.fn());
vi.mock("./monitor-interaction-dispatch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./monitor-interaction-dispatch.js")>()),
  dispatchMattermostInteractionReply: dispatchReplyMock,
}));
vi.mock("./runtime-api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./runtime-api.js")>()),
  registerPluginHttpRoute: registerRouteMock,
}));

const { registerMattermostInteractions } = await import("./monitor-interactions.js");

const QUESTION_ID = "ask_0123456789abcdef0123456789abcdef";

const resolveChannelInfoMock = vi.fn(async () => ({ id: "chan-1", type: "O" }));

const error = vi.fn();
const picker = vi.fn<MattermostModelPickerInteractionHandler>(async () => null);
const denied = { ok: false, denyReason: "channel-no-allowlist", roomLabel: "#town-square" };
function captureHandlers(readConfig?: () => OpenClawConfig) {
  const policyCfg: OpenClawConfig = {
    channels: { mattermost: { accounts: { main: {} } } },
  };
  registerMattermostInteractions({
    monitor: {
      account: { accountId: "main", config: {} },
      cfg: policyCfg,
      readConfig,
      client: { baseUrl: "https://receiving.example.test", token: "receiving-token" },
      core: {
        channel: {
          commands: { shouldHandleTextCommands: () => true },
          routing: {
            resolveAgentRoute: () => ({ agentId: "main", sessionKey: "agent:main:main" }),
          },
          inbound: { buildContext: buildChannelInboundEventContext },
        },
      },
      pairing: { readAllowFromStore: async () => [] },
      resources: { resolveChannelInfo: resolveChannelInfoMock },
      runtime: { error, log: vi.fn() },
      botUserId: "bot",
    },
    interactionPath: "/mattermost/interactions/main",
    allowedSourceIps: ["127.0.0.1"],
    handleModelPickerInteraction: picker,
  } as never);
  const registration = registerRouteMock.mock.calls.at(-1)?.[0];
  if (!registration) {
    throw new Error("registration did not supply an HTTP handler");
  }
  const nextRequest = () => {
    void registration.handler(createMockIncomingRequest([]), createMockServerResponse());
    const options = createInteractionHandlerMock.mock.calls.at(-1)?.[0];
    if (
      !options?.handleInteraction ||
      !options.authorizeButtonClick ||
      !options.dispatchButtonClick
    ) {
      throw new Error("registration did not supply interaction handlers");
    }
    return {
      dispatch: options.handleInteraction,
      authorize: options.authorizeButtonClick,
      click: options.dispatchButtonClick,
    };
  };
  return { ...nextRequest(), nextRequest, policyCfg };
}
let handlers: ReturnType<typeof captureHandlers>;
function expectPrompt(response: Awaited<ReturnType<typeof handlers.dispatch>>, text: string) {
  expect(response).toEqual({ ephemeral_text: text });
}

function questionInteraction(context: Record<string, unknown> = questionContext) {
  return {
    payload: { channel_id: "chan-1", post_id: "post-1", user_id: "user-1" },
    userName: "ada",
    actionId: "question-1",
    actionName: "production",
    originalMessage: "Which environment?",
    context,
    post: { id: "post-1", message: "Which environment?" },
  } as never;
}

const submit = () => handlers.dispatch(questionInteraction());

const questionContext = {
  oc_question: true,
  question_id: QUESTION_ID,
  option_index: 1,
};

it.each(["question", "model picker"])(
  "keeps startup policy and captures routing once for a %s request",
  async (kind) => {
    const admitted: OpenClawConfig = {
      session: { dmScope: "per-channel-peer" },
      channels: {
        mattermost: {
          accounts: {
            main: { baseUrl: "https://replacement.example.test", botToken: "replacement-token" },
          },
        },
      },
    };
    const replacement: OpenClawConfig = { ...admitted, session: { dmScope: "main" } };
    let published = admitted;
    const readConfig = vi.fn(() => published);
    const request = captureHandlers(readConfig);
    const click = {
      payload: { channel_id: "chan-1", post_id: "post-1", user_id: "user-1" },
      post: { id: "post-1" },
      actionId: "question-1",
    };
    await request.authorize(click);
    expect(authorizeMock.mock.calls.at(-1)![0].cfg).toBe(request.policyCfg);
    published = replacement;
    const interaction = questionInteraction(kind === "question" ? questionContext : {});
    await request.dispatch(interaction);
    const eventCfg: OpenClawConfig =
      kind === "question"
        ? resolveOptionMock.mock.calls.at(-1)![0].cfg
        : picker.mock.calls.at(-1)![1]!;
    expect(eventCfg.session).toBe(admitted.session);
    expect(resolveMattermostAccount({ cfg: eventCfg, accountId: "main" })).toMatchObject({
      baseUrl: "https://receiving.example.test",
      botToken: "receiving-token",
    });
    if (kind === "question") {
      expect(resolveOptionMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ cfg: eventCfg }),
      );
    } else {
      expect(picker).toHaveBeenLastCalledWith(interaction, eventCfg);
    }
    expect(readConfig).toHaveBeenCalledOnce();
    const next = request.nextRequest();
    await next.authorize(click);
    await next.dispatch(interaction);
    const nextCfg: OpenClawConfig =
      kind === "question"
        ? resolveOptionMock.mock.calls.at(-1)![0].cfg
        : picker.mock.calls.at(-1)![1]!;
    expect(nextCfg.session).toBe(replacement.session);
    expect(nextCfg).not.toBe(eventCfg);
    if (kind === "question") {
      expect(resolveOptionMock).toHaveBeenLastCalledWith(expect.objectContaining({ cfg: nextCfg }));
    } else {
      expect(picker).toHaveBeenLastCalledWith(interaction, nextCfg);
    }
    expect(readConfig).toHaveBeenCalledTimes(2);
    expect(authorizeMock.mock.calls.every(([params]) => params.cfg === request.policyCfg)).toBe(
      true,
    );
  },
);

beforeEach(() => {
  vi.clearAllMocks();
  resolveOptionMock.mockReset().mockResolvedValue({ status: "answered" });
  authorizeMock.mockReset().mockResolvedValue({ ok: true, roomLabel: "#town-square" });
  picker.mockReset().mockResolvedValue(null);
  handlers = captureHandlers();
});

it("submits the clicked option to the question Gateway and retires the prompt", async () => {
  const response = await submit();
  expect(resolveOptionMock).toHaveBeenCalledTimes(1);
  expect([resolveOptionMock.mock.calls[0]?.[0], authorizeMock.mock.calls[0]?.[0]]).toMatchObject([
    {
      questionId: QUESTION_ID,
      optionIndex: 1,
      version: 2,
      caller: { channelId: "mattermost", accountId: "main", senderId: "user-1" },
    },
    { senderId: "user-1", channelId: "chan-1", hasControlCommand: false },
  ]);
  expect(response).toEqual({
    ephemeral_text: "Answer submitted.",
    update: {
      message: "Which environment?",
      props: { attachments: [{ text: "✓ **production** selected by @ada" }] },
    },
  });
  expect(picker).not.toHaveBeenCalled();
  expect(authorizeMock).toHaveBeenCalledTimes(1);
  expect(resolveChannelInfoMock).toHaveBeenCalledWith("chan-1");
});

it("refuses a click current policy denies, before any Gateway I/O", async () => {
  authorizeMock.mockResolvedValue(denied);
  const response = await submit();
  expect(resolveOptionMock).not.toHaveBeenCalled();
  expectPrompt(response, "OpenClaw ignored this action for #town-square.");
});

it("leaves the post untouched when the transport refuses a click", async () => {
  authorizeMock.mockResolvedValue(denied);
  const result = await handlers.authorize({
    payload: { channel_id: "chan-1", user_id: "mallory", user_name: "mallory" },
    post: { id: "post-1", message: "Which environment?", props: { attachments: [] } },
  } as never);

  expect(result).toEqual({
    ok: false,
    response: { ephemeral_text: "OpenClaw ignored this action for #town-square." },
  });
});

it("refuses a click whose access is lost while the Gateway read is in flight", async () => {
  resolveOptionMock.mockImplementation(async (params: { authorize?: () => unknown }) => {
    authorizeMock.mockResolvedValue(denied);
    return (await params.authorize?.()) === false ? { status: "denied" } : { status: "answered" };
  });

  expectPrompt(await submit(), "OpenClaw ignored this action for #town-square.");
});

it.each(["terminal", "gateway failure"] as const)("keeps the prompt after %s", async (state) => {
  if (state === "terminal") {
    resolveOptionMock.mockResolvedValue({ status: "already-terminal", reason: "already-terminal" });
  } else {
    resolveOptionMock.mockRejectedValue(new Error("gateway down"));
  }
  expectPrompt(
    await submit(),
    state === "terminal" ? "This question was already answered." : "Could not submit this answer.",
  );
  if (state === "gateway failure") {
    expect(error).toHaveBeenCalledWith(expect.stringContaining("gateway down"));
  }
});

it("still hands every other click to the model picker", async () => {
  picker.mockResolvedValue({ ephemeral_text: "picker" });
  const response = await handlers.dispatch(
    questionInteraction({ callback_data: "deploy_approve" }),
  );
  expect(authorizeMock).not.toHaveBeenCalled();
  expect(resolveOptionMock).not.toHaveBeenCalled();
  expect(picker).toHaveBeenCalledTimes(1);
  expect(response?.ephemeral_text).toBe("picker");
});

it.each([true, false])("keeps button command access: %s", async (authorized) => {
  authorizeMock.mockResolvedValue({ ok: true, channelIngress: { commandAccess: { authorized } } });
  const authorization = await handlers.authorize({
    payload: { channel_id: "chan-1", post_id: "post-1", user_id: "user-1", user_name: "ada" },
    post: { id: "post-1" },
    actionId: "pickb",
  } as never);
  authorizeMock.mockResolvedValue(denied);
  await handlers.click({
    channelId: "chan-1",
    userId: "user-1",
    userName: "ada",
    actionId: "pickb",
    actionName: "Beta",
    callbackData: "::/pick b",
    postId: "post-1",
    post: { id: "post-1" },
    admitted: authorization.ok ? authorization.admitted : undefined,
  } as never);
  expect(authorizeMock).toHaveBeenCalledTimes(1);
  expect(dispatchReplyMock.mock.calls[0]?.[2]?.ctxPayload).toMatchObject({
    BodyForAgent: "callback_data: /pick b",
    BodyForCommands: "",
    CommandAuthorized: authorized,
  });
});
