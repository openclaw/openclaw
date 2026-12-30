import assert from "node:assert/strict";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { describe, expect, it, vi } from "vitest";
import { CODEX_TOOL_POLICY_SAFE_DENY_NAMES } from "../../native-tool-policy.js";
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

type ToolCall = { name: string; namespace?: string };
const upstream = vi.hoisted(() => ({
  bodies: [] as JsonObject[],
  calls: [] as Array<{ name: string; namespace?: string }>,
}));

vi.unmock("node:child_process");
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>();
  return {
    ...actual,
    async fetchWithSsrFGuard(args: Parameters<typeof actual.fetchWithSsrFGuard>[0]) {
      if (args.url !== "https://api.openai.com/v1/responses") {
        return actual.fetchWithSsrFGuard(args);
      }
      const body = await readNativeRequest(args.init?.body, "json");
      upstream.bodies.push(body);
      args.beforeRequest?.();
      const id = `safe-deny-${upstream.bodies.length}`;
      const items =
        upstream.bodies.length === 1
          ? nativeToolCalls(upstream.calls)
          : [nativeAnswer("safe-deny-answer")];
      return nativeResponse(id, items);
    },
  };
});

setupRunAttemptTestHooks();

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

function recordThreadStarts(startClient: CodexAppServerClientFactory) {
  const threadStarts: JsonObject[] = [];
  let client: CodexAppServerClient | undefined;
  const factory: CodexAppServerClientFactory = async (options) => {
    assert(options?.startOptions);
    client ??= await startClient(options);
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
  async function closeClient() {
    if (client) {
      expect(await client.closeAndWait()).toMatchObject({ exited: true });
    }
  }
  return { factory, threadStarts, closeClient };
}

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
      const { native, startClient, runParams, writeConfig } = await createNativeRunFixture();
      await seedRunSessionOwnerForTest("session-1", "agent:main:session-1");
      upstream.bodies = [];
      upstream.calls = [deniedCall, control];
      const { factory, threadStarts, closeClient } = recordThreadStarts(startClient);
      let closeHost: (() => void) | undefined;
      try {
        await writeConfig("safe-deny-fixture", [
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
        ]);

        const params = runParams("session.jsonl", `Call ${denied}, then reply DONE.`);
        assert(params.config);
        params.config = { ...params.config, tools: { ...params.config.tools, deny: [denied] } };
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
        const qualified = (call: ToolCall) =>
          call.namespace ? `${call.namespace}.${call.name}` : call.name;
        expect(threadStarts).toHaveLength(1);
        const dynamicTools = toolNames(threadStarts[0]?.dynamicTools);
        expect(dynamicTools).toContain(qualified(control));
        expect(dynamicTools).not.toContain(qualified(deniedCall));
        expect(declared).not.toContain(qualified(deniedCall));
        expect(nativeExec).not.toContain(`### \`${denied}\``);
        expect(callOutput(upstream.bodies[1], "call-0")).toMatch(/^unsupported call/);
        expect(callOutput(upstream.bodies[1], "call-1")).not.toMatch(/^unsupported call/);
      } finally {
        try {
          await closeClient();
        } finally {
          closeHost?.();
          clearRuntimeConfigSnapshot();
        }
      }
    },
    120_000,
  );

  it("disables native web search and user questions without restricting the turn", async () => {
    const { native, startClient, runParams, writeConfig } = await createNativeRunFixture();
    await seedRunSessionOwnerForTest("session-1", "agent:main:session-1");
    upstream.bodies = [];
    upstream.calls = [];
    const { factory, threadStarts, closeClient } = recordThreadStarts(startClient);
    let closeHost: (() => void) | undefined;
    try {
      await writeConfig("safe-deny-fixture", [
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
      ]);

      const deny = ["web_search", "ask_user"];
      const params = runParams("session.jsonl", "Reply DONE.");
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
        await closeClient();
      } finally {
        closeHost?.();
        clearRuntimeConfigSnapshot();
      }
    }
  }, 120_000);
});
