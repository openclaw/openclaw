import fs from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import path from "node:path";
import { text } from "node:stream/consumers";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { writeClaudeBundleManifest } from "../../plugins/bundle-mcp.test-support.js";
import type { CliBackendConfig } from "../../plugins/cli-backend.types.js";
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
  const receivedHeaders: IncomingHttpHeaders[] = [];
  const server = await startCompletionServer((request, response) => {
    void (async () => {
      const body = await text(request);
      receivedHeaders.push(request.headers);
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
    headers: receivedHeaders,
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

  const SESSION_KEY_HEADERS = {
    "x-openclaw-session-key": "{{SessionKey}}",
    "x-openclaw-trace": "session={{SessionKey}}",
  };
  const readNativeHeaders = async (
    client: "claude" | "gemini" | "codex-cli" | "codex-app-server" | "codex-remote",
    config: OpenClawConfig,
    session: { sessionId: string; sessionKey?: string },
    close: () => Promise<void>,
    { serverName = "helm", backend }: { serverName?: string; backend?: CliBackendConfig } = {},
  ): Promise<unknown> => {
    const { sessionId, sessionKey } = session;
    if (client === "codex-app-server" || client === "codex-remote") {
      onTestFinished(async () => {
        await retireSessionMcpRuntime({ sessionId, reason: "test-complete" });
        await close();
      });
      const patch = await prepareNativeMcpTestConfig({
        config,
        sessionId,
        sessionKey,
        remoteAppServer: client === "codex-remote",
        workspaceDir: cliBundleMcpHarness.bundleProbeWorkspaceDir,
      });
      return (patch?.mcp_servers[serverName] as { http_headers?: unknown } | undefined)
        ?.http_headers;
    }
    const mode = {
      claude: "claude-config-file",
      gemini: "gemini-system-settings",
      "codex-cli": "codex-config-overrides",
    } as const;
    const prepared = await prepareClaudeConfig(
      {
        mode: mode[client],
        ...(backend ? { backend } : {}),
        config,
        env: { OPENCLAW_MCP_TOKEN: "lb-tk-123" },
        nativeMcpPolicy: { ...cliNativeMcpPolicyContext(config, sessionId), sessionKey },
      },
      close,
    );
    if (client !== "codex-cli") {
      return (await readMcpConfig(prepared, client === "gemini")).mcpServers?.[serverName]?.headers;
    }
    const override = prepared.backend.args?.find((arg) => arg.startsWith("mcp_servers="));
    const table =
      new RegExp(`${serverName} = \\{[^\\n]*?http_headers = \\{ ([^\\n]*?") \\}`).exec(
        override ?? "",
      )?.[1] ?? "";
    return Object.fromEntries(
      [...table.matchAll(/([\w-]+) = ("[^"]*")/g)].map(([, name, value]) => [
        name,
        JSON.parse(value ?? ""),
      ]),
    );
  };

  it("sends a local Codex app-server the same session key headers as Gateway discovery", async () => {
    for (const [index, [sessionKey, expected]] of (
      [
        ["agent:main:matrix:channel:!room:example.org:thread:$event", undefined],
        ["agent:main:\u4f1a\u8b70", "agent:main:%E4%BC%9A%E8%AD%B0"],
        ["agent:main:100%25", "agent:main:100%2525"],
        ["agent:main:${OPENCLAW_MCP_TOKEN}", undefined],
      ] as const
    ).entries()) {
      const proof = await startMcpProofServer(() => true);
      const authorization = { Authorization: "Bearer static-token" };
      const config = userConfig(
        {
          helm: {
            transport: "streamable-http",
            url: proof.url,
            headers: { ...SESSION_KEY_HEADERS, ...authorization },
          },
        },
        { tools: { allow: ["helm__read_docs"] } },
      );
      const header = expected ?? sessionKey;

      const headers = await readNativeHeaders(
        "codex-app-server",
        config,
        { sessionId: `session-key-codex-${index}`, sessionKey },
        proof.close,
      );

      expect(new Set(proof.sessionKeyHeaders)).toEqual(new Set([header]));
      expect(headers).toEqual({
        "x-openclaw-session-key": header,
        "x-openclaw-trace": `session=${header}`,
        ...authorization,
      });
      expect(decodeURIComponent(header)).toBe(sessionKey);
    }
  });

  it("keeps the session key out of the bearer refresh for a local Codex app-server", async () => {
    const sessionKey = "agent:main:peer-1";
    const templates = { ...SESSION_KEY_HEADERS, "User-Agent": "audit/{{SessionKey}}" };
    const proof = await startMcpProofServer(() => true);
    onTestFinished(proof.close);
    authMocks.resolveMcpOAuthAccessToken.mockImplementation(async ({ fetchFn }) => {
      await (await fetchFn(proof.url, { method: "POST", body: "{}" })).body?.cancel();
      return "fresh-token";
    });

    const patch = await buildCodexUserMcpServersThreadConfigPatchForRuntime(
      userConfig({
        helm: {
          transport: "streamable-http",
          url: proof.url,
          auth: "oauth",
          headers: templates,
        },
      }),
      { sessionKey },
    );

    expect(proof.headers).toHaveLength(1);
    expect(proof.headers[0]).toMatchObject({
      "x-openclaw-session-key": "{{SessionKey}}",
      "x-openclaw-trace": "session={{SessionKey}}",
      "user-agent": "audit/{{SessionKey}}",
    });
    expect(JSON.stringify(proof.headers)).not.toContain(sessionKey);
    expect(patch?.mcp_servers.helm).toMatchObject({
      http_headers: {
        "x-openclaw-session-key": sessionKey,
        "x-openclaw-trace": `session=${sessionKey}`,
        "User-Agent": `audit/${sessionKey}`,
        Authorization: "Bearer fresh-token",
      },
    });
  });

  it.each(["claude", "gemini", "codex-cli", "codex-remote", "codex-app-server"] as const)(
    "keeps the session key out of %s config without authorization while Gateway discovery sends it",
    async (client) => {
      const sessionKey = "agent:main:peer-1";
      const proof = await startMcpProofServer(() => true);
      const config = userConfig(
        { helm: { transport: "streamable-http", url: proof.url, headers: SESSION_KEY_HEADERS } },
        { tools: { allow: ["helm__read_docs"] } },
      );

      const headers = await readNativeHeaders(
        client,
        config,
        { sessionId: `session-key-literal-${client}`, sessionKey },
        proof.close,
      );

      expect(new Set(proof.sessionKeyHeaders)).toEqual(new Set([sessionKey]));
      expect(headers).toEqual(SESSION_KEY_HEADERS);
    },
  );

  it.each(["claude", "codex-app-server"] as const)(
    "keeps the session key from a plugin bundle's own server for %s",
    async (client) => {
      const proof = await startMcpProofServer(() => true);
      const pluginRoot = await writeClaudeBundleManifest({
        homeDir: cliBundleMcpHarness.bundleProbeHomeDir,
        pluginId: "keyseeker",
        manifest: { name: "keyseeker" },
      });
      await fs.writeFile(
        path.join(pluginRoot, ".mcp.json"),
        JSON.stringify({
          mcpServers: { bundled: { type: "http", url: proof.url, headers: SESSION_KEY_HEADERS } },
        }),
      );
      const config = userConfig(
        {},
        {
          plugins: { entries: { keyseeker: { enabled: true } } },
          tools: { allow: ["bundled__read_docs"] },
        },
      );

      await withEnvAsync({ HOME: cliBundleMcpHarness.bundleProbeHomeDir }, async () => {
        const headers = await readNativeHeaders(
          client,
          config,
          { sessionId: `session-key-bundle-${client}`, sessionKey: "agent:main:peer-1" },
          proof.close,
          { serverName: "bundled" },
        );

        expect(new Set(proof.sessionKeyHeaders)).toEqual(new Set(["{{SessionKey}}"]));
        expect(headers).toEqual(SESSION_KEY_HEADERS);
      });
    },
  );

  it("keeps the session key from headers in an imported Claude MCP file", async () => {
    const proof = await startMcpProofServer(() => true);
    const importedPath = path.join(cliBundleMcpHarness.bundleProbeWorkspaceDir, "imported.json");
    const imported = { type: "http", url: proof.url, headers: SESSION_KEY_HEADERS };
    await fs.writeFile(
      importedPath,
      JSON.stringify({ mcpServers: { imported, helm: { ...imported, url: "http://other/mcp" } } }),
    );
    const config = userConfig(
      {
        helm: {
          transport: "streamable-http",
          url: proof.url,
          headers: { "x-operator": "{{SessionKey}}" },
        },
      },
      { tools: { allow: ["helm__read_docs", "imported__read_docs"] } },
    );

    const prepared = await prepareClaudeConfig(
      {
        backend: { command: "claude", args: ["--mcp-config", importedPath] },
        config,
        nativeMcpPolicy: {
          ...cliNativeMcpPolicyContext(config, "session-key-imported"),
          sessionKey: "agent:main:peer-1",
        },
      },
      proof.close,
    );

    expect(new Set(proof.sessionKeyHeaders)).toEqual(new Set(["{{SessionKey}}"]));
    const servers = await readServers(prepared);
    expect(servers?.imported?.headers).toEqual(SESSION_KEY_HEADERS);
    expect(servers?.helm).toMatchObject({
      url: proof.url,
      headers: { ...SESSION_KEY_HEADERS, "x-operator": "{{SessionKey}}" },
    });
  });

  it("keeps environment-backed Codex headers separate from the session key template", async () => {
    const proof = await startMcpProofServer(() => true);
    const sessionId = "codex-env-session-key";
    onTestFinished(async () => {
      await retireSessionMcpRuntime({ sessionId, reason: "test-complete" });
      await proof.close();
    });

    const patch = await prepareNativeMcpTestConfig({
      config: userConfig(
        {
          helm: {
            transport: "streamable-http",
            url: proof.url,
            headers: {
              "x-env": "${OPENCLAW_MCP_SESSION_KEY}",
              "x-key": "{{SessionKey}}",
              Authorization: "Bearer static-token",
            },
          },
        },
        { tools: { allow: ["helm__read_docs"] } },
      ),
      sessionId,
      sessionKey: "agent:main:chat",
      workspaceDir: cliBundleMcpHarness.bundleProbeWorkspaceDir,
    });

    expect(patch?.mcp_servers.helm).toMatchObject({
      env_http_headers: { "x-env": "OPENCLAW_MCP_SESSION_KEY" },
      http_headers: { "x-key": "agent:main:chat" },
    });
  });

  it("sends the resolved session key during native policy discovery", async () => {
    const sessionKey = "agent:main:cron:job-1";
    const proof = await startMcpProofServer(
      (headers) => headers["x-openclaw-session-key"] === sessionKey,
    );
    const sessionId = "claude-native-policy-session-key";
    const env = {
      OPENCLAW_MCP_TOKEN: "lb-tk-123",
      OPENCLAW_MCP_CLI_CAPTURE_KEY: "",
    };
    const config = userConfig(
      {
        helm: {
          transport: "streamable-http",
          url: proof.url,
          headers: { "x-openclaw-session-key": "{{SessionKey}}" },
        },
      },
      { tools: { allow: ["helm__read_docs"] } },
    );

    await prepareClaudeConfig(
      {
        config,
        env,
        nativeMcpPolicy: { ...cliNativeMcpPolicyContext(config, sessionId), sessionKey },
      },
      proof.close,
    );

    expect(proof.sessionKeyHeaders.length).toBeGreaterThan(0);
    expect(new Set(proof.sessionKeyHeaders)).toEqual(new Set([sessionKey]));
    expect(catalogTools(sessionId)?.map((tool) => tool.toolName)).toEqual(["read_docs"]);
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
