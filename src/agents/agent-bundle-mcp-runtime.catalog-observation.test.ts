import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { McpToolCatalog } from "./agent-bundle-mcp-catalog.types.js";
import { createSessionMcpRuntime } from "./agent-bundle-mcp-runtime.js";
import { requesterMcpOAuthIdentity } from "./mcp-oauth-identity.js";
import { McpOAuthScopeLimitError } from "./mcp-oauth-scope-limit.js";
import {
  observeMcpOAuthStartupAuthorization,
  retainMcpOAuthAuthorizationState,
} from "./mcp-oauth-store.authorization.js";
import { recordMcpStartupAuthorization, resetMcpStartupBackoff } from "./mcp-startup-backoff.js";
import { acquireNativeMcpServer } from "./native-mcp-runtime.js";

const { connect, list, listen } = vi.hoisted(() => ({
  connect: vi.fn(),
  list: vi.fn(),
  listen: vi.fn(),
}));

// mock-isolation: the catalog uses only the supplied synthetic declaration.
vi.mock("./embedded-agent-mcp.js", () => ({
  loadEmbeddedAgentMcpConfig: ({ cfg }: { cfg: OpenClawConfig }) => ({
    mcpServers: cfg.mcp?.servers ?? {},
    diagnostics: [],
  }),
}));

vi.mock("./mcp-transport.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mcp-transport.js")>()),
  resolveMcpTransport: (
    _server: string,
    _rawServer: unknown,
    options: { requesterScope: { requesterSenderId: string } },
  ) => ({
    description: "Synthetic MCP",
    transportType: "streamable-http",
    connectionTimeoutMs: 1000,
    requestTimeoutMs: 1000,
    supportsParallelToolCalls: false,
    transport: {
      requester: options.requesterScope.requesterSenderId,
      async send() {
        throw new Error("Unexpected synthetic transport send");
      },
      async close() {},
    },
  }),
}));

vi.mock("./mcp-tool-call.js", async (importOriginal) => {
  class MockClient {
    requester = "";
    async connect(transport: { requester: string }) {
      this.requester = transport.requester;
      connect(this.requester);
    }
    async close() {}
    setRequestHandler() {}
    setNotificationHandler() {}
    getProtocolEra() {
      return "modern";
    }
    getServerCapabilities() {
      return { tools: { listChanged: true } };
    }
    getServerVersion() {
      return undefined;
    }
    getInstructions() {
      return undefined;
    }
    request(message: { method: string }) {
      expect(message.method).toBe("tools/list");
      return list(this.requester);
    }
    listen() {
      return listen(this.requester);
    }
  }
  return {
    ...(await importOriginal<typeof import("./mcp-tool-call.js")>()),
    traceMcpHandshake: (_target: unknown, start: () => Promise<void>) => start(),
    Client: MockClient,
    SessionMcpClient: MockClient,
  };
});

const serverUrl = "https://mcp.example.test/rpc";
const admission = {
  identity: { key: "synthetic-catalog", canonicalPath: "/synthetic/catalog" },
  coordinationKey: "synthetic-catalog",
  databasePath: "/synthetic/catalog",
  assertCurrent() {},
  isCurrent: () => true,
};
const catalogPage = { tools: [{ name: "read", inputSchema: { type: "object" } }] };

function createRuntime(requesterSenderId: string) {
  const requesterScope = { requesterSenderId };
  const runtime = createSessionMcpRuntime({
    workspaceDir: "/synthetic/workspace",
    sessionId: requesterSenderId,
    requesterScope,
    cfg: {
      mcp: {
        servers: {
          docs: {
            url: serverUrl,
            auth: "oauth",
            oauth: { identity: "per-requester", strictScope: true, scope: "docs.read" },
          },
        },
      },
    },
  });
  const identity = requesterMcpOAuthIdentity("docs", serverUrl, requesterScope);
  const credentials = retainMcpOAuthAuthorizationState(admission, identity.storeKey);
  onTestFinished(async () => {
    await runtime.dispose();
    credentials.release();
  });
  return { runtime, identity, credentials };
}

afterEach(() => {
  connect.mockReset();
  list.mockReset();
  listen.mockReset();
  vi.restoreAllMocks();
  resetMcpStartupBackoff();
});

it("invalidates only the matching requester's cached refusal after a committed replacement", async () => {
  vi.spyOn(performance, "now").mockReturnValue(1000);
  const first = createRuntime("first");
  const second = createRuntime("second");
  const refusal = new McpOAuthScopeLimitError("Synthetic catalog refusal");
  const subscriptionObservation = vi.fn(() => ({ isCurrent: () => false, dispose() {} }));
  listen.mockImplementation(async () => {
    recordMcpStartupAuthorization(refusal, "scopeRefused", subscriptionObservation);
  });
  list.mockImplementation(async (requester: string) => {
    const { identity } = requester === "first" ? first : second;
    observeMcpOAuthStartupAuthorization(identity, admission, refusal, "scopeRefused");
    throw refusal;
  });

  first.credentials.prepareRead()({ authorizationId: "original" });
  expect((await first.runtime.getCatalog()).diagnostics).toHaveLength(1);
  expect((await second.runtime.getCatalog()).diagnostics).toHaveLength(1);
  expect(list.mock.calls).toEqual([["first"], ["second"]]);

  const unchanged = first.credentials.fence();
  expect((await first.runtime.getCatalog()).diagnostics).toHaveLength(1);
  unchanged(true, { authorizationId: "original" });
  expect((await first.runtime.getCatalog()).diagnostics).toHaveLength(1);
  expect(list).toHaveBeenCalledTimes(2);

  first.credentials.fence()(true, { authorizationId: "replacement" });
  list.mockResolvedValueOnce(catalogPage);
  const catalog = await first.runtime.getCatalog();
  expect(catalog.diagnostics).toBeUndefined();
  expect(catalog.tools).toHaveLength(1);
  expect((await second.runtime.getCatalog()).diagnostics).toHaveLength(1);
  expect(list.mock.calls).toEqual([["first"], ["second"], ["first"]]);
  expect(listen).toHaveBeenCalledTimes(3);
  expect(subscriptionObservation).not.toHaveBeenCalled();
});

it("waits for the new tool listing after a warm catalog's refused credential is replaced", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(performance, "now").mockReturnValue(1000);
  const { runtime, identity, credentials } = createRuntime("warm-replacement");
  const subscription = Promise.withResolvers<void>();
  const refusalReady = Promise.withResolvers<void>();
  const nextPage = Promise.withResolvers<typeof catalogPage>();
  const refusal = new McpOAuthScopeLimitError("Synthetic listing refusal");
  const replacementPage = { tools: [{ name: "search", inputSchema: { type: "object" } }] };
  credentials.prepareRead()({ authorizationId: "initial-listing" });
  listen.mockResolvedValueOnce({ closed: subscription.promise }).mockResolvedValue(undefined);
  list
    .mockResolvedValueOnce(catalogPage)
    .mockImplementationOnce(async () => {
      await refusalReady.promise;
      observeMcpOAuthStartupAuthorization(identity, admission, refusal, "scopeRefused");
      throw refusal;
    })
    .mockReturnValueOnce(nextPage.promise);

  try {
    const warm = await runtime.getCatalog();
    expect(warm.tools.map((tool) => tool.toolName)).toEqual(["read"]);
    subscription.resolve();
    await subscription.promise;
    expect(await runtime.getCatalog()).toBe(warm);

    refusalReady.resolve();
    const diagnostic = expect.objectContaining({ serverName: "docs", message: refusal.message });
    await vi.waitFor(() => expect(runtime.peekCatalog()?.diagnostics).toEqual([diagnostic]));
    const refused = await runtime.getCatalog();
    expect(refused.diagnostics).toEqual([diagnostic]);
    expect(refused.tools.map((tool) => tool.toolName)).toEqual(["read"]);
    expect(list).toHaveBeenCalledTimes(2);

    credentials.fence()(true, { authorizationId: "replacement-listing" });
    const received = vi.fn<(catalog: McpToolCatalog) => void>();
    const callers = Promise.all([
      runtime.getCatalog().then(received),
      runtime.getCatalog().then(received),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(3);
    expect(received).not.toHaveBeenCalled();

    nextPage.resolve(replacementPage);
    await callers;
    expect(received).toHaveBeenCalledTimes(2);
    for (const [catalog] of received.mock.calls) {
      expect(catalog.tools.map((tool) => tool.toolName)).toEqual(["search"]);
      expect(catalog.diagnostics).toBeUndefined();
    }
    expect(list).toHaveBeenCalledTimes(3);
  } finally {
    refusalReady.resolve();
    nextPage.resolve(replacementPage);
    vi.useRealTimers();
  }
});

it("recovers a native catalog after its requester's subscription refusal and credential replacement", async () => {
  vi.spyOn(performance, "now").mockReturnValue(1000);
  const { runtime, identity, credentials } = createRuntime("native");
  const other = createRuntime("other");
  const context = {
    capabilityContext: {},
    capabilities: {},
    roots: { roots: [] },
    assertCurrent() {},
  };
  const acquire = async () => {
    const view = await acquireNativeMcpServer(runtime, "docs", context);
    onTestFinished(view.release);
    return view;
  };
  const initialSubscription = Promise.withResolvers<void>();
  const replacementSubscription = Promise.withResolvers<void>();
  const refusal = new McpOAuthScopeLimitError("Synthetic subscription setup refusal");
  credentials.prepareRead()({ authorizationId: "original" });
  listen
    .mockResolvedValueOnce({ closed: initialSubscription.promise })
    .mockImplementationOnce(async () => {
      observeMcpOAuthStartupAuthorization(identity, admission, refusal, "scopeRefused", "original");
      throw refusal;
    })
    .mockResolvedValueOnce({ closed: replacementSubscription.promise });
  list.mockResolvedValue(catalogPage);

  const originalView = await acquire();
  const event = vi.fn();
  originalView.subscribe(event);
  initialSubscription.resolve();
  await initialSubscription.promise;
  expect(event).toHaveBeenCalledExactlyOnceWith({ kind: "invalidated" });

  const failedView = await acquire();
  expect(failedView.runtime).toBe(originalView.runtime);
  const failed = await failedView.runtime.getCatalog();
  expect(failed.diagnostics).toEqual([expect.objectContaining({ message: refusal.message })]);
  expect(list.mock.calls).toEqual([["native"]]);

  const unchanged = credentials.fence();
  expect(await failedView.runtime.getCatalog()).toBe(failed);
  unchanged(true, { authorizationId: "original" });
  other.credentials.fence()(true, { authorizationId: "other-replacement" });
  expect((await acquire()).runtime).toBe(originalView.runtime);
  expect(await failedView.runtime.getCatalog()).toBe(failed);
  expect(listen.mock.calls).toEqual([["native"], ["native"]]);

  credentials.fence()(true, { authorizationId: "replacement" });
  const recoveredView = await acquire();
  expect(recoveredView.runtime).toBe(originalView.runtime);
  const recovered = await recoveredView.runtime.getCatalog();
  expect(recovered.diagnostics).toBeUndefined();
  expect(recovered.tools).toHaveLength(1);
  expect((await acquire()).runtime).toBe(originalView.runtime);
  expect(list.mock.calls).toEqual([["native"], ["native"]]);
  expect(listen.mock.calls).toEqual([["native"], ["native"], ["native"]]);
  expect(connect.mock.calls).toEqual([["native"]]);
});

it("keeps the normal catalog retry deadline for ordinary request errors", async () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
  const { runtime, credentials } = createRuntime("ordinary");
  listen.mockResolvedValue(undefined);
  list.mockRejectedValueOnce(new Error("Synthetic catalog error")).mockResolvedValue(catalogPage);

  expect((await runtime.getCatalog()).diagnostics).toHaveLength(1);
  credentials.fence()(true, { authorizationId: "new-grant" });
  clock.mockReturnValue(5999);
  expect((await runtime.getCatalog()).diagnostics).toHaveLength(1);
  expect(list).toHaveBeenCalledOnce();

  clock.mockReturnValue(6001);
  await vi.waitFor(async () => {
    const catalog = await runtime.getCatalog();
    expect(catalog.diagnostics).toBeUndefined();
    expect(catalog.tools).toHaveLength(1);
  });
  expect(list).toHaveBeenCalledTimes(2);
});
