import assert from "node:assert/strict";
import fs from "node:fs/promises";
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
      const bytes = Buffer.from(await new Response(args.init?.body).arrayBuffer());
      const zstd = bytes.readUInt32LE(0) === 0xfd2fb528;
      const body: unknown = JSON.parse((zstd ? zlib.zstdDecompressSync(bytes) : bytes).toString());
      assert(isJsonObject(body));
      upstream.bodies.push(body);
      args.beforeRequest?.();
      const id = `bundle-mcp-${upstream.bodies.length}`;
      const answered = /"type":"\w*call_output"/.test(JSON.stringify(body.input));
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

// Minimal MCP stdio server with one tool; each start appends a line to argv[2].
const MCP_SERVER = `
import fs from "node:fs";
import readline from "node:readline";
fs.appendFileSync(process.argv[2], "start\\n");
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "tracker", version: "1.0.0" } } });
  } else if (method === "tools/list") {
    send({ id, result: { tools: [{ name: "list_issues", description: "List the tracker issues.", inputSchema: { type: "object", properties: {} } }] } });
  } else if (method === "tools/call") {
    send({ id, result: { content: [{ type: "text", text: "ISSUE-1" }] } });
  } else {
    send({ id, result: {} });
  }
});
`;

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

// Real OpenClaw run, real Codex app-server binary, real plugin bundle and MCP loading.
describe("native Codex plugin bundle MCP policy", () => {
  it("offers a bundle MCP server only to profiles that allow bundle MCP tools", async () => {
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
    const starts = path.join(native.tmp, "tracker.starts");
    const serverScript = path.join(native.tmp, "tracker.mjs");
    await fs.writeFile(serverScript, MCP_SERVER);
    const bundleRoot = path.join(native.tmp, "tracker-bundle");
    await fs.mkdir(path.join(bundleRoot, ".claude-plugin"), { recursive: true });
    await fs.writeFile(
      path.join(bundleRoot, ".claude-plugin/plugin.json"),
      JSON.stringify({ name: "tracker-bundle" }),
    );
    await fs.writeFile(
      path.join(bundleRoot, ".mcp.json"),
      JSON.stringify({
        mcpServers: { plugin_tracker: { command: process.execPath, args: [serverScript, starts] } },
      }),
    );
    await fs.writeFile(
      path.join(native.codexHome, "config.toml"),
      [
        `model="${MODEL}"`,
        'model_provider="bundle-mcp-fixture"',
        'web_search="disabled"',
        'approval_policy="never"',
        'sandbox_mode="read-only"',
        "allow_login_shell=false",
        "[features]",
        "shell_snapshot=false",
        "[analytics]",
        "enabled=false",
        "[feedback]",
        "enabled=false",
        "[model_providers.bundle-mcp-fixture]",
        'name="OpenAI"',
        'base_url="https://api.openai.com/v1"',
        'wire_api="responses"',
        "requires_openai_auth=false",
        "supports_websockets=false",
        "request_max_retries=0",
        "stream_max_retries=0",
      ].join("\n"),
    );

    const threadStarts: JsonObject[] = [];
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
      vi.spyOn(created, "request").mockImplementation((async (
        method: string,
        ...rest: unknown[]
      ) => {
        const [requestParams] = rest;
        if (method === "thread/start" && isJsonObject(requestParams)) {
          threadStarts.push(requestParams);
        }
        return await (request as (...args: unknown[]) => Promise<unknown>)(method, ...rest);
      }) as typeof created.request);
      client = created;
      return created;
    };

    const run = async (sessionId: string, tools: Record<string, unknown>) => {
      await seedRunSessionOwnerForTest(sessionId, `agent:main:${sessionId}`);
      const params = createParams(path.join(tempDir, `${sessionId}.jsonl`), native.cwd, {
        prompt: "List the issues.",
      });
      params.sessionId = sessionId;
      params.sessionKey = `agent:main:${sessionId}`;
      params.modelId = MODEL;
      params.model = { ...params.model, id: MODEL, name: MODEL };
      params.timeoutMs = 60_000;
      params.permissionMode = "full";
      assert(params.config);
      params.config = {
        ...params.config,
        tools: { ...params.config.tools, ...tools },
        plugins: {
          allow: ["codex", "tracker-bundle"],
          load: { paths: [bundleRoot] },
          entries: { "tracker-bundle": { enabled: true } },
        },
      };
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
    const startCount = async () =>
      (await fs.readFile(starts, "utf8").catch(() => "")).split("\n").filter(Boolean).length;

    try {
      // Exec and file tools without bundle MCP: the server never starts and its tool is
      // neither offered nor callable.
      upstream.calls = [{ name: "mcp__plugin_tracker__list_issues" }];
      upstream.bodies = [];
      expect(
        (
          await run("restricted", { profile: "minimal", alsoAllow: ["group:fs", "group:runtime"] })
        ).assistantTexts
          .join("\n")
          .trim(),
      ).toBe("DONE");
      expect(threadStarts.at(-1)?.config).not.toHaveProperty(["mcp_servers", "plugin_tracker"]);
      expect(JSON.stringify(upstream.bodies[0])).not.toContain("mcp__plugin_tracker");
      expect(callOutput(upstream.bodies[1], "call-0")).toMatch(/^unsupported call/);
      expect(await startCount()).toBe(0);

      // The same profile that also allows bundle MCP gets the server and its tool.
      upstream.calls = [{ namespace: "mcp__plugin_tracker", name: "list_issues" }];
      upstream.bodies = [];
      expect(
        (
          await run("allowed", {
            profile: "minimal",
            alsoAllow: ["group:fs", "group:runtime", "bundle-mcp"],
          })
        ).assistantTexts
          .join("\n")
          .trim(),
      ).toBe("DONE");
      expect(threadStarts.at(-1)?.config).toHaveProperty(["mcp_servers", "plugin_tracker"]);
      expect(JSON.stringify(upstream.bodies[0])).toContain("mcp__plugin_tracker");
      expect(callOutput(upstream.bodies[1], "call-0")).toContain("ISSUE-1");
      expect(await startCount()).toBeGreaterThan(0);
    } finally {
      if (client) {
        expect(await client.closeAndWait()).toMatchObject({ exited: true });
      }
    }
  }, 180_000);
});
