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
import {
  attachSqliteSessionTarget,
  readTranscriptMessagesByIdentity,
} from "./sqlite-session.test-helpers.js";

const CELL = "cell-1";
const upstream = vi.hoisted(() => ({
  requests: 0,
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
  })),
};

/** The tool's Code Mode name, read from the real first request. */
function echo(body: string): string {
  const headings = [...body.matchAll(/### `([\w$]+)`/gu)].map((match) => match[1] ?? "");
  const name = headings.find((heading) => heading.endsWith("fixture_echo"));
  assert(name, `fixture_echo is not exposed inside Code Mode: ${headings.join(", ")}`);
  return `tools.${name}`;
}

const patch = (body: string) =>
  JSON.stringify(`*** Begin Patch\n*** Add File: added.txt\n${body}\n*** End Patch\n`);

const scenarios: Array<{
  name: string;
  script: (body: string) => string;
  calls: Array<[name: string, nested?: "nested"]>;
  dynamicCalls?: number;
  sideEffects?: boolean;
}> = [
  {
    name: "an OpenClaw tool pass-through",
    calls: [["exec"], ["fixture_echo", "nested"]],
    dynamicCalls: 1,
    script: (body) => `text(await ${echo(body)}({text: "hello"}));`,
  },
  {
    name: "an OpenClaw tool behind a helper",
    calls: [["exec"], ["fixture_echo", "nested"]],
    dynamicCalls: 1,
    script: (body) =>
      `const run = async (text) => ${echo(body)}({text});\ntext(await run("hello"));`,
  },
  {
    name: "two OpenClaw tool calls with computed output",
    calls: [["exec"], ["fixture_echo", "nested"], ["fixture_echo", "nested"]],
    dynamicCalls: 2,
    script: (body) =>
      `const a = await ${echo(body)}({text: "a"});\nconst b = await ${echo(body)}({text: "b"});\ntext(JSON.stringify({a, b}));`,
  },
  { name: "a script without tool calls", calls: [["exec"]], script: () => "text(String(6 * 7));" },
  {
    name: "a native command",
    calls: [["exec"], ["bash", "nested"]],
    sideEffects: true,
    script: () => 'text(await tools.exec_command({cmd: "printf native"}));',
  },
  {
    name: "a native command that exits nonzero",
    calls: [["exec"], ["bash", "nested"]],
    sideEffects: true,
    script: () => 'text(await tools.exec_command({cmd: "printf partial > partial.txt; exit 3"}));',
  },
  {
    name: "a native patch",
    calls: [["exec"], ["apply_patch", "nested"]],
    sideEffects: true,
    script: () => `text(await tools.apply_patch(${patch("+patched")}));`,
  },
  {
    name: "a malformed native patch",
    calls: [["apply_patch"]],
    script: () => `text(await tools.apply_patch(${patch("not a hunk")}));`,
  },
];

describe("Codex Code Mode transcript ownership on the real app-server", () => {
  it.each(scenarios)(
    "saves $name once, with nested calls linked to the script",
    async ({ script, calls: expectedCalls, dynamicCalls = 0, sideEffects = false }) => {
      const { native, startClient, runParams, writeConfig } = await createNativeRunFixture();
      await seedRunSessionOwnerForTest("session-1", "agent:main:session-1");
      upstream.requests = 0;
      upstream.script = script;
      echoTool.execute.mockClear();
      let client: Awaited<ReturnType<typeof startClient>> | undefined;
      let closeHost: (() => void) | undefined;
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
        const params = runParams("session.jsonl", "Run the script, then reply DONE.");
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
        closeHost = await bindProductionHarnessHostCapabilitiesForTest(params);
        const result = await runCodexAppServerAttempt(params, {
          clientFactory: async (options) => (client ??= await startClient(options)),
          pluginConfig: {
            appServer: { homeScope: "user", args: ["app-server"] },
            codexDynamicToolsLoading: "direct",
          },
        });

        expect(result.assistantTexts.join("\n").trim()).toBe("DONE");
        expect(echoTool.execute).toHaveBeenCalledTimes(dynamicCalls);
        expect(result.replayMetadata.hadPotentialSideEffects).toBe(sideEffects);
        const persisted = await readTranscriptMessagesByIdentity(params);
        const calls = persisted.flatMap((message) =>
          Array.isArray(message.content)
            ? message.content.filter((block) => isJsonObject(block) && block.type === "toolCall")
            : [],
        );
        const results = persisted.filter((message) => message.role === "toolResult");
        expect(
          calls.map((call) =>
            isJsonObject(call) &&
            call.parentToolCallId === CELL &&
            typeof call.id === "string" &&
            call.id.startsWith("exec-")
              ? [call.name, "nested"]
              : [isJsonObject(call) && !call.parentToolCallId && call.name],
          ),
        ).toEqual(expectedCalls);
        expect(calls.find((call) => isJsonObject(call) && call.id === CELL)).toBeDefined();
        const resultNames = results.map((message) => message.toolName);
        expect(resultNames).toHaveLength(expectedCalls.length);
        expect(resultNames).toEqual(expect.arrayContaining(expectedCalls.map(([name]) => name)));
        expect(results.at(-1)).toMatchObject({ toolCallId: CELL });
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
});
