import http from "node:http";
import type { AddressInfo } from "node:net";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareLocalAiRouterCall } from "../../agents/llama-cpp-router.js";
import { stopManagedProviderLocalServices } from "../../agents/provider-local-service.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { ModelProviderConfig } from "../../config/types.models.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createDeferredCore } from "../../shared/deferred.js";

const rows = vi.hoisted(() => new Map<string, SessionEntry>());
const preloadLog = vi.hoisted(() => vi.fn());
/** Every health check and router call a preload sends, to any address. */
const sent = vi.hoisted(() => [] as string[]);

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
vi.mock("../session-utils-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-utils-store.js")>()),
  loadGatewaySessionEntryReadOnlyAsync: async (sessionKey: string) => ({
    canonicalKey: sessionKey,
    entry: rows.get(sessionKey),
  }),
}));
vi.mock("../../acp/runtime/session-meta-readonly.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../acp/runtime/session-meta-readonly.js")>()),
  readAcpSessionMetaForEntryAsync: async () => undefined,
}));
vi.mock("../session-utils-store-lineage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-utils-store-lineage.js")>()),
  prepareGatewaySessionEntryReader: async () => (key: string) => rows.get(key),
}));
vi.mock("../../infra/net/fetch-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../infra/net/fetch-guard.js")>();
  return {
    ...actual,
    fetchConfiguredLocalOriginWithSsrFGuard: (
      params: Parameters<typeof actual.fetchConfiguredLocalOriginWithSsrFGuard>[0],
    ) => {
      sent.push(params.url);
      return actual.fetchConfiguredLocalOriginWithSsrFGuard(params);
    },
  };
});
// The caller is the Gateway's owner: no operator role limits its models (the roles:
// sessions-viewers.preload.test.ts).
vi.mock("../operator-run-authority.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../operator-run-authority.js")>()),
  prepareGatewayOperatorRunAuthority: async () => undefined,
}));
// The real preload, watched for whether the handler starts it.
vi.mock("../chat-open-preload.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chat-open-preload.js")>();
  return { ...actual, preloadShownChatModel: vi.fn(actual.preloadShownChatModel) };
});

import { preloadShownChatModel } from "../chat-open-preload.js";
import { callAgentHandler } from "./agents-mutate.test-support.js";
import { sessionSubscriptionHandlers } from "./sessions-subscriptions.js";
import type { GatewayRequestContext } from "./types.js";

const CHAT = "agent:main:dashboard:chat";
const ROUTER_CALLS = ["GET /health", "POST /models/load", "GET /props?model=qwen"];
const preload = vi.mocked(preloadShownChatModel);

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
 * The `llamacpp` entry and a hosted model, which is the agent's default unless `primary` names
 * another: a chat runs the llama.cpp model once picked. No server OpenClaw starts.
 */
function config(entry: ModelProviderConfig, primary = "remote/hosted"): OpenClawConfig {
  return {
    agents: { defaults: { model: { primary } } },
    models: {
      providers: {
        llamacpp: entry,
        remote: {
          baseUrl: "https://models.example.com/v1",
          api: "openai-completions",
          models: [modelRow("hosted")],
        },
      },
    },
  };
}

/** The provider entry the Windows app writes for its Local AI router. */
function localAi(baseUrl: string): ModelProviderConfig {
  return { baseUrl, api: "openai-completions", apiKey: "router-key", models: [modelRow("qwen")] };
}

/** The three ways a client starts a preload: a chat shown, its window focused, a New chat page. */
function client(cfg: OpenClawConfig) {
  const context = {
    getRuntimeConfig: () => cfg,
    sessionViewerPresence: {
      replace: (
        _connId: string,
        sessionKeys: readonly string[],
        onShown?: (shown: readonly string[]) => void,
      ) => {
        onShown?.(sessionKeys);
        return sessionKeys;
      },
      isViewedBy: (_connId: string, sessionKey: string) => sessionKey === CHAT,
    },
    requestEntryLifetime: { signal: new AbortController().signal },
  } as unknown as GatewayRequestContext;
  const viewer = { connId: "conn-viewer" } as never;
  const call = (
    method: keyof typeof sessionSubscriptionHandlers,
    params: Record<string, unknown>,
  ) =>
    callAgentHandler(expectDefined(sessionSubscriptionHandlers[method], method), method, params, {
      context,
      client: viewer,
    });
  return {
    show: () => call("sessions.viewers.set", { sessionKeys: [CHAT] }),
    focus: () => call("sessions.viewers.focused", { sessionKeys: [CHAT] }),
    newChat: (model?: string) =>
      call("sessions.newChat.shown", { agentId: "main", ...(model ? { model } : {}) }),
    leaveNewChat: () => call("sessions.newChat.shown", { agentId: "main", shown: false }),
  };
}

/** Puts the llama.cpp model, as you chose it, on the chat the client shows. */
function chooseLlamaCpp() {
  rows.set(CHAT, {
    sessionId: "session-1",
    updatedAt: 1,
    providerOverride: "llamacpp",
    modelOverride: "qwen",
    modelOverrideSource: "user",
  } as SessionEntry);
}

const preloadLine = (line: string) =>
  vi.waitFor(() => expect(preloadLog).toHaveBeenCalledWith(`Local model preload ${line}`), {
    timeout: 5_000,
  });

describe("chat triggers with the Windows app's Local AI", () => {
  const servers: http.Server[] = [];
  // A router call's first credential lookup imports the turns' code and opens the auth store: on
  // a busy machine that alone can outlast the waits for a preload below. Nothing is sent here.
  beforeAll(async () => {
    const baseUrl = "http://127.0.0.1:9/v1";
    await prepareLocalAiRouterCall(
      config(localAi(baseUrl), "llamacpp/qwen"),
      { provider: "llamacpp", id: "qwen", baseUrl },
      undefined,
    );
  });
  beforeEach(() => {
    rows.clear();
    preload.mockClear();
    preloadLog.mockClear();
    sent.length = 0;
  });
  afterEach(async () => {
    await stopManagedProviderLocalServices();
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  /**
   * The app's router, or a server a wrong preload would reach at a host name of this computer;
   * `ready` holds its readiness answers until it settles.
   */
  async function listen(ready?: Promise<unknown>) {
    const requests: string[] = [];
    const listening = http.createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      void Promise.resolve(req.url?.startsWith("/props") ? ready : undefined).then(() =>
        res.end("{}"),
      );
    });
    servers.push(listening);
    await new Promise<void>((resolve) => {
      listening.listen(0, "127.0.0.1", resolve);
    });
    return { port: (listening.address() as AddressInfo).port, requests };
  }

  // The app's router is the only local server in its config.
  it.each([
    { trigger: "a chat shown", start: (chat: ReturnType<typeof client>) => chat.show() },
    {
      trigger: "a chat's window focused",
      start: (chat: ReturnType<typeof client>) => chat.focus(),
    },
    {
      trigger: "a New chat page that picked it",
      start: (chat: ReturnType<typeof client>) => chat.newChat("llamacpp/qwen"),
    },
  ])("loads the app's model for $trigger", async ({ start }) => {
    const router = await listen();
    chooseLlamaCpp();

    await start(client(config(localAi(`http://127.0.0.1:${router.port}/v1`))));

    await preloadLine("finished: llamacpp/qwen");
    expect(router.requests).toEqual(ROUTER_CALLS);
  });

  // The page says it left view with shown false: its preload, still waiting behind another, is
  // skipped.
  it("skips the waiting preload of a New chat page that left view", async () => {
    const ready = createDeferredCore();
    const router = await listen(ready.promise);
    chooseLlamaCpp();
    const chat = client(config(localAi(`http://127.0.0.1:${router.port}/v1`)));

    await chat.show();
    await vi.waitFor(() => expect(router.requests).toEqual(ROUTER_CALLS), { timeout: 5_000 });
    await chat.newChat("llamacpp/qwen");
    await preloadLine("queued: another preload is running");
    await chat.leaveNewChat();
    ready.resolve(undefined);

    await preloadLine("skipped: the New chat page is no longer on screen");
    expect(router.requests).toEqual(ROUTER_CALLS);
  });

  // A llama.cpp server elsewhere is no model of the app's Local AI. Cloud models from the same
  // triggers: sessions-viewers.preload.test.ts.
  const models = [
    {
      name: "at a host name",
      entry: (port: number) => localAi(`http://localhost:${port}/v1`),
    },
    { name: "on another computer", entry: () => localAi("http://192.0.2.1:8080/v1") },
  ];
  const triggers = [
    { trigger: "a chat shown", start: (chat: ReturnType<typeof client>) => chat.show() },
    {
      trigger: "a chat's window focused",
      start: (chat: ReturnType<typeof client>) => chat.focus(),
    },
    { trigger: "a New chat page", start: (chat: ReturnType<typeof client>) => chat.newChat() },
    {
      trigger: "a New chat page that picked it",
      start: (chat: ReturnType<typeof client>) => chat.newChat("llamacpp/qwen"),
    },
  ];

  const cases: Array<(typeof models)[number] & (typeof triggers)[number]> = [];
  for (const model of models) {
    for (const trigger of triggers) {
      cases.push({ ...model, ...trigger });
    }
  }

  it.each(cases)(
    "starts nothing for a llama.cpp server's model $name from $trigger",
    async ({ entry, start }) => {
      const bystander = await listen();
      // The chat's pick and the agent's default alike: no other model can answer the trigger.
      chooseLlamaCpp();

      await start(client(config(entry(bystander.port), "llamacpp/qwen")));

      expect(preload).not.toHaveBeenCalled();
      expect(sent).toEqual([]);
      expect(bystander.requests).toEqual([]);
    },
  );
});
