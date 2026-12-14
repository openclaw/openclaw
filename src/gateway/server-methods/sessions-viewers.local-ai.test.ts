import http from "node:http";
import type { AddressInfo } from "node:net";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareLocalAiRouterCall } from "../../agents/llama-cpp-router.js";
import { stopManagedProviderLocalServices } from "../../agents/provider-local-service.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";

const rows = vi.hoisted(() => new Map<string, SessionEntry>());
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
const preload = vi.mocked(preloadShownChatModel);

/**
 * The `llamacpp` entry and a hosted model, which is the agent's default unless `primary` names
 * another: a chat runs the llama.cpp model once picked. No server OpenClaw starts.
 */
function config(baseUrl: string, primary = "remote/hosted"): OpenClawConfig {
  const row = (id: string) => ({
    id,
    name: id,
    reasoning: false,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_768,
    maxTokens: 2_048,
  });
  return {
    agents: { defaults: { model: { primary } } },
    models: {
      providers: {
        llamacpp: {
          baseUrl,
          api: "openai-completions",
          apiKey: "router-key",
          models: [row("qwen")],
        },
        remote: {
          baseUrl: "https://models.example.com/v1",
          api: "openai-completions",
          models: [row("hosted")],
        },
      },
    },
  };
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
  const call = (
    method: keyof typeof sessionSubscriptionHandlers,
    params: Record<string, unknown>,
  ) =>
    callAgentHandler(expectDefined(sessionSubscriptionHandlers[method], method), method, params, {
      context,
      client: { connId: "conn-viewer" } as never,
    });
  return {
    show: () => call("sessions.viewers.set", { sessionKeys: [CHAT] }),
    focus: () => call("sessions.viewers.focused", { sessionKeys: [CHAT] }),
    newChat: () => call("sessions.newChat.shown", { agentId: "main", model: "llamacpp/qwen" }),
  };
}

describe("chat triggers with the Windows app's Local AI", () => {
  const servers: http.Server[] = [];
  // A router call's first credential lookup imports the turns' code and opens the auth store: on
  // a busy machine that alone can outlast the waits for a preload below. Nothing is sent here.
  beforeAll(async () => {
    const baseUrl = "http://127.0.0.1:9/v1";
    await prepareLocalAiRouterCall(
      config(baseUrl, "llamacpp/qwen"),
      { provider: "llamacpp", id: "qwen", baseUrl },
      undefined,
    );
  });
  beforeEach(() => {
    preload.mockClear();
    preloadLog.mockClear();
    rows.set(CHAT, {
      sessionId: "session-1",
      updatedAt: 1,
      providerOverride: "llamacpp",
      modelOverride: "qwen",
      modelOverrideSource: "user",
    } as SessionEntry);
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

  /** The app's router, or a server a wrong preload would reach at a host name of this computer. */
  async function listen() {
    const requests: string[] = [];
    const listening = http.createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      res.end("{}");
    });
    servers.push(listening);
    await new Promise<void>((resolve) => {
      listening.listen(0, "127.0.0.1", resolve);
    });
    return { port: (listening.address() as AddressInfo).port, requests };
  }

  // The app's router is the only local server in its config.
  it.each(["show", "focus", "newChat"] as const)("loads the app's model for %s", async (start) => {
    const router = await listen();

    await client(config(`http://127.0.0.1:${router.port}/v1`))[start]();

    await vi.waitFor(
      () => expect(preloadLog).toHaveBeenCalledWith("Local model preload finished: llamacpp/qwen"),
      { timeout: 5_000 },
    );
    expect(router.requests).toEqual(["GET /health", "POST /models/load", "GET /props?model=qwen"]);
  });

  // A llama.cpp server elsewhere is no model of the app's Local AI. Cloud models from the same
  // triggers: sessions-viewers.preload.test.ts.
  it("starts nothing for a llama.cpp server's model at a host name", async () => {
    const bystander = await listen();

    await client(config(`http://localhost:${bystander.port}/v1`, "llamacpp/qwen")).show();

    expect(preload).not.toHaveBeenCalled();
    expect(bystander.requests).toEqual([]);
  });
});
