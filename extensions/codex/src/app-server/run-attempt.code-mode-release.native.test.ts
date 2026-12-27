import assert from "node:assert/strict";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { describe, expect, it, vi } from "vitest";
import { createRuntimeDynamicTool } from "./dynamic-tool-build.test-support.js";
import { setCodexTestToolFactory } from "./host-capability.test-support.js";
import { isJsonObject, type JsonObject } from "./protocol.js";
import {
  createNativeRunFixture,
  nativeAnswer,
  nativeResponse,
  readNativeRequest,
} from "./run-attempt-native-fixtures.test-support.js";
import { seedRunSessionOwnerForTest } from "./run-attempt-session-owners.test-support.js";
import {
  bindProductionHarnessHostCapabilitiesForTest,
  runCodexAppServerAttempt,
  setCodexTestModelSupportsTools,
  setupRunAttemptTestHooks,
} from "./run-attempt-test-harness.js";
import { setAgentWorkspaceForTest } from "./run-attempt-workspace.test-support.js";
import { attachSqliteSessionTarget } from "./sqlite-session.test-helpers.js";

const CELL = "cell-1";
const upstream = vi.hoisted(() => ({
  requests: 0,
  bodies: [] as unknown[],
  script: (_body: string): string => "",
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
      const body: JsonObject = await readNativeRequest(args.init?.body, "json");
      args.beforeRequest?.();
      upstream.requests += 1;
      upstream.bodies.push(body);
      return nativeResponse(
        `code-mode-${upstream.requests}`,
        upstream.requests === 1
          ? [
              {
                type: "custom_tool_call",
                id: "ctc-1",
                call_id: CELL,
                name: "exec",
                input: upstream.script(JSON.stringify(body)),
              },
            ]
          : [nativeAnswer("code-mode-answer")],
      );
    },
  };
});

setupRunAttemptTestHooks();

/** An OpenClaw dynamic tool; Code Mode dispatches each nested call under an `exec-<uuid>` ID. */
const echoTool = {
  ...createRuntimeDynamicTool("fixture_echo"),
  parameters: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
    additionalProperties: false,
  },
  execute: vi.fn(async (_id: string, args: { text?: string }) => ({
    content: [{ type: "text" as const, text: args.text ?? "" }],
    details: {},
    terminate: true,
  })),
};

/** The tool's Code Mode name, read from the real first request. */
function echo(body: string): string {
  const headings = [...body.matchAll(/### `([\w$]+)`/gu)].map((match) => match[1] ?? "");
  const name = headings.find((heading) => heading.endsWith("fixture_echo"));
  assert(name, `fixture_echo is not exposed inside Code Mode: ${headings.join(", ")}`);
  return `tools.${name}`;
}

const input = (body: unknown): JsonObject[] =>
  isJsonObject(body) && Array.isArray(body.input) ? body.input.filter(isJsonObject) : [];

describe("the next turn after a final send inside a Code Mode script", () => {
  it("is given the script's real result", async () => {
    const { native, startClient, runParams, writeConfig } = await createNativeRunFixture();
    await seedRunSessionOwnerForTest("session-1", "agent:main:session-1");
    upstream.requests = 0;
    upstream.bodies = [];
    upstream.script = (body) => `text(await ${echo(body)}({text: "message-id-42"}));`;
    echoTool.execute.mockClear();
    let client: Awaited<ReturnType<typeof startClient>> | undefined;
    const closeHosts: Array<() => void> = [];
    try {
      await writeConfig("code-mode-fixture", [
        'cli_auth_credentials_store="ephemeral"',
        'web_search="disabled"',
        'approval_policy="never"',
        "allow_login_shell=false",
        "[features]",
        "shell_snapshot=false",
        "[analytics]",
        "enabled=false",
        "[feedback]",
        "enabled=false",
      ]);
      for (const prompt of ["Send the reply.", "A new message arrived."]) {
        const params = runParams("session.jsonl", prompt);
        params.runId = `run-${closeHosts.length + 1}`;
        await attachSqliteSessionTarget(
          params,
          resolveStorePath(undefined, { agentId: "main" }),
          "session-1",
        );
        setCodexTestModelSupportsTools(params, true);
        setCodexTestToolFactory(params, () => [echoTool]);
        setAgentWorkspaceForTest(params, native.cwd);
        assert(params.config);
        setRuntimeConfigSnapshot(params.config);
        closeHosts.push(await bindProductionHarnessHostCapabilitiesForTest(params));
        await runCodexAppServerAttempt(params, {
          clientFactory: async (options) => (client ??= await startClient(options)),
          pluginConfig: {
            appServer: { homeScope: "user", args: ["app-server"] },
            codexDynamicToolsLoading: "direct",
          },
        });
      }
      const items = input(upstream.bodies.at(-1));
      const output = items.find(
        (item) => item.call_id === CELL && item.type === "custom_tool_call_output",
      );
      expect(echoTool.execute).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(output)).toContain("message-id-42");
    } finally {
      try {
        if (client) {
          expect(await client.closeAndWait()).toMatchObject({ exited: true });
        }
      } finally {
        for (const close of closeHosts) {
          close();
        }
        clearRuntimeConfigSnapshot();
      }
    }
  }, 120_000);
});
