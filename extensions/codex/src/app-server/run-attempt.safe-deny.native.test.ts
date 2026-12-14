import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { describe, expect, it, vi } from "vitest";
import { CODEX_TOOL_POLICY_SAFE_DENY_NAMES } from "../../native-tool-policy.js";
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

type ToolCall = { name: string; namespace?: string };
const upstream = vi.hoisted(() => ({
  bodies: [] as JsonObject[],
  calls: [] as Array<{ name: string; namespace?: string }>,
}));

vi.unmock("node:child_process");
// The Responses endpoint is the only synthetic hop: the first reply calls the
// denied tool and an allowed control tool in one batch.
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>();
  return {
    ...actual,
    async fetchWithSsrFGuard(args: Parameters<typeof actual.fetchWithSsrFGuard>[0]) {
      if (args.url !== "https://api.openai.com/v1/responses") {
        return actual.fetchWithSsrFGuard(args);
      }
      const body: unknown = await new Response(args.init?.body).json();
      assert(isJsonObject(body));
      upstream.bodies.push(body);
      args.beforeRequest?.();
      const id = `safe-deny-${upstream.bodies.length}`;
      const items =
        upstream.bodies.length === 1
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
                id: "safe-deny-answer",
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

function toolNames(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((tool) => {
    if (!isJsonObject(tool) || typeof tool.name !== "string") {
      return [];
    }
    const name = tool.name;
    return Array.isArray(tool.tools)
      ? toolNames(tool.tools).map((child) => `${name}.${child}`)
      : [name];
  });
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

// Real OpenClaw tool construction, real Codex app-server binary. Core policy
// preparation is covered by src/agents/harness/codex-subagent-tool-policy.test.ts;
// this proves what an exact safe deny leaves on the native Codex surface.
describe("native Codex exact tool denies", () => {
  it.each<{ denied: ToolCall; control: ToolCall }>([
    {
      denied: { namespace: "openclaw", name: "nodes" },
      control: { namespace: "openclaw", name: "presence" },
    },
    {
      denied: { namespace: "openclaw", name: "mobile_ui" },
      control: { namespace: "openclaw", name: "nodes" },
    },
    {
      denied: { namespace: "openclaw", name: "presence" },
      control: { namespace: "openclaw", name: "nodes" },
    },
    {
      denied: { namespace: "openclaw", name: "secrets" },
      control: { namespace: "openclaw", name: "nodes" },
    },
    { denied: { name: "get_goal" }, control: { name: "create_goal" } },
  ])(
    "keeps native shell and code tools when tools.deny names $denied.name",
    async ({ denied: deniedCall, control }) => {
      const denied = deniedCall.name;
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
      upstream.bodies = [];
      upstream.calls = [deniedCall, control];
      const threadStarts: JsonObject[] = [];
      let client: CodexAppServerClient | undefined;
      let closeHost: (() => void) | undefined;
      try {
        await fs.writeFile(
          path.join(native.codexHome, "config.toml"),
          [
            `model="${MODEL}"`,
            'model_provider="safe-deny-fixture"',
            'cli_auth_credentials_store="ephemeral"',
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
            "[model_providers.safe-deny-fixture]",
            'name="OpenAI"',
            'base_url="https://api.openai.com/v1"',
            'wire_api="responses"',
            "requires_openai_auth=false",
            "supports_websockets=false",
            "request_max_retries=0",
            "stream_max_retries=0",
          ].join("\n"),
        );
        const factory: CodexAppServerClientFactory = async (options) => {
          const startOptions = options?.startOptions;
          assert(startOptions);
          client ??= await createIsolatedCodexAppServerClient({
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
          const request = client.request.bind(client);
          vi.spyOn(client, "request").mockImplementation(((method: string, ...rest: unknown[]) => {
            const [requestParams] = rest;
            if (method === "thread/start" && isJsonObject(requestParams)) {
              threadStarts.push(requestParams);
            }
            return (request as (...args: unknown[]) => unknown)(method, ...rest);
          }) as typeof client.request);
          return client;
        };
        const params = createParams(path.join(tempDir, "session.jsonl"), native.cwd, {
          prompt: `Call ${denied}, then reply DONE.`,
        });
        params.modelId = MODEL;
        params.model = { ...params.model, id: MODEL, name: MODEL };
        params.timeoutMs = 60_000;
        params.permissionMode = "full";
        assert(params.config);
        params.config = { ...params.config, tools: { ...params.config.tools, deny: [denied] } };
        // Core admits an exact deny on the native surface only when the harness audits it.
        const restricted = !(CODEX_TOOL_POLICY_SAFE_DENY_NAMES as readonly string[]).includes(
          denied,
        );
        params.pluginHarnessToolPolicyRestricted = restricted;
        params.pluginHarnessToolPolicySafeDeniedTools = restricted ? undefined : [denied];
        setCodexTestModelSupportsTools(params, true);
        setAgentWorkspaceForTest(params, native.cwd);
        setRuntimeConfigSnapshot(params.config);
        closeHost = await bindProductionHarnessHostCapabilitiesForTest(params);
        const result = await runCodexAppServerAttempt(params, {
          clientFactory: factory,
          pluginConfig: { appServer: { homeScope: "user", args: ["app-server"] } },
        });
        expect(result.assistantTexts.join("\n").trim()).toBe("DONE");

        // Native code mode stays declared with shell, exec and image viewing nested in it.
        const additionalTools = (
          Array.isArray(upstream.bodies[0]?.input) ? upstream.bodies[0].input : []
        ).filter((entry) => isJsonObject(entry) && entry.type === "additional_tools");
        const nativeExec = JSON.stringify(additionalTools);
        for (const nested of ["exec_command", "write_stdin", "view_image"]) {
          expect(nativeExec).toContain(`### \`${nested}\``);
        }
        const declared = additionalTools.flatMap((entry) =>
          isJsonObject(entry) ? toolNames(entry.tools) : [],
        );
        expect(declared).toContain("functions.exec");
        // The denied tool is neither declared nor handed to Codex for discovery;
        // the allowed control tool is.
        const qualified = (call: ToolCall) =>
          call.namespace ? `${call.namespace}.${call.name}` : call.name;
        expect(threadStarts).toHaveLength(1);
        const dynamicTools = toolNames(threadStarts[0]?.dynamicTools);
        expect(dynamicTools).toContain(qualified(control));
        expect(dynamicTools).not.toContain(qualified(deniedCall));
        expect(declared).not.toContain(qualified(deniedCall));
        expect(nativeExec).not.toContain(`### \`${denied}\``);
        // A model call to the denied tool is rejected; the control call is dispatched.
        expect(callOutput(upstream.bodies[1], "call-0")).toMatch(/^unsupported call/);
        expect(callOutput(upstream.bodies[1], "call-1")).not.toMatch(/^unsupported call/);
      } finally {
        try {
          if (client) {
            expect(await client.closeAndWait()).toMatchObject({ exited: true });
          }
        } finally {
          closeHost?.();
          clearRuntimeConfigSnapshot();
        }
      }
    },
    120_000,
  );

  // Search and questions have native Codex counterparts; their denies turn those off
  // in the thread config the real app-server accepts, while the coding surface stays.
  it("disables native web search and user questions without restricting the turn", async () => {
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
    upstream.bodies = [];
    upstream.calls = [];
    const threadStarts: JsonObject[] = [];
    let client: CodexAppServerClient | undefined;
    let closeHost: (() => void) | undefined;
    try {
      await fs.writeFile(
        path.join(native.codexHome, "config.toml"),
        [
          `model="${MODEL}"`,
          'model_provider="safe-deny-fixture"',
          'cli_auth_credentials_store="ephemeral"',
          'web_search="live"',
          'approval_policy="never"',
          'sandbox_mode="read-only"',
          "allow_login_shell=false",
          "[features]",
          "shell_snapshot=false",
          "default_mode_request_user_input=true",
          "[tools.experimental_request_user_input]",
          "enabled=true",
          "[analytics]",
          "enabled=false",
          "[feedback]",
          "enabled=false",
          "[model_providers.safe-deny-fixture]",
          'name="OpenAI"',
          'base_url="https://api.openai.com/v1"',
          'wire_api="responses"',
          "requires_openai_auth=false",
          "supports_websockets=false",
          "request_max_retries=0",
          "stream_max_retries=0",
        ].join("\n"),
      );
      const factory: CodexAppServerClientFactory = async (options) => {
        const startOptions = options?.startOptions;
        assert(startOptions);
        client ??= await createIsolatedCodexAppServerClient({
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
        const request = client.request.bind(client);
        vi.spyOn(client, "request").mockImplementation(((method: string, ...rest: unknown[]) => {
          const [requestParams] = rest;
          if (method === "thread/start" && isJsonObject(requestParams)) {
            threadStarts.push(requestParams);
          }
          return (request as (...args: unknown[]) => unknown)(method, ...rest);
        }) as typeof client.request);
        return client;
      };
      const deny = ["web_search", "ask_user"];
      const params = createParams(path.join(tempDir, "session.jsonl"), native.cwd, {
        prompt: "Reply DONE.",
      });
      params.modelId = MODEL;
      params.model = { ...params.model, id: MODEL, name: MODEL };
      params.timeoutMs = 60_000;
      params.permissionMode = "full";
      assert(params.config);
      params.config = { ...params.config, tools: { ...params.config.tools, deny } };
      expect(CODEX_TOOL_POLICY_SAFE_DENY_NAMES).toEqual(expect.arrayContaining(deny));
      params.pluginHarnessToolPolicyRestricted = false;
      params.pluginHarnessToolPolicySafeDeniedTools = deny;
      setCodexTestModelSupportsTools(params, true);
      setAgentWorkspaceForTest(params, native.cwd);
      setRuntimeConfigSnapshot(params.config);
      closeHost = await bindProductionHarnessHostCapabilitiesForTest(params);
      const result = await runCodexAppServerAttempt(params, {
        clientFactory: factory,
        pluginConfig: { appServer: { homeScope: "user", args: ["app-server"] } },
      });
      expect(result.promptError).toBeFalsy();
      expect(threadStarts).toHaveLength(1);
      expect(threadStarts[0]?.config).toMatchObject({
        web_search: "disabled",
        "features.standalone_web_search": false,
        "features.web_search_cached": false,
        "features.web_search_request": false,
        "features.default_mode_request_user_input": false,
        "tools.experimental_request_user_input.enabled": false,
      });
      const body = JSON.stringify(upstream.bodies[0]);
      for (const nested of ["exec_command", "write_stdin", "view_image"]) {
        expect(body).toContain(`### \`${nested}\``);
      }
      expect(body).not.toContain('"type":"web_search"');
    } finally {
      try {
        if (client) {
          expect(await client.closeAndWait()).toMatchObject({ exited: true });
        }
      } finally {
        closeHost?.();
        clearRuntimeConfigSnapshot();
      }
    }
  }, 120_000);
});
