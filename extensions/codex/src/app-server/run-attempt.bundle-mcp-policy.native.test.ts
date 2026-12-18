import assert from "node:assert/strict";
import fs from "node:fs/promises";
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
      const id = `bundle-mcp-${upstream.bodies.length}`;
      const answered = /"type":"\w*call_output"/.test(JSON.stringify(body.input));
      const items =
        !answered && upstream.calls.length > 0
          ? nativeToolCalls(upstream.calls)
          : [nativeAnswer(`${id}-answer`)];
      return nativeResponse(id, items);
    },
  };
});

setupRunAttemptTestHooks();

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

describe("native Codex plugin bundle MCP policy", () => {
  it("offers a bundle MCP server only to profiles that allow bundle MCP tools", async () => {
    const { native, startClient, runParams, writeConfig } = await createNativeRunFixture();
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
    await writeConfig("bundle-mcp-fixture", [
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
    ]);

    const threadStarts: JsonObject[] = [];
    let client: CodexAppServerClient | undefined;
    const factory: CodexAppServerClientFactory = async (options) => {
      if (client) {
        return client;
      }
      const created = await startClient(options);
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
      const params = runParams(`${sessionId}.jsonl`, "List the issues.");
      params.sessionId = sessionId;
      params.sessionKey = `agent:main:${sessionId}`;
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
