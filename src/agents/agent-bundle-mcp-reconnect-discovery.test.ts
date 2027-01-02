import { expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSessionMcpRuntime } from "./agent-bundle-mcp-runtime.js";
import { operatorMcpOAuthIdentity } from "./mcp-oauth-identity.js";
import { McpOAuthScopeLimitError } from "./mcp-oauth-scope-limit.js";
import {
  observeMcpOAuthStartupAuthorization,
  retainMcpOAuthAuthorizationState,
} from "./mcp-oauth-store.authorization.js";
import { resetMcpStartupBackoff } from "./mcp-startup-backoff.js";

const { connect, list } = vi.hoisted(() => ({ connect: vi.fn(), list: vi.fn() }));

// mock-isolation: load only the declared synthetic servers.
vi.mock("./embedded-agent-mcp.js", () => ({
  loadEmbeddedAgentMcpConfig: ({ cfg }: { cfg: OpenClawConfig }) => ({
    mcpServers: cfg.mcp?.servers ?? {},
    diagnostics: [],
  }),
}));

vi.mock("./mcp-transport.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mcp-transport.js")>()),
  resolveMcpTransport: (name: string) => ({
    description: name,
    transportType: "streamable-http",
    connectionTimeoutMs: 1_000,
    requestTimeoutMs: 1_000,
    supportsParallelToolCalls: false,
    transport: { name, async close() {} },
  }),
}));

vi.mock("./mcp-tool-call.js", async (importOriginal) => {
  class ModeledClient {
    name = "";
    onclose?: () => void;
    async connect(transport: { name: string }) {
      this.name = transport.name;
      await connect(this);
    }
    async close() {}
    setRequestHandler() {}
    setNotificationHandler() {}
    getProtocolEra() {
      return "legacy";
    }
    getServerCapabilities() {
      return { tools: {} };
    }
    getServerVersion() {
      return undefined;
    }
    getInstructions() {
      return undefined;
    }
    request(message: { method: string }) {
      expect(message.method).toBe("tools/list");
      return list(this.name);
    }
  }
  return {
    ...(await importOriginal<typeof import("./mcp-tool-call.js")>()),
    traceMcpHandshake: (_target: unknown, start: () => Promise<void>) => start(),
    SessionMcpClient: ModeledClient,
  };
});

const admission = {
  identity: { key: "modeled-reconnect", canonicalPath: "/modeled/reconnect" },
  coordinationKey: "modeled-reconnect",
  databasePath: "/modeled/reconnect",
  assertCurrent() {},
  isCurrent: () => true,
};

function toolPage(name: string) {
  return { tools: [{ name, inputSchema: { type: "object" } }] };
}

it("gives concurrent discovery callers the fresh catalog after a replacement clears an initialization refusal", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
  const serverUrl = "https://library.example.test/mcp";
  const identity = operatorMcpOAuthIdentity("library", serverUrl);
  const credentials = retainMcpOAuthAuthorizationState(admission, identity.storeKey);
  const runtime = createSessionMcpRuntime({
    workspaceDir: "/modeled/workspace",
    sessionId: "modeled-reconnect",
    cfg: {
      mcp: {
        servers: {
          library: {
            url: serverUrl,
            auth: "oauth",
            oauth: { strictScope: true, scope: "docs.read docs.search" },
          },
          index: { url: "https://index.example.test/mcp" },
        },
      },
    },
  });
  const replacementPage = Promise.withResolvers<ReturnType<typeof toolPage>>();
  const listingStarted = vi.fn();
  const refusal = new McpOAuthScopeLimitError("Modeled initialization refusal");
  const unrelatedFailure = new Error("Modeled index initialization failure");
  let closeLibrary: (() => void) | undefined;
  let libraryConnection = 0;
  credentials.prepareRead()({ authorizationId: "prior-grant" });
  connect.mockImplementation(async (client: { name: string; onclose?: () => void }) => {
    if (client.name === "index") {
      throw unrelatedFailure;
    }
    if (++libraryConnection === 2) {
      observeMcpOAuthStartupAuthorization(identity, admission, refusal, "scopeRefused");
      throw refusal;
    }
    closeLibrary = client.onclose;
  });
  list.mockResolvedValueOnce(toolPage("read")).mockImplementationOnce(() => {
    listingStarted();
    return replacementPage.promise;
  });

  try {
    const warm = await runtime.getCatalog();
    expect(warm.tools.map((tool) => tool.toolName)).toEqual(["read"]);
    expect(closeLibrary).toBeTypeOf("function");
    closeLibrary?.();
    await runtime.getCatalog();
    await vi.waitFor(() =>
      expect(runtime.peekCatalog()?.diagnostics).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            serverName: "library",
            message: expect.stringContaining(refusal.message),
          }),
        ]),
      ),
    );

    credentials.fence()(true, { authorizationId: "replacement-grant" });
    const received = vi.fn();
    const first = runtime.getCatalog().then(received);
    const second = runtime.getCatalog().then(received);
    await vi.waitFor(() => expect(listingStarted).toHaveBeenCalledOnce());
    expect(received).not.toHaveBeenCalled();
    replacementPage.resolve(toolPage("search"));
    await Promise.all([first, second]);

    expect(received).toHaveBeenCalledTimes(2);
    expect(received.mock.calls[0]?.[0]).toBe(received.mock.calls[1]?.[0]);
    expect(received.mock.calls[0]?.[0]).toMatchObject({
      tools: [{ toolName: "search" }],
      diagnostics: [
        { serverName: "index", message: expect.stringContaining(unrelatedFailure.message) },
      ],
    });
    expect(list.mock.calls).toEqual([["library"], ["library"]]);
    const connected = connect.mock.calls.map(([client]) => client.name);
    expect([...connected.slice(0, 2).toSorted(), ...connected.slice(2)]).toEqual([
      "index",
      "library",
      "library",
      "library",
    ]);
  } finally {
    replacementPage.resolve(toolPage("search"));
    await runtime.dispose();
    credentials.release();
    resetMcpStartupBackoff();
    clock.mockRestore();
    vi.useRealTimers();
  }
});
