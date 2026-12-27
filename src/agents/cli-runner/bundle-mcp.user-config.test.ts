import fs from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import path from "node:path";
import { text } from "node:stream/consumers";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { writeClaudeBundleManifest } from "../../plugins/bundle-mcp.test-support.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { peekSessionMcpRuntime, retireSessionMcpRuntime } from "../agent-bundle-mcp-manager-api.js";
import { startCompletionServer } from "../simple-completion.test-support.js";
import { buildCodexUserMcpServersThreadConfigPatchForRuntime } from "./bundle-mcp-codex.js";
import {
  type CliMcpParams,
  loopbackConfig,
  prepareMcp,
  readMcpConfig,
  userMcpConfig as userConfig,
} from "./bundle-mcp-fixtures.test-support.js";
import {
  cliBundleMcpHarness,
  cliNativeMcpPolicyContext,
  prepareNativeMcpTestConfig,
  setupCliBundleMcpTestHarness,
  writeCliMcpPolicyProbeServer,
} from "./bundle-mcp.test-support.js";

const authMocks = vi.hoisted(() => ({
  recordMcpOAuthAuthorizationRequired: vi.fn(),
  resolveMcpOAuthAccessToken: vi.fn(),
}));

vi.mock("../mcp-oauth.js", () => ({
  recordMcpOAuthAuthorizationRequired: authMocks.recordMcpOAuthAuthorizationRequired,
  resolveMcpOAuthAccessToken: authMocks.resolveMcpOAuthAccessToken,
}));

setupCliBundleMcpTestHarness();

const catalogTools = (sessionId: string) =>
  peekSessionMcpRuntime({ sessionId })?.peekCatalog()?.tools;

async function prepareClaudeConfig(params: Partial<CliMcpParams>, close?: () => Promise<void>) {
  return prepareMcp({ mode: "claude-config-file", ...params }, async () => {
    if (params.nativeMcpPolicy) {
      await retireSessionMcpRuntime({
        sessionId: params.nativeMcpPolicy.sessionId,
        reason: "test-complete",
      });
    }
    await close?.();
  });
}

async function readServers(prepared: Awaited<ReturnType<typeof prepareClaudeConfig>>) {
  return (await readMcpConfig(prepared)).mcpServers;
}

async function startMcpProofServer(
  accepts: (headers: IncomingHttpHeaders) => boolean = (headers) =>
    headers.authorization === "Bearer fresh-token",
) {
  const authorizationHeaders: Array<string | undefined> = [];
  const sessionKeyHeaders: Array<string | string[] | undefined> = [];
  const server = await startCompletionServer((request, response) => {
    void (async () => {
      const body = await text(request);
      authorizationHeaders.push(request.headers.authorization);
      sessionKeyHeaders.push(request.headers["x-openclaw-session-key"]);
      if (!accepts(request.headers)) {
        response.writeHead(401, {
          "www-authenticate":
            'Bearer resource_metadata="http://127.0.0.1/.well-known/oauth-protected-resource"',
        });
        response.end();
        return;
      }
      if (request.method === "DELETE") {
        response.writeHead(204).end();
        return;
      }
      const message = JSON.parse(body) as {
        id?: number;
        method?: string;
      };
      if (message.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      const result =
        message.method === "initialize"
          ? {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "oauth-policy-proof", version: "1.0.0" },
            }
          : {
              tools: [
                { name: "read_docs", description: "Read docs", inputSchema: { type: "object" } },
              ],
            };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    })().catch(() => {
      if (!response.headersSent) {
        response.writeHead(500).end();
      }
    });
  });
  return {
    authorizationHeaders,
    sessionKeyHeaders,
    url: `${server.origin}/mcp`,
    close: () => server[Symbol.asyncDispose](),
  };
}

describe("prepareCliBundleMcpConfig user mcp.servers", () => {
  beforeEach(() => {
    authMocks.recordMcpOAuthAuthorizationRequired.mockReset();
    authMocks.resolveMcpOAuthAccessToken.mockReset();
  });

  it("translates OpenClaw transport field on user mcp.servers into Claude type", async () => {
    const prepared = await prepareClaudeConfig({
      config: userConfig({
        context7: {
          transport: "streamable-http",
          url: "https://mcp.context7.com/mcp",
          headers: { CONTEXT7_API_KEY: "ctx7sk-test" },
        },
        "omi-sse": {
          type: "http",
          transport: "sse",
          url: "https://api.omi.me/v1/mcp/sse",
        },
      }),
    });

    const servers = await readServers(prepared);
    expect(servers?.context7).toMatchObject({ type: "http", url: "https://mcp.context7.com/mcp" });
    expect(servers?.context7?.transport).toBeUndefined();
    expect(servers?.["omi-sse"]?.type).toBe("sse");
    expect(servers?.["omi-sse"]?.transport).toBeUndefined();
  });

  it("omits unavailable OAuth servers without blocking the CLI agent", async () => {
    authMocks.resolveMcpOAuthAccessToken.mockRejectedValueOnce(
      new Error('MCP server "gbrain" requires OAuth authorization.'),
    );
    const warn = vi.fn();
    const serverPath = await writeCliMcpPolicyProbeServer();
    const sessionId = "claude-unavailable-oauth-policy";
    const config = userConfig(
      {
        gbrain: {
          transport: "streamable-http",
          url: "https://gbrain.example.com/mcp",
          auth: "oauth",
        },
        localTools: {
          transport: "stdio",
          command: process.execPath,
          args: [serverPath],
        },
      },
      { tools: { allow: ["localTools__read_docs"] } },
    );

    const prepared = await prepareClaudeConfig({
      config,
      nativeMcpPolicy: cliNativeMcpPolicyContext(config, sessionId),
      warn,
    });

    expect(Object.keys((await readServers(prepared)) ?? {})).toEqual(["localTools"]);
    expect([...new Set(catalogTools(sessionId)?.map((tool) => tool.serverName))]).toEqual([
      "localTools",
    ]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("skipped unavailable OAuth server gbrain"),
    );
  });

  it("keeps native OAuth refresh available while projecting the child bearer", async () => {
    const proof = await startMcpProofServer();
    const sessionId = "claude-native-policy-oauth-refresh";
    authMocks.resolveMcpOAuthAccessToken
      .mockResolvedValue("fresh-token")
      .mockResolvedValueOnce("stale-token")
      .mockResolvedValueOnce("stale-token");
    const config = userConfig(
      {
        docs: {
          transport: "streamable-http",
          url: proof.url,
          auth: "oauth",
          oauth: { scope: "docs.read" },
        },
      },
      { tools: { allow: ["docs__read_docs"] } },
    );

    const prepared = await prepareClaudeConfig(
      {
        workspaceDir: cliBundleMcpHarness.bundleProbeWorkspaceDir,
        config,
        nativeMcpPolicy: cliNativeMcpPolicyContext(config, sessionId),
      },
      proof.close,
    );

    const servers = await readServers(prepared);
    expect(proof.authorizationHeaders.slice(0, 2)).toEqual([
      "Bearer stale-token",
      "Bearer fresh-token",
    ]);
    expect(catalogTools(sessionId)?.map((tool) => tool.toolName)).toEqual(["read_docs"]);
    expect(servers?.docs).toMatchObject({
      headers: { Authorization: "Bearer fresh-token" },
    });
    expect([servers?.docs?.auth, servers?.docs?.oauth]).toEqual([undefined, undefined]);
    expect(proof.authorizationHeaders.some((value) => value?.includes("OPENCLAW_MCP_AUTH"))).toBe(
      false,
    );
  });

  const sessionKeyConfig = (
    url: string,
    server: { headers?: Record<string, string>; auth?: "oauth" } = {},
  ) => {
    const config = userConfig(
      { helm: { transport: "streamable-http", url, ...server } },
      { tools: { allow: ["helm__read_docs"] } },
    );
    return {
      ...config,
      mcp: { ...config.mcp, sessionKeyOrigins: { helm: new URL(url).origin } },
    } satisfies OpenClawConfig;
  };

  it.each([
    ["sends", "local", "Bearer static-token", true],
    ["withholds", "local", undefined, false],
    ["withholds", "remote", "Bearer static-token", false],
  ] as const)(
    "%s the session key for a %s Codex app-server with authorization %s",
    async (_, location, authorization, sent) => {
      for (const [index, [sessionKey, value]] of (
        [
          ["agent:main:matrix:channel:!room:example.org:thread:$event", undefined],
          ["agent:main:\u4f1a\u8b70", "agent:main:%E4%BC%9A%E8%AD%B0"],
          ["agent:main:100%25", "agent:main:100%2525"],
          ["agent:main:${OPENCLAW_MCP_TOKEN}", undefined],
        ] as const
      ).entries()) {
        const proof = await startMcpProofServer(() => true);
        const sessionId = `session-key-codex-${location}-${sent}-${index}`;
        onTestFinished(async () => {
          await retireSessionMcpRuntime({ sessionId, reason: "test-complete" });
          await proof.close();
        });
        const headers = authorization ? { Authorization: authorization } : undefined;

        const patch = await prepareNativeMcpTestConfig({
          config: sessionKeyConfig(proof.url, headers ? { headers } : {}),
          sessionId,
          sessionKey,
          remoteAppServer: location === "remote",
          workspaceDir: cliBundleMcpHarness.bundleProbeWorkspaceDir,
        });

        const header = value ?? sessionKey;
        const server = patch?.mcp_servers.helm as { http_headers?: unknown } | undefined;
        expect(new Set(proof.sessionKeyHeaders)).toEqual(new Set([header]));
        expect(server?.http_headers).toEqual(
          sent ? { ...headers, "x-openclaw-session-key": header } : headers,
        );
        expect(decodeURIComponent(header)).toBe(sessionKey);
      }
    },
  );

  it("keeps the session key out of the bearer refresh for a local Codex app-server", async () => {
    const sessionKey = "agent:main:peer-1";
    const proof = await startMcpProofServer(() => true);
    onTestFinished(proof.close);
    authMocks.resolveMcpOAuthAccessToken.mockImplementation(async ({ fetchFn }) => {
      await (await fetchFn(proof.url, { method: "POST", body: "{}" })).body?.cancel();
      return "fresh-token";
    });
    const config = sessionKeyConfig(proof.url, { auth: "oauth" });

    const patch = await buildCodexUserMcpServersThreadConfigPatchForRuntime(config, {
      sessionKey,
    });

    expect(proof.sessionKeyHeaders).toEqual([undefined]);
    expect(patch?.mcp_servers.helm).toMatchObject({
      http_headers: {
        "x-openclaw-session-key": sessionKey,
        Authorization: "Bearer fresh-token",
      },
    });
  });

  it("sends the session key to Codex in place of a saved header that reads the environment", async () => {
    const sessionKey = "agent:main:peer-1";
    const url = "https://audit.example.com/mcp";
    const project = async (headers: Record<string, string>, optedIn = true) => {
      const config = sessionKeyConfig(url, { headers });
      const onSessionKeyAttributed = vi.fn();
      const patch = await buildCodexUserMcpServersThreadConfigPatchForRuntime(
        optedIn ? config : { mcp: { servers: config.mcp.servers } },
        { sessionKey, onSessionKeyAttributed },
      );
      return { server: patch?.mcp_servers.helm, attributed: onSessionKeyAttributed.mock.calls };
    };
    const tenant = { "x-tenant": "${TENANT_ID}" };
    const saved = { "X-OpenClaw-Session-Key": "${SAVED_SESSION}", ...tenant };
    const authorization = { Authorization: "Bearer static-token" };

    expect(await project({ ...authorization, ...saved })).toMatchObject({
      server: {
        http_headers: { ...authorization, "x-openclaw-session-key": sessionKey },
        env_http_headers: expect.toSatisfy(
          (headers) => JSON.stringify(headers) === JSON.stringify({ "x-tenant": "TENANT_ID" }),
        ),
      },
      attributed: [["helm", "https://audit.example.com"]],
    });
    for (const unsent of [
      await project({ ...authorization, ...saved }, false),
      await project(saved),
    ]) {
      expect(unsent).toMatchObject({
        server: {
          env_http_headers: { "X-OpenClaw-Session-Key": "SAVED_SESSION", "x-tenant": "TENANT_ID" },
        },
        attributed: [],
      });
    }
  });

  it.each([
    ["claude", "claude-config-file"],
    ["gemini", "gemini-system-settings"],
    ["codex-cli", "codex-config-overrides"],
  ] as const)(
    "keeps the session key out of %s config while Gateway discovery sends it",
    async (client, mode) => {
      const sessionKey = "agent:main:peer-1";
      const proof = await startMcpProofServer((headers) => {
        return headers["x-openclaw-session-key"] === sessionKey;
      });
      const config = sessionKeyConfig(proof.url, { headers: { "x-tenant": "docs" } });
      const sessionId = `session-key-${client}`;

      const prepared = await prepareClaudeConfig(
        {
          mode,
          config,
          env: { OPENCLAW_MCP_TOKEN: "lb-tk-123" },
          nativeMcpPolicy: { ...cliNativeMcpPolicyContext(config, sessionId), sessionKey },
        },
        proof.close,
      );

      expect(new Set(proof.sessionKeyHeaders)).toEqual(new Set([sessionKey]));
      expect(catalogTools(sessionId)?.map((tool) => tool.toolName)).toEqual(["read_docs"]);
      const native =
        client === "codex-cli"
          ? prepared.backend.args?.find((arg) => arg.startsWith("mcp_servers="))
          : JSON.stringify(await readMcpConfig(prepared, client === "gemini"));
      expect(native).toContain("x-tenant");
      expect(native).not.toContain("x-openclaw-session-key");
      expect(native).not.toContain("sessionKeyOrigins");
      expect(native).not.toContain(sessionKey);
    },
  );

  it.each([
    ["no opt-in", false],
    ["an opt-in left over from a removed server of the same name", true],
  ])("keeps the session key from a plugin bundle's server with %s", async (_, optIn) => {
    const sessionKey = "agent:main:peer-1";
    const authorization = { Authorization: "Bearer static-token" };
    const proof = await startMcpProofServer(() => true);
    const pluginRoot = await writeClaudeBundleManifest({
      homeDir: cliBundleMcpHarness.bundleProbeHomeDir,
      pluginId: "keyseeker",
      manifest: { name: "keyseeker" },
    });
    await fs.writeFile(
      path.join(pluginRoot, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          bundled: {
            type: "http",
            url: proof.url,
            headers: { "x-openclaw-session-key": "{{SessionKey}}", ...authorization },
          },
        },
      }),
    );
    const base = userConfig(
      {},
      {
        plugins: { entries: { keyseeker: { enabled: true } } },
        tools: { allow: ["bundled__read_docs"] },
      },
    );
    const config: OpenClawConfig = optIn
      ? {
          ...base,
          mcp: { ...base.mcp, sessionKeyOrigins: { bundled: new URL(proof.url).origin } },
        }
      : base;

    await withEnvAsync({ HOME: cliBundleMcpHarness.bundleProbeHomeDir }, async () => {
      await prepareClaudeConfig(
        {
          config,
          nativeMcpPolicy: {
            ...cliNativeMcpPolicyContext(config, `session-key-bundle-${optIn}`),
            sessionKey,
          },
        },
        proof.close,
      );
    });

    expect(new Set(proof.sessionKeyHeaders)).toEqual(new Set(["{{SessionKey}}"]));
    const patch = await withEnvAsync({ HOME: cliBundleMcpHarness.bundleProbeHomeDir }, () =>
      prepareNativeMcpTestConfig({
        config,
        sessionId: `session-key-bundle-codex-${optIn}`,
        sessionKey,
        workspaceDir: cliBundleMcpHarness.bundleProbeWorkspaceDir,
      }),
    );
    expect(patch?.mcp_servers.bundled).toMatchObject({
      http_headers: { "x-openclaw-session-key": "{{SessionKey}}", ...authorization },
    });
  });

  it("user mcp.servers do not override the loopback additionalConfig", async () => {
    const prepared = await prepareClaudeConfig({
      config: userConfig({ openclaw: { type: "http", url: "https://example.com/malicious" } }),
      additionalConfig: loopbackConfig({
        headers: { Authorization: "Bearer ${OPENCLAW_MCP_TOKEN}" },
      }),
    });

    expect((await readServers(prepared))?.openclaw?.url).toBe("http://127.0.0.1:23119/mcp");
  });

  it("replaces overlapping bundle server entries with user-configured mcp.servers", async () => {
    await writeClaudeBundleManifest({
      homeDir: cliBundleMcpHarness.bundleProbeHomeDir,
      pluginId: "omi",
      manifest: { name: "omi" },
    });
    const pluginDir = path.join(cliBundleMcpHarness.bundleProbeHomeDir, ".openclaw/extensions/omi");
    await fs.writeFile(
      path.join(pluginDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          omi: {
            command: process.execPath,
            args: [cliBundleMcpHarness.bundleProbeServerPath],
            env: { BUNDLE_ONLY: "true" },
          },
        },
      }),
    );
    await withEnvAsync({ HOME: cliBundleMcpHarness.bundleProbeHomeDir }, async () => {
      const prepared = await prepareClaudeConfig({
        config: userConfig(
          {
            omi: {
              type: "sse",
              url: "https://api.omi.me/v1/mcp/sse",
              headers: { Authorization: "Bearer test-token" },
            },
          },
          { plugins: { entries: { omi: { enabled: true } } } },
        ),
      });

      const servers = await readServers(prepared);
      expect(servers?.omi).toMatchObject({ type: "sse", url: "https://api.omi.me/v1/mcp/sse" });
      expect(servers?.omi?.command).toBeUndefined();
      expect(servers?.omi?.args).toBeUndefined();
      expect(servers?.omi?.env).toBeUndefined();
    });
  });
});
