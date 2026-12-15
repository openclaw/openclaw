/**
 * Real-Gateway proof for the CLI `agent_end` transcript boundary (#212292).
 *
 * A real Gateway, a real claude-cli backend entry (plugin `execute`, the same
 * path a bundled `claude-cli` run uses), and a real plugin that registers
 * `before_prompt_build`, `llm_input`, and `agent_end` hooks. The plugin injects
 * a runtime-context marker through `before_prompt_build` (which becomes the
 * runtime context the model/policy hooks see), then records what `llm_input`
 * and `agent_end` each receive.
 *
 * It proves the fix at the owning boundary:
 *   - `llm_input.prompt` still carries the injected runtime context (model and
 *     policy hooks keep the full logical prompt), while
 *   - the `agent_end` user message is the authored `hello`, not the enriched
 *     prompt with the runtime-context block.
 *
 * On base, the `agent_end` user message contains the runtime-context marker.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { afterEach, expect, it } from "vitest";
import { testing as cliBackends } from "../agents/cli-backends.test-support.js";
import type { CliBackendExecute } from "../plugins/cli-backend.types.js";
import { resetGatewayTestState } from "./gateway.test-support.js";
import { createStartupTestState } from "./server-startup.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";

afterEach(() => {
  cliBackends.resetDepsForTest();
  return resetGatewayTestState();
});

const pluginId = "agent-end-transcript-proof";
const RUNTIME_MARKER = "RUNTIME-CONTEXT-MARKER-9f3a";

function pluginSource(recordPath: string): string {
  return `const fs = require("node:fs");
const path = ${JSON.stringify(recordPath)};
function record(entry) {
  fs.appendFileSync(path, JSON.stringify(entry) + "\\n");
}
module.exports = {
  id: "${pluginId}",
  register(api) {
    api.on("before_prompt_build", (event, ctx) => {
      if (typeof ctx.sessionKey === "string" && ctx.sessionKey.startsWith("agent:main:proof")) {
        return { prependContext: "The runtime context label is ${RUNTIME_MARKER}." };
      }
    });
    api.on("llm_input", (event, ctx) => {
      record({
        hook: "llm_input",
        sessionKey: ctx && typeof ctx.sessionKey === "string" ? ctx.sessionKey : null,
        prompt: typeof event.prompt === "string" ? event.prompt : "",
      });
    });
    api.on("agent_end", (event, ctx) => {
      const userMessages = (event.messages || []).filter((m) => m && m.role === "user");
      const last = userMessages[userMessages.length - 1];
      record({
        hook: "agent_end",
        sessionKey: ctx && typeof ctx.sessionKey === "string" ? ctx.sessionKey : null,
        content: last ? last.content : null,
        provenance: last && last.provenance ? last.provenance : null,
      });
    });
  },
};
`;
}

type RecordedHook = {
  hook: string;
  sessionKey?: string | null;
  prompt?: string;
  content?: unknown;
  provenance?: { kind?: string; sourceTool?: string } | null;
};

function readRecords(recordPath: string): RecordedHook[] {
  if (!fs.existsSync(recordPath)) {
    return [];
  }
  return fs
    .readFileSync(recordPath, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as RecordedHook);
}

it(
  "records the authored user message for agent_end while model input keeps runtime context",
  { timeout: 120_000 },
  async () => {
    await using state = await createStartupTestState("agent-end-transcript-proof", {
      OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
    });
    const pluginDir = state.statePath("plugin");
    const recordPath = state.statePath("agent-end-records.jsonl");
    await state.writeJson("plugin/package.json", {
      name: pluginId,
      version: "1.0.0",
      openclaw: { extensions: ["./index.cjs"] },
    });
    await state.writeJson("plugin/openclaw.plugin.json", {
      id: pluginId,
      activation: { onStartup: true },
      configSchema: { type: "object" },
      contracts: { hooks: { allowConversationAccess: true } },
    });
    await state.writeText("plugin/index.cjs", pluginSource(recordPath));

    const key = "agent:main:proof";
    const model = "anthropic/claude-sonnet-4-6";
    const token = "agent-end-transcript-token";

    const execute: CliBackendExecute = async function* () {
      yield {
        type: "assistant",
        message: {
          id: "proof-message",
          role: "assistant",
          content: [{ type: "text", text: "ok" }],
        },
      };
      yield { type: "result", subtype: "success", result: "ok" };
    };
    cliBackends.setDepsForTest({
      resolvePluginSetupCliBackend: () => undefined,
      resolveRuntimeCliBackends: () => [
        {
          id: "claude-cli",
          modelProvider: "anthropic",
          pluginId: "anthropic",
          config: {
            command: process.execPath,
            output: "jsonl",
            jsonlDialect: "claude-stream-json",
          },
          prepareExecution: () => ({ execute, toolAvailabilityEnforced: true }),
          toolAvailabilityEnforcement: "prepare-execution",
        },
      ],
    });

    const gateway = await startGatewayWithClient({
      token,
      scopes: ["operator.admin"],
      configPath: state.configPath,
      cfg: {
        gateway: { mode: "local", auth: { mode: "token", token } },
        diagnostics: { enabled: false },
        agents: {
          entries: { main: {} },
          defaults: {
            workspace: state.workspaceDir,
            skipBootstrap: true,
            model,
            models: { [model]: { agentRuntime: { id: "claude-cli" } } },
          },
        },
        plugins: {
          allow: [pluginId],
          enabled: true,
          load: { paths: [pluginDir] },
          slots: { memory: "none" },
          entries: { [pluginId]: { enabled: true, hooks: { allowConversationAccess: true } } },
        },
        cron: { enabled: false },
        update: { checkOnStart: false },
      },
    });

    try {
      await gateway.server.startupSettled;
      const result = await gateway.client.request<{ status: string }>(
        "agent",
        {
          sessionKey: key,
          message: "hello",
          deliver: false,
          idempotencyKey: randomUUID(),
        },
        { expectFinal: true, timeoutMs: 60_000 },
      );
      expect(result.status).toBe("ok");

      const records = readRecords(recordPath);
      const llmInput = records.find(
        (entry) => entry.hook === "llm_input" && entry.sessionKey === key,
      );
      const agentEnd = records.find(
        (entry) => entry.hook === "agent_end" && entry.sessionKey === key,
      );
      expect(llmInput, "llm_input hook never fired").toBeDefined();
      expect(agentEnd, "agent_end hook never fired").toBeDefined();

      // Model and policy input keep the runtime context injected through before_prompt_build.
      expect(llmInput?.prompt).toContain(RUNTIME_MARKER);
      // agent_end records the authored user message, not the enriched prompt.
      expect(agentEnd?.content).toBe("hello");
      expect(JSON.stringify(agentEnd?.content ?? "")).not.toContain(RUNTIME_MARKER);
      expect(agentEnd?.provenance).toBeNull();

      const relayKey = "agent:main:proof-relay";
      const relayProvenance = {
        kind: "inter_session",
        sourceTool: "subagent_announce",
        sourceRole: "subagent",
        sourceSessionKey: "agent:main:subagent:child-proof",
      };
      const relayResult = await gateway.client.request<{ status: string }>(
        "agent",
        {
          sessionKey: relayKey,
          message: "relay reply from child",
          inputProvenance: relayProvenance,
          deliver: false,
          idempotencyKey: randomUUID(),
        },
        { expectFinal: true, timeoutMs: 60_000 },
      );
      expect(relayResult.status).toBe("ok");

      const relayRecords = readRecords(recordPath);
      const relayLlmInput = relayRecords.find(
        (entry) => entry.hook === "llm_input" && entry.sessionKey === relayKey,
      );
      const relayAgentEnd = relayRecords.find(
        (entry) => entry.hook === "agent_end" && entry.sessionKey === relayKey,
      );
      expect(relayLlmInput?.prompt).toContain("[Inter-session message]");
      expect(relayLlmInput?.prompt).toContain("isUser=false");
      expect(relayLlmInput?.prompt).toContain("relay reply from child");
      expect(relayAgentEnd?.content).toBe("relay reply from child");
      expect(relayAgentEnd?.provenance).toMatchObject(relayProvenance);
    } finally {
      await disconnectGatewayClient(gateway.client);
      await gateway.server.close({ reason: "agent_end transcript proof complete" });
    }
  },
);
