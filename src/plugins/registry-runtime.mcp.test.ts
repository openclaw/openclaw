import { expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import {
  startMcpHttpFixture,
  readMcpFixtureMessage,
  replyMcpFixtureResult,
} from "../agents/agent-bundle-mcp-lifecycle.test-support.js";
import { operatorMcpOAuthIdentity } from "../agents/mcp-oauth-identity.js";
import * as oauthStore from "../agents/mcp-oauth-store.js";
import { resolveMcpOAuthAccessToken } from "../agents/mcp-oauth.js";
import { withMcpOAuthTempHome } from "../agents/mcp-oauth.test-harness.js";
import {
  seedMcpOAuthStoreForTest,
  seedRefreshableMcpOAuthStoreForTest,
} from "../agents/mcp-oauth.test-support.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { bindDirectGatewayRequest } from "../gateway/direct-request-authority.js";
import {
  createContext,
  createOperatorClient,
} from "../gateway/server-plugin-in-process-dispatch.test-support.js";
import { resolvePluginOwnedMcpConnection } from "./mcp-auth-status.js";
import { createPluginMetadataSnapshotFixture } from "./plugin-metadata.test-support.js";
import { revokePluginRecord } from "./registry-lifecycle.js";
import { createOwnershipRegistry } from "./registry-ownership.test-support.js";
import { withPluginRuntimeGatewayRequestScope } from "./runtime/gateway-request-scope.js";
import { createPluginRuntime } from "./runtime/index.js";
import { setPluginRuntimeLoadContext } from "./runtime/load-context.js";
import { createToolLoadContext } from "./tools.test-support.js";

it("rejects mixed declarations, local transports and alternative credential sources", () => {
  const shared = { transport: "streamable-http", url: "https://mcp.example.test", auth: "oauth" };
  const resolve = (declaration: Record<string, unknown>, shadow?: Record<string, unknown>) => {
    const plugin = { id: "fixture", mcpServers: { service: declaration } };
    const other = { id: "other", mcpServers: { service: shadow ?? {} } };
    const metadata = createPluginMetadataSnapshotFixture({
      plugins: shadow ? [other, plugin] : [plugin],
    });
    return resolvePluginOwnedMcpConnection({
      config: { plugins: { entries: { fixture: { enabled: true }, other: { enabled: true } } } },
      metadata,
      record: metadata.manifestRegistry.plugins.find((record) => record.id === "fixture")!,
      serverName: "service",
    });
  };
  expect(resolve(shared)).toBeDefined();
  expect(resolve(shared, shared)).toBeUndefined();
  expect(resolve({ ...shared, headers: { "x-test-key": "fixture" } })).toBeUndefined();
  expect(resolve(shared, { ...shared, headers: { "x-route": "other" } })).toBeUndefined();
  expect(resolve({ ...shared, oauth: { identity: "per-requester" } })).toBeUndefined();
  expect(resolve({ ...shared, oauth: { authProfileId: "other-profile" } })).toBeUndefined();
  expect(resolve({ command: "node" })).toBeUndefined();
});

it("lists only an owned signed-in server and dispatches only from its plugin's admin handler", async ({
  signal,
}) => {
  await withMcpOAuthTempHome(async () => {
    const list = vi.fn();
    const call = vi.fn();
    const callStarted = createDeferred();
    const callClosed = createDeferred();
    let holdNextCall = false;
    const fixture = await startMcpHttpFixture(async (request, response) => {
      if (request.method !== "POST") {
        response.writeHead(405).end();
        return;
      }
      const message = await readMcpFixtureMessage(request);
      if (message.method === "server/discover") {
        response.writeHead(400).end();
        return;
      }
      if (request.headers.authorization !== "Bearer synthetic-test-token") {
        response.writeHead(403).end();
        return;
      }
      switch (message.method) {
        case "initialize":
          return replyMcpFixtureResult(response, message, {
            protocolVersion: message.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "fixture", version: "1" },
          });
        case "tools/list":
          list();
          return replyMcpFixtureResult(response, message, {
            tools: [{ name: "example_action", inputSchema: { type: "object" } }],
          });
        case "tools/call":
          if (holdNextCall) {
            holdNextCall = false;
            response.once("close", () => callClosed.resolve());
            callStarted.resolve();
            return; // Leave the response open until the client cancels it.
          }
          call(message.params);
          return replyMcpFixtureResult(response, message, {
            content: [{ type: "text", text: "fixture result" }],
            structuredContent: { fixture: true },
            _meta: { privateFixtureMetadata: true },
          });
        default:
          response.writeHead(202).end();
      }
    });
    // A backend action can use its advertised tool even when agents should never see it.
    const server = {
      url: fixture.url,
      transport: "streamable-http" as const,
      auth: "oauth" as const,
      toolFilter: { exclude: ["example_action"] },
    };
    const plugin = { id: "fixture", rootDir: "/plugins/fixture", mcpServers: { service: server } };
    const other = { id: "other", rootDir: "/plugins/other", mcpServers: { neighbor: server } };
    const registry = createOwnershipRegistry(createPluginRuntime());
    const { api, record } = registry.createApi(plugin.id, plugin);
    const peer = registry.createApi(other.id, other);
    const mcp = api.runtime.mcp;
    try {
      expect(mcp).toBeDefined();
      if (!mcp) {
        throw new Error("Expected a plugin-owned MCP runtime");
      }
      let config: OpenClawConfig = {
        plugins: { entries: { fixture: { enabled: true }, other: { enabled: true } } },
      };
      const metadataSnapshot = createPluginMetadataSnapshotFixture({ plugins: [plugin, other] });
      setPluginRuntimeLoadContext(
        registry.builder.registry,
        createToolLoadContext(config, "/fixture", {
          metadataSnapshot,
          manifestRegistry: metadataSnapshot.manifestRegistry,
        }),
      );
      const run = () => mcp.callTool("service", "example_action", {});
      const discover = () => mcp.listTools("service");
      await expect(discover()).rejects.toThrow(/administrator method/);
      await expect(run()).rejects.toThrow(/administrator method/);
      api.registerGatewayMethod("fixture.list", discover, { scope: "operator.admin" });
      api.registerGatewayMethod("fixture.listForeign", () => mcp.listTools("neighbor"), {
        scope: "operator.admin",
      });
      api.registerGatewayMethod("fixture.readList", discover, { scope: "operator.read" });
      api.registerGatewayMethod("fixture.action", run, { scope: "operator.admin" });
      api.registerGatewayMethod("fixture.read", run, { scope: "operator.read" });
      api.registerGatewayMethod("fixture.absent", () => mcp.callTool("service", "unlisted", {}), {
        scope: "operator.admin",
      });
      peer.api.registerGatewayMethod("other.action", run, { scope: "operator.admin" });
      const client = createOperatorClient({
        profileId: "fixture-admin",
        scopes: ["operator.admin"],
      });
      client.internal = { authenticatedOperator: true };
      client.connect.role = "operator";
      const scope = {
        context: createContext([], () => config),
        client,
        isWebchatConnect: () => false,
        pluginRegistry: registry.builder.registry,
      };
      const invoke = (
        method: string,
        { direct = true, signal: requestSignal }: { direct?: boolean; signal?: AbortSignal } = {},
      ) => {
        const requestScope = { ...scope, signal: requestSignal };
        const frame = { type: "req", id: "test", method } as const;
        if (direct) {
          bindDirectGatewayRequest(frame);
        }
        const respond = vi.fn();
        return withPluginRuntimeGatewayRequestScope(requestScope, async () => {
          await registry.builder.registry.gatewayHandlers[method]!({
            ...requestScope,
            respond,
            req: frame,
            params: {},
          });
          return respond.mock.calls.map(([ok, payload]) => ({ ok, payload }));
        });
      };
      const identity = operatorMcpOAuthIdentity("service", fixture.url);
      const tokens = { access_token: "synthetic-unusable", token_type: "Bearer" };
      for (const store of [
        undefined, // no sign-in
        { tokens, tokenExpiresAt: Date.now() - 1000 },
        { tokens, pendingAuthorizationChallenge: { requiresAuthorization: true as const } },
        { tokens: { ...tokens, refresh_token: "synthetic-refresh" }, refreshClaim: "interrupted" },
      ]) {
        if (store) {
          seedMcpOAuthStoreForTest(identity.storeKey, store);
        }
        await expect(invoke("fixture.list")).resolves.toEqual([{ ok: true, payload: [] }]);
        await expect(invoke("fixture.action")).rejects.toThrow(/not available/);
      }
      expect(list).not.toHaveBeenCalled();
      expect(call).not.toHaveBeenCalled();
      await expect(invoke("fixture.listForeign")).rejects.toThrow(/no active shared OAuth/);
      await expect(invoke("fixture.readList")).rejects.toThrow(/administrator method/);
      seedRefreshableMcpOAuthStoreForTest(identity, "https://auth.example.test");
      const exchanging = createDeferred();
      const release = createDeferred();
      const refresh = resolveMcpOAuthAccessToken({
        identity,
        fetchFn: async () => {
          exchanging.resolve();
          await release.promise;
          return Response.json({
            access_token: "synthetic-test-token",
            token_type: "Bearer",
            expires_in: 3600,
          });
        },
      });
      try {
        await awaitGateBeforeSettlement(exchanging.promise, refresh, "refresh did not reach HTTP");
        // Release the token response only after discovery actually reads the in-flight claim.
        const readStatuses = oauthStore.readMcpOAuthStoreStatuses;
        using reader = vi.spyOn(oauthStore, "readMcpOAuthStoreStatuses");
        reader.mockImplementationOnce(async (...args) => {
          const statuses = await readStatuses(...args);
          release.resolve();
          return statuses;
        });
        const inventory = await invoke("fixture.list");
        expect(list).toHaveBeenCalledOnce();
        expect(inventory).toEqual([{ ok: true, payload: ["example_action"] }]);
      } finally {
        release.resolve();
        await refresh;
      }
      // Forwarded dispatch inherits the very same authenticated client, not its socket frame.
      await expect(invoke("fixture.action", { direct: false })).rejects.toThrow();
      await expect(invoke("fixture.read")).rejects.toThrow();
      await expect(invoke("other.action")).rejects.toThrow();
      await expect(invoke("fixture.absent")).rejects.toThrow();
      expect(call).not.toHaveBeenCalled();
      await expect(invoke("fixture.action")).resolves.toEqual([
        {
          ok: true,
          payload: {
            content: [{ type: "text", text: "fixture result" }],
            structuredContent: { fixture: true },
          },
        },
      ]);
      expect(call).toHaveBeenCalledTimes(1);
      expect(call).toHaveBeenCalledWith({ name: "example_action", arguments: {} });
      client.internal.syntheticClient = true;
      await expect(invoke("fixture.action")).rejects.toThrow();
      delete client.internal.syntheticClient;
      client.connect.scopes = ["operator.read"];
      await expect(invoke("fixture.list")).rejects.toThrow(/administrator method/);
      await expect(invoke("fixture.action")).rejects.toThrow();
      client.connect.scopes = ["operator.admin"];
      config = { ...config, mcp: { servers: { service: server } } };
      await expect(invoke("fixture.list")).rejects.toThrow(/no active shared OAuth/);
      await expect(invoke("fixture.action")).rejects.toThrow(/no active shared OAuth/);
      expect(call).toHaveBeenCalledTimes(1);
      config = { plugins: config.plugins };

      const request = new AbortController();
      holdNextCall = true;
      const pending = invoke("fixture.action", { signal: request.signal });
      await withinTest(
        awaitGateBeforeSettlement(callStarted.promise, pending, "tools/call never reached HTTP"),
        signal,
      );
      request.abort(new Error("Gateway request cancelled"));
      await withinTest(
        Promise.all([
          expect(pending).rejects.toThrow("Gateway request cancelled"),
          callClosed.promise,
        ]),
        signal,
      );
      expect(call).toHaveBeenCalledOnce();

      revokePluginRecord(registry.builder.registry, record);
      await expect(mcp.listTools("service")).rejects.toThrow(/no longer active/);
    } finally {
      await fixture.close();
    }
  }, "plugin-mcp-");
});
