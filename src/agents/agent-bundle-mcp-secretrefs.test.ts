import { expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { OpenClawSchema } from "../config/zod-schema.js";
import { activateSecretsRuntimeSnapshot } from "../secrets/runtime.js";
import { setupSecretsRuntimeSnapshotTestHooks } from "../secrets/runtime.test-support.ts";
import {
  readMcpFixtureMessage,
  replyMcpFixtureResult,
  startMcpHttpFixture,
} from "./agent-bundle-mcp-lifecycle.test-support.js";
import { createSessionMcpRuntime } from "./agent-bundle-mcp-runtime.js";
import { closeProviderTransportDispatcherPool } from "./provider-transport-dispatcher-pool.js";

const { prepareSecretsRuntimeSnapshot } = setupSecretsRuntimeSnapshotTestHooks();

it("discovers and calls a real HTTP MCP server with a reference while isolating an unavailable sibling", async () => {
  const credential = "Bearer synthetic-mcp-wire-proof";
  const observed: Array<{ path: string; authorization: string | undefined; method?: string }> = [];
  const server = await startMcpHttpFixture(async (request, response) => {
    const record = {
      path: request.url ?? "/",
      authorization: request.headers.authorization,
      method: undefined as string | undefined,
    };
    observed.push(record);
    if (request.headers.authorization !== credential) {
      response.writeHead(401).end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(request.method === "DELETE" ? 200 : 405).end();
      return;
    }
    const message = await readMcpFixtureMessage(request);
    record.method = message.method;
    if (message.method === "server/discover") {
      response.writeHead(400).end();
      return;
    }
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    if (message.method === "initialize") {
      replyMcpFixtureResult(response, message, {
        protocolVersion: message.params?.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "secretref-proof", version: "1" },
      });
    } else if (message.method === "tools/list") {
      replyMcpFixtureResult(response, message, {
        tools: [
          {
            name: "probe",
            description: "Verify a protected request",
            inputSchema: { type: "object" },
          },
        ],
      });
    } else if (message.method === "tools/call") {
      replyMcpFixtureResult(response, message, {
        content: [{ type: "text", text: "protected-request-accepted" }],
      });
    } else {
      replyMcpFixtureResult(response, message, {});
    }
  });
  const source: OpenClawConfig = {
    plugins: { enabled: false },
    mcp: {
      servers: {
        healthy: {
          url: server.url + "/healthy",
          transport: "streamable-http",
          headers: {
            Authorization: { source: "env", provider: "default", id: "MCP_WIRE_PROOF_KEY" },
          },
        },
        unavailable: {
          url: server.url + "/unavailable",
          transport: "streamable-http",
          headers: {
            Authorization: { source: "env", provider: "default", id: "MCP_WIRE_PROOF_MISSING" },
          },
        },
      },
    },
  };
  let runtime: ReturnType<typeof createSessionMcpRuntime> | undefined;
  try {
    expect(OpenClawSchema.parse(source).mcp).toEqual(source.mcp);
    const snapshot = await prepareSecretsRuntimeSnapshot({
      config: source,
      env: { MCP_WIRE_PROOF_KEY: credential },
      includeAuthStoreRefs: false,
      allowUnavailableSecretOwners: true,
      loadablePluginOrigins: new Map(),
    });
    activateSecretsRuntimeSnapshot(snapshot);
    expect(JSON.stringify(snapshot.config)).not.toContain(credential);
    expect(JSON.stringify(snapshot.sourceConfig)).not.toContain(credential);
    runtime = createSessionMcpRuntime({
      sessionId: "mcp-secretref-wire-proof",
      workspaceDir: process.cwd(),
      cfg: snapshot.config,
      manifestRegistry: { plugins: [] },
    });
    const catalog = await runtime.getCatalog();
    expect(catalog.servers.healthy?.toolCount).toBe(1);
    expect(catalog.diagnostics).toEqual([expect.objectContaining({ serverName: "unavailable" })]);
    await expect(runtime.callTool("healthy", "probe", {})).resolves.toMatchObject({
      content: [{ type: "text", text: "protected-request-accepted" }],
    });
    expect(observed.length).toBeGreaterThan(0);
    expect(
      observed.every((entry) => entry.path === "/healthy" && entry.authorization === credential),
    ).toBe(true);
    expect(observed.filter((entry) => entry.method === "tools/call")).toHaveLength(1);
  } finally {
    await runtime?.dispose();
    await runtime?.joinCleanup?.();
    await closeProviderTransportDispatcherPool();
    await server.close();
  }
});
