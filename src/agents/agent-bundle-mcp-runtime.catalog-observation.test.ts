import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSessionMcpRuntime } from "./agent-bundle-mcp-runtime.js";
import { requesterMcpOAuthIdentity } from "./mcp-oauth-identity.js";
import { McpOAuthScopeLimitError } from "./mcp-oauth-scope-limit.js";
import {
  observeMcpOAuthStartupAuthorization,
  retainMcpOAuthAuthorizationState,
} from "./mcp-oauth-store.authorization.js";
import { recordMcpStartupAuthorization, resetMcpStartupBackoff } from "./mcp-startup-backoff.js";

const { list, listen } = vi.hoisted(() => ({ list: vi.fn(), listen: vi.fn() }));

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
    transport: { requester: options.requesterScope.requesterSenderId, async close() {} },
  }),
}));

vi.mock("./mcp-tool-call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mcp-tool-call.js")>()),
  traceMcpHandshake: (_target: unknown, connect: () => Promise<void>) => connect(),
  SessionMcpClient: class {
    requester = "";
    async connect(transport: { requester: string }) {
      this.requester = transport.requester;
    }
    async close() {}
    setRequestHandler() {}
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
      return listen();
    }
  },
}));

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
