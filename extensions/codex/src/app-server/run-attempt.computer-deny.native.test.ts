import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import type * as SsrfRuntime from "openclaw/plugin-sdk/ssrf-runtime";
import { describe, expect, it, vi } from "vitest";
import type { CodexAppServerClient } from "./client.js";
import { createCodexNativeTestState } from "./native-app-server.test-support.js";
import { isJsonObject, type JsonObject } from "./protocol.js";
import { seedRunSessionOwnerForTest } from "./run-attempt-session-owners.test-support.js";
import {
  bindProductionHarnessHostCapabilitiesForTest,
  createParams,
  runCodexAppServerAttempt,
  setCodexTestModelSupportsTools,
  setupRunAttemptTestHooks,
  tempDir,
} from "./run-attempt-test-harness.js";
import { setAgentWorkspaceForTest } from "./run-attempt-workspace.test-support.js";
import {
  createIsolatedCodexAppServerClient,
  type CodexAppServerClientFactory,
} from "./shared-client.js";

const upstream = vi.hoisted(() => ({
  bodies: [] as JsonObject[],
  calls: [] as Array<{ name: string; namespace?: string }>,
}));

vi.unmock("node:child_process");
// The Responses endpoint is the only synthetic hop. A turn's first request
// answers with `upstream.calls`; a request that carries their outputs ends the turn.
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof SsrfRuntime>();
  return {
    ...actual,
    async fetchWithSsrFGuard(args: Parameters<typeof actual.fetchWithSsrFGuard>[0]) {
      if (args.url !== "https://api.openai.com/v1/responses") {
        return actual.fetchWithSsrFGuard(args);
      }
      // Codex compresses request bodies with zstd under ChatGPT auth.
      const bytes = Buffer.from(await new Response(args.init?.body).arrayBuffer());
      const zstd = bytes.readUInt32LE(0) === 0xfd2fb528;
      const body: unknown = JSON.parse((zstd ? zlib.zstdDecompressSync(bytes) : bytes).toString());
      assert(isJsonObject(body));
      upstream.bodies.push(body);
      args.beforeRequest?.();
      const id = `computer-deny-${upstream.bodies.length}`;
      const answered = JSON.stringify(body.input).includes('"function_call_output"');
      const items =
        !answered && upstream.calls.length > 0
          ? upstream.calls.map((call, index) => ({
              type: "function_call",
              id: `fc-${index}`,
              call_id: `call-${index}`,
              ...call,
              arguments: "{}",
            }))
          : [
              {
                type: "message",
                role: "assistant",
                id: `${id}-answer`,
                content: [{ type: "output_text", text: "DONE" }],
              },
            ];
      const events = [
        { type: "response.created", response: { id } },
        ...items.map((item) => ({ type: "response.output_item.done", item })),
        {
          type: "response.completed",
          response: { id, usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } },
        },
      ];
      return {
        response: new Response(
          events
            .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
            .join(""),
          { headers: { "content-type": "text/event-stream" } },
        ),
        release: async () => {},
      };
    },
  };
});

setupRunAttemptTestHooks();

const MODEL = "gpt-5.6-luna";
const LEGACY_PLUGIN = "computer-use@openai-bundled";
const UNIFIED_PLUGIN = "unified-computer-use@openai-bundled";
const REMOTE_PLUGIN = "unified-computer-use@openai-curated-remote";
const WORKSPACE_PLUGIN = "computer-use@workspace-directory";
const PROJECT_PLUGIN = "computer-use@team-marketplace";

// Minimal MCP stdio server: one tool named by argv[2].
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

// Installed plugins as Codex lays them out: plugins/cache/<marketplace>/<name>/<version>.
// Codex defers plugin MCP tools and lists each server as an `mcp__<server>` namespace.
const PLUGINS = [
  {
    id: LEGACY_PLUGIN,
    server: "computer-use",
    tool: "fixture_click",
    namespace: "mcp__computer_use",
  },
  { id: UNIFIED_PLUGIN, server: "cua_repl", tool: "fixture_run", namespace: "mcp__cua_repl" },
  // Stands in for chrome-internal, whose node_repl server must stay.
  {
    id: "chrome-internal@openai-bundled",
    server: "node_repl",
    tool: "fixture_eval",
    namespace: "mcp__node_repl",
  },
  // Installed from the remote catalog: listed by the ChatGPT backend, not in config.toml.
  {
    id: REMOTE_PLUGIN,
    server: "cua_remote",
    tool: "fixture_remote",
    namespace: "mcp__cua_remote",
    remote: { scope: "GLOBAL" },
  },
  // A workspace directory install, also from the remote catalog.
  {
    id: WORKSPACE_PLUGIN,
    server: "cua_workspace",
    tool: "fixture_workspace",
    namespace: "mcp__cua_workspace",
    remote: { scope: "WORKSPACE", discoverability: "LISTED" },
  },
  // Enabled only by the trusted project's .codex/config.toml at the thread cwd.
  {
    id: PROJECT_PLUGIN,
    server: "cua_team",
    tool: "fixture_team",
    namespace: "mcp__cua_team",
    project: true,
  },
];

/**
 * Deferred namespaces visible in the request's latest step. Codex sends the full
 * list once, then added/removed diffs (codex-rs/core/src/context/world_state/tools.rs).
 */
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

function callOutput(body: JsonObject | undefined, callId: string): string {
  const input = Array.isArray(body?.input) ? body.input : [];
  const output = input.find(
    (entry) =>
      isJsonObject(entry) && entry.type === "function_call_output" && entry.call_id === callId,
  );
  return isJsonObject(output) && typeof output.output === "string"
    ? output.output
    : JSON.stringify(output);
}

// Real OpenClaw run, real Codex app-server binary, real plugin and MCP loading.
describe("native Codex computer deny", () => {
  it("disables installed Computer Use plugins from the next turn and keeps shell, view_image and node_repl", async () => {
    const native = await createCodexNativeTestState(path.join(tempDir, "native"));
    const childEnv = Object.fromEntries(
      Object.entries(native.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    );
    for (const [name, value] of Object.entries(native.env)) {
      if (name !== "PATH") {
        vi.stubEnv(name, value);
      }
    }
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(tempDir, "state"));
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
    // The ChatGPT backend's installed-plugins list. The bundle is already in the cache,
    // because release binaries only download bundles over https.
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
    // ChatGPT auth turns on Codex's remote plugin catalog; the tokens are unsigned fixtures.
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
    await fs.writeFile(
      path.join(native.codexHome, "config.toml"),
      [
        `model="${MODEL}"`,
        'model_provider="computer-deny-fixture"',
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
        "[model_providers.computer-deny-fixture]",
        'name="OpenAI"',
        'base_url="https://api.openai.com/v1"',
        'wire_api="responses"',
        "requires_openai_auth=false",
        "supports_websockets=false",
        "request_max_retries=0",
        "stream_max_retries=0",
      ].join("\n"),
    );
    await fs.mkdir(path.join(native.cwd, ".codex"), { recursive: true });
    await fs.writeFile(
      path.join(native.cwd, ".codex/config.toml"),
      [`[plugins."${PROJECT_PLUGIN}"]`, "enabled=true"].join("\n"),
    );

    const threadRequests: Array<{ method: string; params: JsonObject }> = [];
    let managedPin = false;
    // One app-server owns the thread across turns, as the shared client does in production.
    let client: CodexAppServerClient | undefined;
    const factory: CodexAppServerClientFactory = async (options) => {
      if (client) {
        return client;
      }
      const startOptions = options?.startOptions;
      assert(startOptions);
      const created = await createIsolatedCodexAppServerClient({
        ...options,
        startOptions: {
          ...startOptions,
          managedCommandOrder: "package-only",
          transport: "stdio",
          args: startOptions.args ?? ["app-server"],
          cwd: native.cwd,
          headers: {},
          env: childEnv,
          clearEnv: Object.keys(process.env).filter((name) => !(name in childEnv)),
        },
      });
      const request = created.request.bind(created);
      // A desktop client syncs remote installs before threads start; do the same here.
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
        // /etc/codex/managed_config.toml needs root, so the managed layer is added to
        // the real config/read reply in the shape Codex reports for that file.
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
      const params = createParams(path.join(tempDir, "session.jsonl"), native.cwd, {
        prompt: "Reply DONE.",
      });
      params.modelId = MODEL;
      params.model = { ...params.model, id: MODEL, name: MODEL };
      params.timeoutMs = 60_000;
      params.permissionMode = "full";
      assert(params.config);
      params.config = { ...params.config, tools: { ...params.config.tools, deny } };
      // `computer` is an audited safe deny: the turn stays unrestricted.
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
      // Turn 1, nothing denied: the fixture plugins are live on the native surface.
      upstream.calls = [];
      upstream.bodies = [];
      expect((await run([])).assistantTexts.join("\n").trim()).toBe("DONE");
      expect(deferredNamespaces(upstream.bodies[0])).toEqual(
        expect.arrayContaining(PLUGINS.map((plugin) => plugin.namespace)),
      );
      expect(threadRequests.map((entry) => entry.method)).toEqual(["thread/start"]);

      // Turn 2, same session, `computer` denied: the thread resumes with every
      // Computer Use plugin disabled, and only those tools leave.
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

      // A managed layer that pins Computer Use on fails closed before the turn.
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
