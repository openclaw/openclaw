import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_VIEWER_PRESENCE_MAX_KEYS } from "../../../packages/gateway-protocol/src/schema/sessions-viewer-presence.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";

const sessionsListHandler = vi.hoisted(() =>
  vi.fn(async ({ respond }: GatewayRequestHandlerOptions) => {
    respond(true, { count: 1 }, undefined);
  }),
);

vi.mock("./sessions-read.js", () => ({ sessionsListHandler }));

const preloadShownChatModel = vi.hoisted(() =>
  vi.fn(async (_chat: { getConfig: () => OpenClawConfig; isShown?: () => boolean }) => {}),
);
vi.mock("../chat-open-preload.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../chat-open-preload.js")>()),
  preloadShownChatModel,
}));
// The caller's admitted operator role, which each preload holds until it ends.
const operator = vi.hoisted(() => ({ authority: { profileId: "viewer" }, release: vi.fn() }));
const admit = vi.hoisted(() => vi.fn(async (_input: unknown) => operator as unknown));
vi.mock("../operator-run-authority.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../operator-run-authority.js")>()),
  prepareGatewayOperatorRunAuthority: admit,
}));

import { callAgentHandler } from "./agents-mutate.test-support.js";
import { sessionSubscriptionHandlers } from "./sessions-subscriptions.js";
import type { GatewayRequestContext, GatewayRequestHandlerOptions } from "./types.js";

const subscribeSessionEvents = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  admit.mockImplementation(async () => operator);
});

// The only kind of server a preload starts.
const LOCAL_PROVIDERS = {
  providers: {
    local: { baseUrl: "http://127.0.0.1:8080/v1", models: [], localService: { command: "server" } },
  },
};

function request(
  method:
    | "sessions.viewers.set"
    | "sessions.viewers.focused"
    | "sessions.subscribe"
    | "sessions.newChat.shown",
  params: Record<string, unknown>,
  context: Partial<GatewayRequestContext> = { subscribeSessionEvents },
  connId: string | null = "control-ui-1",
) {
  const handler = expectDefined(sessionSubscriptionHandlers[method], method);
  return callAgentHandler(handler, method, params, {
    context: context as GatewayRequestContext,
    client: connId === null ? null : ({ connId } as never),
  });
}

function expectError(respond: ReturnType<typeof vi.fn>, code: string) {
  expectReply(respond, false, undefined, expect.objectContaining({ code }));
}
function expectReply(respond: ReturnType<typeof vi.fn>, ...args: unknown[]) {
  expect(respond).toHaveBeenCalledWith(...args);
}

function createContext(cfg?: OpenClawConfig, shownOnConnection: readonly string[] = []) {
  const config = cfg ?? {
    agents: { entries: { work: {} } },
    session: { mainKey: "home" },
    models: LOCAL_PROVIDERS,
  };
  const live = { config };
  const replace = vi.fn(
    (
      _connId: string,
      sessionKeys: readonly string[],
      _onShown?: (shownKeys: readonly string[]) => void,
    ): readonly string[] => [...new Set(sessionKeys)].toSorted(),
  );
  const isViewedBy = vi.fn(
    (connId: string, sessionKey: string) =>
      connId === "conn-viewer" && shownOnConnection.includes(sessionKey),
  );
  // Aborts when the Gateway starts to close.
  const closing = new AbortController().signal;
  const context = {
    getRuntimeConfig: () => live.config,
    sessionViewerPresence: { replace, isViewedBy },
    requestEntryLifetime: { signal: closing },
  } as unknown as GatewayRequestContext;
  return {
    config,
    live,
    context,
    closing,
    replace,
    declare: (body: Record<string, unknown>, connId = "conn-viewer") =>
      request("sessions.viewers.set", body, context, connId),
    focus: (body: Record<string, unknown>, connId: string | null = "conn-viewer") =>
      request("sessions.viewers.focused", body, context, connId),
    show: (body: Record<string, unknown>) =>
      request("sessions.newChat.shown", body, context, "conn-viewer"),
  };
}

describe("sessions.viewers.set", () => {
  it("canonicalizes and atomically replaces the connection set", async () => {
    const { declare, replace } = createContext();
    const respond = await declare(
      { sessionKeys: [" main ", "agent:work:other", "main"] },
      " conn-viewer ",
    );

    expect(replace.mock.calls[0]?.[0]).toBe("conn-viewer");
    expectReply(respond, true, { sessionKeys: ["agent:work:home", "agent:work:other"] }, undefined);
  });

  it("accepts an empty declaration and rejects malformed or oversized sets", async () => {
    const { declare, replace } = createContext();
    expectReply(await declare({ sessionKeys: [] }), true, { sessionKeys: [] }, undefined);

    expectError(await declare({ sessionKeys: [" "] }), "INVALID_REQUEST");

    const oversized = await declare({
      sessionKeys: Array.from(
        { length: SESSION_VIEWER_PRESENCE_MAX_KEYS + 1 },
        (_, index) => `session-${index}`,
      ),
    });
    expectError(oversized, "INVALID_REQUEST");
    expect(replace).toHaveBeenCalledTimes(1);
  });

  it("requires a live connection and declaration owner", async () => {
    expectError(
      await request("sessions.viewers.set", { sessionKeys: [] }, {}, null),
      "UNAVAILABLE",
    );
  });

  it("scopes bare viewer identities by explicit owner and rejects ambiguity", async () => {
    const { declare, replace } = createContext({
      agents: { ownership: "explicit", entries: { main: {}, work: {} } },
    });

    const selected = await declare({ sessionKeys: ["global"], agentId: "work" });
    expectReply(selected, true, { sessionKeys: ["agent:work:global"] }, undefined);

    replace.mockClear();
    const ambiguous = await declare({ sessionKeys: ["global"] });
    expect(replace).not.toHaveBeenCalled();
    expectError(ambiguous, "INVALID_REQUEST");
  });

  it("preloads only the chats a declaration newly shows, after answering", async () => {
    const { closing, declare, replace } = createContext(undefined, ["agent:work:other"]);
    await declare({ sessionKeys: ["main", "agent:work:other"] });
    expect(preloadShownChatModel).not.toHaveBeenCalled();
    expect(admit).not.toHaveBeenCalled();

    replace.mockImplementationOnce((_connId, sessionKeys, onShown) => {
      onShown?.(["agent:work:other"]);
      return sessionKeys;
    });
    const shown = await declare({ sessionKeys: ["main", "agent:work:other"] });

    expect(preloadShownChatModel.mock.calls).toEqual([
      [
        {
          getConfig: expect.any(Function),
          isShown: expect.any(Function),
          agentId: "work",
          sessionKey: "agent:work:other",
          operator: operator.authority,
          signal: closing,
        },
      ],
    ]);
    expect(shown.mock.invocationCallOrder[0]).toBeLessThan(
      preloadShownChatModel.mock.invocationCallOrder[0]!,
    );
  });
});

describe("the preloads a request starts", () => {
  /** Shows two chats on one request. */
  async function showTwo(
    context = createContext(undefined, ["agent:work:home", "agent:work:other"]),
  ) {
    await context.focus({ sessionKeys: ["main", "agent:work:other"] });
    return context;
  }

  it("admit the caller's operator role once, while the request is current, and let it go once they hold it", async () => {
    const { context } = await showTwo();

    expect(admit).toHaveBeenCalledTimes(1);
    expect(admit).toHaveBeenCalledWith({
      client: expect.objectContaining({ connId: "conn-viewer" }),
      context,
      hasCurrentClientAuthority: undefined,
      invocationAuthority: { assertCurrent: expect.any(Function), signal: undefined },
    });
    expect(preloadShownChatModel).toHaveBeenCalledTimes(2);
    expect(operator.release).toHaveBeenCalledTimes(1);
    expect(operator.release.mock.invocationCallOrder[0]).toBeGreaterThan(
      preloadShownChatModel.mock.invocationCallOrder[1]!,
    );
  });

  it("start nothing when the caller's role cannot be read now, and still answer", async () => {
    admit.mockRejectedValueOnce(new Error("This operator role is no longer active"));
    const { focus } = createContext(undefined, ["agent:work:home"]);

    expectReply(await focus({ sessionKeys: ["main"] }), true, {}, undefined);
    expect(preloadShownChatModel).not.toHaveBeenCalled();
  });

  it("admit nothing and start nothing when no provider has a managed local server", async () => {
    const cloudOnly: OpenClawConfig = {
      agents: { entries: { work: {} } },
      session: { mainKey: "home" },
      models: { providers: { remote: { baseUrl: "https://models.example.com/v1", models: [] } } },
    };
    const { focus, show } = createContext(cloudOnly, ["agent:work:home"]);

    expectReply(await focus({ sessionKeys: ["main"] }), true, {}, undefined);
    expectReply(await show({ agentId: "work", model: "remote/hosted" }), true, {}, undefined);
    expect(admit).not.toHaveBeenCalled();
    expect(preloadShownChatModel).not.toHaveBeenCalled();
  });

  /** Holds the next admission of the caller's role until `release`. */
  function holdNextAdmission() {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    admit.mockImplementationOnce(async () => {
      await held;
      return operator;
    });
    return { release };
  }

  it("start nothing for a request whose role is admitted after a newer request starts", async () => {
    const shown = createContext(undefined, ["agent:work:other"]);
    const admission = holdNextAdmission();
    const older = shown.focus({ sessionKeys: ["agent:work:other"] });
    await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(1));

    await shown.show({ agentId: "work" });
    admission.release();
    await older;

    // Only the newer request's New chat page: the older request's role was let go unused.
    expect(preloadShownChatModel.mock.calls).toEqual([
      [
        {
          getConfig: expect.any(Function),
          isShown: expect.any(Function),
          agentId: "work",
          model: undefined,
          agentRuntime: undefined,
          operator: operator.authority,
          signal: shown.closing,
        },
      ],
    ]);
    expect(operator.release).toHaveBeenCalledTimes(2);
  });

  it("start the chat of a request whose role is admitted after a newer request's admission fails", async () => {
    const shown = createContext(undefined, ["agent:work:other"]);
    const admission = holdNextAdmission();
    const older = shown.focus({ sessionKeys: ["agent:work:other"] });
    await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(1));

    // Another connection's New chat page, whose role can't be read now, starts nothing.
    admit.mockRejectedValueOnce(new Error("This operator role is no longer active"));
    await request("sessions.newChat.shown", { agentId: "work" }, shown.context, "conn-other");
    admission.release();
    await older;

    expect(preloadShownChatModel.mock.calls).toEqual([
      [
        {
          getConfig: expect.any(Function),
          isShown: expect.any(Function),
          agentId: "work",
          sessionKey: "agent:work:other",
          operator: operator.authority,
          signal: shown.closing,
        },
      ],
    ]);
  });

  it("start the chat of a request whose role is admitted after a newer request that has no chat on screen left", async () => {
    const onConnection = ["agent:work:other", "agent:work:third"];
    const shown = createContext(undefined, onConnection);
    const olderAdmission = holdNextAdmission();
    const newerAdmission = holdNextAdmission();
    const older = shown.focus({ sessionKeys: ["agent:work:other"] });
    await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(1));
    const newer = shown.focus({ sessionKeys: ["agent:work:third"] });
    await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(2));

    // The newer request's chat leaves the screen before its role is admitted.
    onConnection.splice(onConnection.indexOf("agent:work:third"), 1);
    newerAdmission.release();
    await newer;
    olderAdmission.release();
    await older;

    expect(preloadShownChatModel.mock.calls).toEqual([
      [
        {
          getConfig: expect.any(Function),
          isShown: expect.any(Function),
          agentId: "work",
          sessionKey: "agent:work:other",
          operator: operator.authority,
          signal: shown.closing,
        },
      ],
    ]);
    expect(operator.release).toHaveBeenCalledTimes(2);
  });

  it.each([
    { request: "a declaration", send: "declare" as const },
    { request: "a focus", send: "focus" as const },
  ])(
    "start nothing for a chat its connection stops showing while $request's role is admitted",
    async ({ send }) => {
      const onConnection = ["agent:work:other"];
      const connection = createContext(undefined, onConnection);
      // The declaration newly shows the chat.
      connection.replace.mockImplementationOnce((_connId, sessionKeys, onShown) => {
        onShown?.(sessionKeys);
        return sessionKeys;
      });
      const admission = holdNextAdmission();
      const shown = connection[send]({ sessionKeys: ["agent:work:other"] });
      await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(1));

      onConnection.length = 0;
      admission.release();
      await shown;

      expect(preloadShownChatModel).not.toHaveBeenCalled();
      expect(operator.release).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { request: "a declaration", send: "declare" as const },
    { request: "a focus", send: "focus" as const },
  ])(
    "hand each preload of $request a check of whether the connection still shows the chat",
    async ({ send }) => {
      const onConnection = ["agent:work:other"];
      const connection = createContext(undefined, onConnection);
      connection.replace.mockImplementationOnce((_connId, sessionKeys, onShown) => {
        onShown?.(sessionKeys);
        return sessionKeys;
      });
      await connection[send]({ sessionKeys: ["agent:work:other"] });
      const [chat] = expectDefined(preloadShownChatModel.mock.calls[0], "preload");
      expect(chat.isShown?.()).toBe(true);

      onConnection.length = 0;
      expect(chat.isShown?.()).toBe(false);
    },
  );

  it("read the Gateway's config when they run, not when the chat was shown", async () => {
    const { live } = await showTwo();
    const changed: OpenClawConfig = { ...live.config, cloudWorkers: {} } as OpenClawConfig;
    live.config = changed;

    const [chat] = expectDefined(preloadShownChatModel.mock.calls[0], "preload");
    expect(chat.getConfig()).toBe(changed);
  });
});

describe("sessions.viewers.focused", () => {
  it("preloads the chats this connection shows, after answering, and keeps its presence", async () => {
    const { closing, focus, replace } = createContext(undefined, [
      "agent:work:home",
      "agent:work:other",
    ]);
    const respond = await focus({
      sessionKeys: [" main ", "agent:work:other", "agent:work:hidden", "main"],
    });

    expectReply(respond, true, {}, undefined);
    const preloaded = (sessionKey: string) => [
      {
        getConfig: expect.any(Function),
        isShown: expect.any(Function),
        agentId: "work",
        sessionKey,
        operator: operator.authority,
        signal: closing,
      },
    ];
    expect(preloadShownChatModel.mock.calls).toEqual([
      preloaded("agent:work:home"),
      preloaded("agent:work:other"),
    ]);
    expect(respond.mock.invocationCallOrder[0]).toBeLessThan(
      preloadShownChatModel.mock.invocationCallOrder[0]!,
    );
    expect(replace).not.toHaveBeenCalled();
  });

  it("starts nothing for chats another connection shows", async () => {
    const { focus } = createContext(undefined, ["agent:work:other"]);
    expectReply(
      await focus({ sessionKeys: ["agent:work:other"] }, "conn-other"),
      true,
      {},
      undefined,
    );
    expect(preloadShownChatModel).not.toHaveBeenCalled();
  });

  it("resolves bare keys with the agent the client names and agent keys with their own, and skips keys it cannot place", async () => {
    const { focus } = createContext(
      {
        agents: { ownership: "explicit", entries: { main: {}, work: {} } },
        models: LOCAL_PROVIDERS,
      },
      ["agent:work:global", "agent:main:other"],
    );

    expectReply(await focus({ sessionKeys: ["global"] }), true, {}, undefined);
    expectReply(
      await focus({ sessionKeys: ["global", "agent:main:other"], agentId: "work" }),
      true,
      {},
      undefined,
    );

    // The global chat's store key carries no agent.
    expect(preloadShownChatModel.mock.calls).toEqual([
      [expect.objectContaining({ agentId: "work", sessionKey: "global" })],
      [expect.objectContaining({ agentId: "main", sessionKey: "agent:main:other" })],
    ]);
  });

  it("refuses empty keys and oversized lists, and needs a live connection", async () => {
    const { focus } = createContext(undefined, ["agent:work:home"]);
    expectError(await focus({ sessionKeys: ["main", " "] }), "INVALID_REQUEST");
    expectError(
      await focus({
        sessionKeys: Array.from(
          { length: SESSION_VIEWER_PRESENCE_MAX_KEYS + 1 },
          (_, index) => `session-${index}`,
        ),
      }),
      "INVALID_REQUEST",
    );
    expectError(await focus({ sessionKeys: ["main"] }, null), "UNAVAILABLE");
    expectError(
      await request("sessions.viewers.focused", { sessionKeys: [] }, {}, "conn-viewer"),
      "UNAVAILABLE",
    );
    expect(preloadShownChatModel).not.toHaveBeenCalled();
  });
});

describe("sessions.newChat.shown", () => {
  it("preloads after answering, with the model and harness the page picked", async () => {
    const { closing, show } = createContext();
    const respond = await show({ agentId: "work", model: "local/other", agentRuntime: "codex" });
    await show({ agentId: "work" });

    expectReply(respond, true, {}, undefined);
    const shown = {
      getConfig: expect.any(Function),
      isShown: expect.any(Function),
      operator: operator.authority,
      signal: closing,
    };
    expect(preloadShownChatModel.mock.calls).toEqual([
      [{ ...shown, agentId: "work", model: "local/other", agentRuntime: "codex" }],
      [{ ...shown, agentId: "work", model: undefined, agentRuntime: undefined }],
    ]);
    expect(respond.mock.invocationCallOrder[0]).toBeLessThan(
      preloadShownChatModel.mock.invocationCallOrder[0]!,
    );
  });

  it("refuses an unknown agent without preloading", async () => {
    const { show } = createContext();
    expectError(await show({ agentId: "ghost" }), "INVALID_REQUEST");
    expect(preloadShownChatModel).not.toHaveBeenCalled();
  });

  it("answers a withdrawal and starts nothing, also for a caller without a connection", async () => {
    const { context, show } = createContext();
    expectReply(await show({ agentId: "work", shown: false }), true, {}, undefined);
    expectReply(
      await request("sessions.newChat.shown", { agentId: "work", shown: false }, context, null),
      true,
      {},
      undefined,
    );
    expect(admit).not.toHaveBeenCalled();
    expect(preloadShownChatModel).not.toHaveBeenCalled();
  });
});

describe("sessions.subscribe", () => {
  it("registers events before projecting an atomic bootstrap roster", async () => {
    const respond = await request("sessions.subscribe", { limit: 1, ownerFirst: true });

    expect(subscribeSessionEvents).toHaveBeenCalledWith("control-ui-1");
    expect(subscribeSessionEvents.mock.invocationCallOrder[0]).toBeLessThan(
      sessionsListHandler.mock.invocationCallOrder[0]!,
    );
    expectReply(respond, true, { subscribed: true, list: { count: 1 } }, undefined, undefined);
  });

  it("rejects invalid list params before registering events", async () => {
    const respond = await request("sessions.subscribe", {
      activityPulseBoundaries: [1, 1],
    });

    expect(subscribeSessionEvents).not.toHaveBeenCalled();
    expect(sessionsListHandler).not.toHaveBeenCalled();
    expectError(respond, "INVALID_REQUEST");
  });
});
