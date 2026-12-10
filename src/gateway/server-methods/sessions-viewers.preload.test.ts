import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { clearAgentHarnesses, registerAgentHarness } from "../../agents/harness/registry.js";
import type { ProviderLocalServiceLease } from "../../agents/provider-local-service-target.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createDeferredCore } from "../../shared/deferred.js";
import * as profileReader from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { gatewayConnect, gatewayProfile } from "../server/client-fixtures.test-support.js";

const acquire = vi.hoisted(() => vi.fn());
vi.mock("../../agents/provider-local-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/provider-local-service.js")>()),
  createConfiguredProviderLocalServiceAcquirer: () => acquire,
}));
const preloadLog = vi.hoisted(() => vi.fn());
vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const logger = actual.createSubsystemLogger(subsystem);
      return subsystem === "gateway/local-model-preload"
        ? { ...logger, debug: preloadLog }
        : logger;
    },
  };
});

// The real preload, watched for whether the handler starts it.
vi.mock("../chat-open-preload.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chat-open-preload.js")>();
  return { ...actual, preloadShownChatModel: vi.fn(actual.preloadShownChatModel) };
});
vi.mock("../operator-run-authority.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../operator-run-authority.js")>();
  return {
    ...actual,
    prepareGatewayOperatorRunAuthority: vi.fn(actual.prepareGatewayOperatorRunAuthority),
  };
});

import { preloadShownChatModel } from "../chat-open-preload.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { callAgentHandler } from "./agents-mutate.test-support.js";
import { setupSessionMutationState } from "./sessions-mutations.state.test-support.js";
import { sessionSubscriptionHandlers } from "./sessions-subscriptions.js";
import type { GatewayClient, GatewayRequestContext } from "./types.js";

const withState = setupSessionMutationState();
const preload = vi.mocked(preloadShownChatModel);
const admit = vi.mocked(prepareGatewayOperatorRunAuthority);
const CHAT = "agent:main:dashboard:preload-role";
const CONN = "conn-preload-role";
const closing = new AbortController().signal;
let profileId: string;
let releaseProfileCatalog: (() => void) | undefined;

function modelRow(id: string) {
  return {
    id,
    name: id,
    reasoning: false,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_768,
    maxTokens: 2_048,
  };
}

/**
 * `local/big` runs on a managed local server; the other providers are cloud services. A person
 * who is not the Gateway's owner has the role "limited", which may use the models in `allow`.
 */
function config(allow: readonly string[], primary = "remote/hosted"): OpenClawConfig {
  return {
    agents: { entries: { main: {} }, defaults: { model: { primary } } },
    models: {
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:18001/v1",
          api: "openai-completions",
          models: [modelRow("big")],
          localService: {
            command: process.execPath,
            args: ["-e", "setInterval(() => {}, 1000)"],
            healthUrl: "http://127.0.0.1:18001/health",
          },
        },
        remote: {
          baseUrl: "https://models.example.com/v1",
          api: "openai-completions",
          models: [modelRow("hosted")],
        },
        anthropic: {
          baseUrl: "https://api.anthropic.com",
          api: "anthropic-messages",
          models: [modelRow("claude-opus-5-5")],
        },
      },
    },
    gateway: {
      roles: {
        default: "limited",
        definitions: {
          limited: {
            agents: "*",
            scopes: ["operator.write"],
            sessions: { others: "none" },
            modelPolicy: { sourceAgent: "main", allow: [...allow] },
          },
        },
      },
    },
  } as OpenClawConfig;
}

function withSpareServer(cfg: OpenClawConfig): OpenClawConfig {
  cfg.models!.providers!.spare = {
    baseUrl: "http://127.0.0.1:18002/v1",
    api: "openai-completions",
    models: [modelRow("small")],
    localService: {
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      healthUrl: "http://127.0.0.1:18002/health",
    },
  };
  return cfg;
}

type Live = { config: OpenClawConfig };

/** The chats each connection shows, as its last sessions.viewers.set declared them. */
function viewerPresence() {
  const shown = new Map<string, readonly string[]>();
  return {
    replace: (
      connId: string,
      sessionKeys: readonly string[],
      onShown?: (shownKeys: readonly string[]) => void,
    ) => {
      const before = shown.get(connId) ?? [];
      shown.set(connId, sessionKeys);
      onShown?.(sessionKeys.filter((key) => !before.includes(key)));
      return sessionKeys;
    },
    isViewedBy: (connId: string, sessionKey: string) =>
      shown.get(connId)?.includes(sessionKey) ?? false,
  };
}

/** A connection that shows every chat it names. */
const SHOWS_EVERY_CHAT = {
  replace: (
    _connId: string,
    sessionKeys: readonly string[],
    onShown?: (shownKeys: readonly string[]) => void,
  ) => {
    onShown?.(sessionKeys);
    return sessionKeys;
  },
  isViewedBy: () => true,
};

const connectionClients = new WeakMap<object, GatewayClient>();

/** A request from the person's Control UI connection. */
function request(
  method: "sessions.viewers.set" | "sessions.viewers.focused" | "sessions.newChat.shown",
  params: Record<string, unknown>,
  live: Live,
  presence: ReturnType<typeof viewerPresence> = SHOWS_EVERY_CHAT,
  connection = { connId: CONN, open: true },
) {
  const client: GatewayClient = connectionClients.get(connection) ?? {
    connId: connection.connId,
    connect: gatewayConnect(["operator.write"]),
    authenticatedUserProfile: gatewayProfile(profileId, "Preload Role Person"),
  };
  connectionClients.set(connection, client);
  const context = {
    getRuntimeConfig: () => live.config,
    getClientConnIds: (filter?: (candidate: GatewayClient) => boolean) =>
      new Set(!filter || filter(client) ? [connection.connId] : []),
    isConnectionActive: (connId: string) => connId === connection.connId && connection.open,
    sessionViewerPresence: presence,
    requestEntryLifetime: { signal: closing },
  } as unknown as GatewayRequestContext;
  const handler = expectDefined(sessionSubscriptionHandlers[method], method);
  return callAgentHandler(handler, method, params, { context, client });
}

/** Every request that can show a chat with `model`: the New chat page, a chat shown or focused. */
const TRIGGERS = [
  {
    trigger: "a New chat page that picked it",
    send: (live: Live, model: string) =>
      request("sessions.newChat.shown", { agentId: "main", model }, live),
  },
  {
    trigger: "a chat shown with it",
    send: async (live: Live, model: string) => {
      await storePick(model);
      return await request("sessions.viewers.set", { sessionKeys: [CHAT] }, live);
    },
  },
  {
    trigger: "a chat focused with it",
    send: async (live: Live, model: string) => {
      await storePick(model);
      return await request("sessions.viewers.focused", { sessionKeys: [CHAT] }, live);
    },
  },
];

/** Every request that can show a chat on the agent's default model. */
const DEFAULT_TRIGGERS = [
  {
    trigger: "a New chat page",
    send: (live: Live) => request("sessions.newChat.shown", { agentId: "main" }, live),
  },
  {
    trigger: "a chat shown",
    send: async (live: Live) => {
      await storeChat();
      return await request("sessions.viewers.set", { sessionKeys: [CHAT] }, live);
    },
  },
  {
    trigger: "a chat focused",
    send: async (live: Live) => {
      await storeChat();
      return await request("sessions.viewers.focused", { sessionKeys: [CHAT] }, live);
    },
  },
];

/** A chat on the agent's default model. */
async function storeChat() {
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey: CHAT },
    { sessionId: "s", updatedAt: 1 },
  );
}

/** The chat's model, picked by you. */
async function storePick(model: string) {
  const [providerOverride, modelOverride] = model.split("/") as [string, string];
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey: CHAT },
    {
      sessionId: "s",
      updatedAt: 1,
      providerOverride,
      modelOverride,
      modelOverrideSource: "user",
    },
  );
}

const preloadLine = (line: string) =>
  vi.waitFor(() => expect(preloadLog).toHaveBeenCalledWith(`Local model preload ${line}`), {
    timeout: 5_000,
  });

function expectAnswered(respond: Awaited<ReturnType<typeof request>>) {
  expect(expectDefined(respond.mock.calls[0], "response")[0]).toBe(true);
}

beforeAll(async () => {
  profileId = ensureProfileForEmail("preload-role@example.test").id;
  releaseProfileCatalog = (await profileReader.prepareUserProfileCatalog()).release;
});
afterAll(() => {
  releaseProfileCatalog?.();
});
beforeEach(() => {
  acquire.mockReset();
  acquire.mockResolvedValue({ release: vi.fn() });
  preload.mockClear();
  preloadLog.mockClear();
});

describe("a person's operator role", () => {
  it.each(TRIGGERS)("loads no local model the role cannot use, from $trigger", ({ send }) =>
    withState(async () => {
      const live = { config: config(["remote/hosted"]) };

      expectAnswered(await send(live, "local/big"));
      await preloadLine("skipped: the caller's operator role cannot use the model");
      expect(acquire).not.toHaveBeenCalled();

      // The same person, once the role may use the model.
      live.config = config(["remote/hosted", "local/big"]);
      expectAnswered(await send(live, "local/big"));
      await preloadLine("finished: local/big");
      expect(acquire).toHaveBeenCalledTimes(1);
    }),
  );
});

describe("a chat queued behind another preload", () => {
  it("follows the settings of the moment its own preload starts", () =>
    withState(async () => {
      const live = { config: config(["local/big"], "local/big") };
      const started = createDeferredCore<ProviderLocalServiceLease>();
      acquire.mockReturnValueOnce(started.promise);
      await request("sessions.newChat.shown", { agentId: "main" }, live);
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      await request("sessions.newChat.shown", { agentId: "main", model: "local/big" }, live);
      await preloadLine("queued: another preload is running");

      // You turn the setting off while the first preload runs.
      live.config = config(["local/big"], "local/big");
      live.config.models!.localModels = {
        preloadOnChatOpen: { pluggedIn: false, onBattery: false },
      };
      started.resolve({ release: vi.fn() });

      await preloadLine("skipped: preloadOnChatOpen is off");
      expect(acquire).toHaveBeenCalledTimes(1);
    }));

  it("starts nothing for a chat its connection stopped showing while it waited", () =>
    withState(async () => {
      const live = { config: withSpareServer(config(["local/big", "spare/small"], "local/big")) };
      const presence = viewerPresence();
      const started = createDeferredCore<ProviderLocalServiceLease>();
      acquire.mockReturnValueOnce(started.promise);
      await request("sessions.newChat.shown", { agentId: "main" }, live, presence);
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1), { timeout: 5_000 });

      // The chat is shown while the New chat page's server starts, then closed.
      await storePick("spare/small");
      await request("sessions.viewers.set", { sessionKeys: [CHAT] }, live, presence);
      await preloadLine("queued: another preload is running");
      await request("sessions.viewers.set", { sessionKeys: [] }, live, presence);
      started.resolve({ release: vi.fn() });

      await preloadLine("skipped: the chat is no longer on screen");
      expect(acquire.mock.calls.map(([target]) => target.providerId)).toEqual(["local"]);
    }));

  it("starts nothing for a New chat page whose connection closed while it waited", () =>
    withState(async () => {
      const live = { config: withSpareServer(config(["local/big", "spare/small"], "local/big")) };
      const started = createDeferredCore<ProviderLocalServiceLease>();
      acquire.mockReturnValueOnce(started.promise);
      await request("sessions.newChat.shown", { agentId: "main" }, live);
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1), { timeout: 5_000 });

      const secondWindow = { connId: "conn-second-window", open: true };
      await request(
        "sessions.newChat.shown",
        { agentId: "main", model: "spare/small" },
        live,
        SHOWS_EVERY_CHAT,
        secondWindow,
      );
      await preloadLine("queued: another preload is running");
      secondWindow.open = false;
      started.resolve({ release: vi.fn() });

      await preloadLine("skipped: the New chat page is no longer on screen");
      expect(acquire.mock.calls.map(([target]) => target.providerId)).toEqual(["local"]);
    }));

  function newChatPage(live: Live) {
    const page = { connId: CONN, open: true };
    return (params: Record<string, unknown> = {}) =>
      request(
        "sessions.newChat.shown",
        { agentId: "main", ...params },
        live,
        SHOWS_EVERY_CHAT,
        page,
      );
  }

  function countedRole() {
    const holds = { count: 0 };
    const authority = createTestOperatorAuthority({
      profileId: "preload-page",
      scopes: ["operator.write"],
      retain: () => {
        holds.count++;
        return () => void holds.count--;
      },
    });
    return { authority, holds };
  }

  it("starts nothing for a New chat page that left the screen while it waited, and lets its role go", () =>
    withState(async () => {
      const live = { config: withSpareServer(config(["local/big", "spare/small"], "local/big")) };
      const show = newChatPage(live);
      const started = createDeferredCore<ProviderLocalServiceLease>();
      acquire.mockReturnValueOnce(started.promise);
      await show();
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1), { timeout: 5_000 });

      const role = countedRole();
      admit.mockResolvedValueOnce({ authority: role.authority, release: vi.fn() });
      await show({ model: "spare/small" });
      await preloadLine("queued: another preload is running");
      expect(role.holds.count).toBe(1);

      expectAnswered(await show({ shown: false }));
      started.resolve({ release: vi.fn() });

      await preloadLine("finished: local/big");
      await preloadLine("skipped: the New chat page is no longer on screen");
      expect(acquire.mock.calls.map(([target]) => target.providerId)).toEqual(["local"]);
      expect(role.holds.count).toBe(0);
    }));

  it("loads the model of a New chat page shown again before the preload ahead of it ends", () =>
    withState(async () => {
      const live = { config: withSpareServer(config(["local/big", "spare/small"], "local/big")) };
      const show = newChatPage(live);
      const started = createDeferredCore<ProviderLocalServiceLease>();
      acquire.mockReturnValueOnce(started.promise);
      await show();
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1), { timeout: 5_000 });

      await show({ model: "spare/small" });
      await preloadLine("queued: another preload is running");
      await show({ shown: false });
      await show({ model: "spare/small" });
      started.resolve({ release: vi.fn() });

      await preloadLine("finished: spare/small");
      expect(acquire.mock.calls.map(([target]) => target.providerId)).toEqual(["local", "spare"]);
    }));
});

describe("a New chat page's picked harness", () => {
  it("loads the picked model only when OpenClaw runs its turns", () =>
    withState(async () => {
      registerAgentHarness({
        id: "fixture-harness",
        label: "Fixture harness",
        supports: () => ({ supported: true }),
        runAttempt: async () => {
          throw new Error("a preload runs no turn");
        },
      });
      onTestFinished(() => clearAgentHarnesses());
      const live = { config: config(["local/big"]) };

      await request(
        "sessions.newChat.shown",
        { agentId: "main", model: "local/big", agentRuntime: "fixture-harness" },
        live,
      );
      await preloadLine("skipped: the chat's turns run in the fixture-harness harness");
      expect(acquire).not.toHaveBeenCalled();

      await request(
        "sessions.newChat.shown",
        { agentId: "main", model: "local/big", agentRuntime: "openclaw" },
        live,
      );
      await preloadLine("finished: local/big");
      expect(acquire).toHaveBeenCalledTimes(1);
    }));
});

describe("a cloud model", () => {
  const CLOUD = [
    { name: "Anthropic", model: "anthropic/claude-opus-5-5" },
    { name: "an OpenAI-compatible service", model: "remote/hosted" },
  ];
  const ALLOW = ["local/big", "remote/hosted", "anthropic/claude-opus-5-5"];
  const casesOf = <Send>(triggers: readonly { trigger: string; send: Send }[]) =>
    CLOUD.flatMap(({ name, model }) =>
      triggers.map(({ trigger, send }) => ({ name, model, trigger, send })),
    );

  it.each(casesOf(TRIGGERS))(
    "gets no request and starts no server from $trigger ($name)",
    ({ model, send }) =>
      withState(async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        onTestFinished(() => fetchSpy.mockRestore());

        expectAnswered(await send({ config: config(ALLOW) }, model));

        await preloadLine("skipped: the model has no managed local server");
        expect(acquire).not.toHaveBeenCalled();
        expect(fetchSpy).not.toHaveBeenCalled();
      }),
  );

  it.each(casesOf(DEFAULT_TRIGGERS))(
    "gets no request and starts no server from $trigger on the agent's default ($name)",
    ({ model, send }) =>
      withState(async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        onTestFinished(() => fetchSpy.mockRestore());

        expectAnswered(await send({ config: config(ALLOW, model) }));

        await preloadLine("skipped: the model has no managed local server");
        expect(acquire).not.toHaveBeenCalled();
        expect(fetchSpy).not.toHaveBeenCalled();
      }),
  );

  it.each([...TRIGGERS, ...DEFAULT_TRIGGERS])(
    "starts no preload from $trigger when no provider has a managed local server",
    ({ send }) =>
      withState(async () => {
        const cfg = config(ALLOW, "anthropic/claude-opus-5-5");
        delete cfg.models!.providers!.local;

        expectAnswered(await send({ config: cfg }, "remote/hosted"));

        expect(preload).not.toHaveBeenCalled();
        expect(acquire).not.toHaveBeenCalled();
      }),
  );
});
