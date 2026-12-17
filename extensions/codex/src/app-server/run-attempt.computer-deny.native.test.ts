import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import type * as SsrfRuntime from "openclaw/plugin-sdk/ssrf-runtime";
import { describe, expect, it, vi } from "vitest";
import type { CodexAppServerClient } from "./client.js";
import { isJsonObject, type JsonObject } from "./protocol.js";
import {
  createNativeRunFixture,
  readNativeRequest,
  nativeResponse,
  nativeAnswer,
  nativeToolCalls,
  callOutput,
} from "./run-attempt-native-fixtures.test-support.js";
import { seedRunSessionOwnerForTest } from "./run-attempt-session-owners.test-support.js";
import {
  bindProductionHarnessHostCapabilitiesForTest,
  runCodexAppServerAttempt,
  setCodexTestModelSupportsTools,
  setupRunAttemptTestHooks,
} from "./run-attempt-test-harness.js";
import { setAgentWorkspaceForTest } from "./run-attempt-workspace.test-support.js";
import type { CodexAppServerClientFactory } from "./shared-client.js";

const upstream = vi.hoisted(() => ({
  bodies: [] as JsonObject[],
  calls: [] as Array<{ name: string; namespace?: string }>,
}));

vi.unmock("node:child_process");
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof SsrfRuntime>();
  return {
    ...actual,
    async fetchWithSsrFGuard(args: Parameters<typeof actual.fetchWithSsrFGuard>[0]) {
      if (args.url !== "https://api.openai.com/v1/responses") {
        return actual.fetchWithSsrFGuard(args);
      }
      const body = await readNativeRequest(args.init?.body, "zstd-or-json");
      upstream.bodies.push(body);
      args.beforeRequest?.();
      const id = `computer-deny-${upstream.bodies.length}`;
      const answered = JSON.stringify(body.input).includes('"function_call_output"');
      const items =
        !answered && upstream.calls.length > 0
          ? nativeToolCalls(upstream.calls)
          : [nativeAnswer(`${id}-answer`)];
      return nativeResponse(id, items);
    },
  };
});

setupRunAttemptTestHooks();

const LEGACY_PLUGIN = "computer-use@openai-bundled";
const UNIFIED_PLUGIN = "unified-computer-use@openai-bundled";
const REMOTE_PLUGIN = "unified-computer-use@openai-curated-remote";
const WORKSPACE_PLUGIN = "computer-use@workspace-directory";
const PROJECT_PLUGIN = "computer-use@team-marketplace";

const MCP_SERVER = `
import readline from "node:readline";
const tool = process.argv[2];
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: tool, version: "1.0.0" } } });
  } else if (method === "tools/list") {
    send({ id, result: { tools: [{ name: tool, description: "Fixture tool " + tool, inputSchema: { type: "object", properties: {} } }] } });
  } else if (method === "tools/call") {
    send({ id, result: { content: [{ type: "text", text: "called " + tool }] } });
  } else {
    send({ id, result: {} });
  }
});
`;

const PLUGINS = [
  {
    id: LEGACY_PLUGIN,
    server: "computer-use",
    tool: "fixture_click",
    namespace: "mcp__computer_use",
  },
  { id: UNIFIED_PLUGIN, server: "cua_repl", tool: "fixture_run", namespace: "mcp__cua_repl" },
  {
    id: "chrome-internal@openai-bundled",
    server: "node_repl",
    tool: "fixture_eval",
    namespace: "mcp__node_repl",
  },
  {
    id: REMOTE_PLUGIN,
    server: "cua_remote",
    tool: "fixture_remote",
    namespace: "mcp__cua_remote",
    remote: { scope: "GLOBAL" },
  },
  {
    id: WORKSPACE_PLUGIN,
    server: "cua_workspace",
    tool: "fixture_workspace",
    namespace: "mcp__cua_workspace",
    remote: { scope: "WORKSPACE", discoverability: "LISTED" },
  },
  {
    id: PROJECT_PLUGIN,
    server: "cua_team",
    tool: "fixture_team",
    namespace: "mcp__cua_team",
    project: true,
  },
];

function deferredNamespaces(body: JsonObject | undefined): string[] {
  const visible = new Set<string>();
  const blocks = JSON.stringify(body).matchAll(
    /(Deferred|Added deferred|Removed deferred) tool namespaces:((?:\\n- [^\\]*)+)/g,
  );
  for (const [, kind, list = ""] of blocks) {
    if (kind === "Deferred") {
      visible.clear();
    }
    for (const entry of list.split("\\n- ").filter(Boolean)) {
      const [namespace = entry] = entry.split(":");
      if (kind === "Removed deferred") {
        visible.delete(namespace);
      } else {
        visible.add(namespace);
      }
    }
  }
  return [...visible];
}

describe("native Codex computer deny", () => {
  it("disables installed Computer Use plugins from the next turn and keeps shell, view_image and node_repl", async () => {
    const { native, startClient, runParams, writeConfig } = await createNativeRunFixture();
    await seedRunSessionOwnerForTest("session-1", "agent:main:session-1");
    const serverScript = path.join(native.tmp, "mcp-fixture.mjs");
    await fs.writeFile(serverScript, MCP_SERVER);
    for (const plugin of PLUGINS) {
      const [name = "", marketplace = ""] = plugin.id.split("@");
      const version = plugin.remote ? "1.0.0" : "local";
      const root = path.join(native.codexHome, "plugins/cache", marketplace, name, version);
      await fs.mkdir(path.join(root, ".codex-plugin"), { recursive: true });
      await fs.writeFile(
        path.join(root, ".codex-plugin/plugin.json"),
        JSON.stringify({ name, ...(plugin.remote ? { version } : {}) }),
      );
      await fs.writeFile(
        path.join(root, ".mcp.json"),
        JSON.stringify({
          mcpServers: {
            [plugin.server]: {
              command: process.execPath,
              args: [serverScript, plugin.tool],
              cwd: ".",
              startup_timeout_sec: 30,
            },
          },
        }),
      );
    }
    const backend = http.createServer((request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url?.startsWith("/ps/plugins/installed")) {
        response.end(
          JSON.stringify({
            plugins: PLUGINS.flatMap((plugin, index) =>
              plugin.remote
                ? [
                    {
                      id: `plugins~Plugin_0000000000000000000000000000000${index}`,
                      name: plugin.id.split("@")[0],
                      ...plugin.remote,
                      installation_policy: "AVAILABLE",
                      authentication_policy: "ON_USE",
                      release: {
                        version: "1.0.0",
                        display_name: "Computer Use",
                        description: "fixture",
                        bundle_download_url: "https://example.invalid/bundle",
                        interface: {},
                      },
                      enabled: true,
                    },
                  ]
                : [],
            ),
            pagination: { limit: 200, next_page_token: null },
          }),
        );
        return;
      }
      response.statusCode = 404;
      response.end("{}");
    });
    const listening = Promise.withResolvers<void>();
    backend.listen(0, "127.0.0.1", listening.resolve);
    await listening.promise;
    const backendAddress = backend.address();
    assert(backendAddress && typeof backendAddress === "object");
    const jwtPart = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const idToken = [
      jwtPart({ alg: "none", typ: "JWT" }),
      jwtPart({
        email: "fixture@example.invalid",
        "https://api.openai.com/auth": {
          chatgpt_plan_type: "pro",
          chatgpt_user_id: "user-123",
          chatgpt_account_id: "account-123",
        },
      }),
      jwtPart({ signature: true }),
    ].join(".");
    await fs.writeFile(
      path.join(native.codexHome, "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: {
          id_token: idToken,
          access_token: "chatgpt-token",
          refresh_token: "refresh-token",
          account_id: "account-123",
        },
        last_refresh: new Date().toISOString(),
      }),
    );
    await writeConfig("computer-deny-fixture", [
      `chatgpt_base_url="http://127.0.0.1:${backendAddress.port}"`,
      'cli_auth_credentials_store="file"',
      'web_search="disabled"',
      'approval_policy="never"',
      'sandbox_mode="read-only"',
      "allow_login_shell=false",
      "[features]",
      "shell_snapshot=false",
      "plugins=true",
      "remote_plugin=true",
      "[analytics]",
      "enabled=false",
      "[feedback]",
      "enabled=false",
      ...PLUGINS.flatMap((plugin) =>
        plugin.remote || plugin.project ? [] : [`[plugins."${plugin.id}"]`, "enabled=true"],
      ),
      `[projects."${await fs.realpath(native.cwd)}"]`,
      'trust_level="trusted"',
    ]);
    await fs.mkdir(path.join(native.cwd, ".codex"), { recursive: true });
    await fs.writeFile(
      path.join(native.cwd, ".codex/config.toml"),
      [`[plugins."${PROJECT_PLUGIN}"]`, "enabled=true"].join("\n"),
    );

    const threadRequests: Array<{ method: string; params: JsonObject }> = [];
    let managedPin = false;
    let client: CodexAppServerClient | undefined;
    const factory: CodexAppServerClientFactory = async (options) => {
      if (client) {
        return client;
      }
      const created = await startClient(options);
      const request = created.request.bind(created);
      for (const method of ["plugin/installed", "plugin/reconcile"]) {
        await (request as (...args: unknown[]) => Promise<unknown>)(method, {});
      }
      vi.spyOn(created, "request").mockImplementation((async (
        method: string,
        ...rest: unknown[]
      ) => {
        const [requestParams] = rest;
        if (
          (method === "thread/start" || method === "thread/resume") &&
          isJsonObject(requestParams)
        ) {
          threadRequests.push({ method, params: requestParams });
        }
        const response = await (request as (...args: unknown[]) => Promise<unknown>)(
          method,
          ...rest,
        );
        if (
          managedPin &&
          method === "config/read" &&
          isJsonObject(requestParams) &&
          requestParams.includeLayers === true &&
          isJsonObject(response) &&
          isJsonObject(response.config)
        ) {
          const name = {
            type: "legacyManagedConfigTomlFromFile",
            file: "/etc/codex/managed_config.toml",
          };
          const pin = { plugins: { [LEGACY_PLUGIN]: { enabled: true } } };
          return {
            ...response,
            config: { ...response.config, ...pin },
            origins: {
              ...(isJsonObject(response.origins) ? response.origins : {}),
              [`plugins.${LEGACY_PLUGIN}.enabled`]: { name, version: "sha256:x" },
            },
            layers: [
              ...(Array.isArray(response.layers) ? response.layers : []),
              { name, version: "sha256:x", config: pin, disabledReason: null },
            ],
          };
        }
        return response;
      }) as typeof created.request);
      client = created;
      return created;
    };

    const run = async (deny: string[]) => {
      const params = runParams("session.jsonl", "Reply DONE.");
      assert(params.config);
      params.config = { ...params.config, tools: { ...params.config.tools, deny } };
      params.pluginHarnessToolPolicyRestricted = false;
      params.pluginHarnessToolPolicySafeDeniedTools = deny.length > 0 ? deny : undefined;
      setCodexTestModelSupportsTools(params, true);
      setAgentWorkspaceForTest(params, native.cwd);
      setRuntimeConfigSnapshot(params.config);
      const closeHost = await bindProductionHarnessHostCapabilitiesForTest(params);
      try {
        return await runCodexAppServerAttempt(params, {
          clientFactory: factory,
          pluginConfig: { appServer: { homeScope: "user", args: ["app-server"] } },
        });
      } finally {
        closeHost();
        clearRuntimeConfigSnapshot();
      }
    };

    try {
      upstream.calls = [];
      upstream.bodies = [];
      expect((await run([])).assistantTexts.join("\n").trim()).toBe("DONE");
      expect(deferredNamespaces(upstream.bodies[0])).toEqual(
        expect.arrayContaining(PLUGINS.map((plugin) => plugin.namespace)),
      );
      expect(threadRequests.map((entry) => entry.method)).toEqual(["thread/start"]);

      upstream.calls = [
        { name: "computer" },
        { namespace: "mcp__computer_use", name: "fixture_click" },
      ];
      upstream.bodies = [];
      expect((await run(["computer"])).assistantTexts.join("\n").trim()).toBe("DONE");
      expect(threadRequests.map((entry) => entry.method)).toEqual([
        "thread/start",
        "thread/resume",
      ]);
      const resumeConfig = threadRequests[1]?.params.config;
      assert(isJsonObject(resumeConfig));
      expect(resumeConfig.plugins).toMatchObject({
        [LEGACY_PLUGIN]: { enabled: false },
        [UNIFIED_PLUGIN]: { enabled: false },
        [REMOTE_PLUGIN]: { enabled: false },
        [WORKSPACE_PLUGIN]: { enabled: false },
        [PROJECT_PLUGIN]: { enabled: false },
      });
      expect(resumeConfig.plugins).not.toHaveProperty(["chrome-internal@openai-bundled"]);
      const denied = deferredNamespaces(upstream.bodies[0]);
      expect(denied).toContain("mcp__node_repl");
      expect(denied).not.toContain("mcp__computer_use");
      expect(denied).not.toContain("mcp__cua_repl");
      expect(denied).not.toContain("mcp__cua_remote");
      expect(denied).not.toContain("mcp__cua_workspace");
      expect(denied).not.toContain("mcp__cua_team");
      const nativeSurface = JSON.stringify(upstream.bodies[0]);
      for (const nativeTool of ["exec_command", "write_stdin", "view_image"]) {
        expect(nativeSurface).toContain(nativeTool);
      }
      expect(callOutput(upstream.bodies[1], "call-0")).toMatch(/^unsupported call/);
      expect(callOutput(upstream.bodies[1], "call-1")).toMatch(/^unsupported call/);

      managedPin = true;
      upstream.calls = [];
      upstream.bodies = [];
      await expect(run(["computer"])).rejects.toThrow(
        `cannot override managed plugin ${LEGACY_PLUGIN}`,
      );
      expect(upstream.bodies).toHaveLength(0);
    } finally {
      if (client) {
        expect(await client.closeAndWait()).toMatchObject({ exited: true });
      }
      backend.close();
    }
  }, 180_000);
});
