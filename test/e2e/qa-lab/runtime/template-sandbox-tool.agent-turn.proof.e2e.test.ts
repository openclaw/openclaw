import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import path from "node:path";
import { text as readBody } from "node:stream/consumers";
import { afterEach, beforeEach, expect, it } from "vitest";
import { withFastReplyConfig } from "../../../../src/auto-reply/reply/get-reply-fast-path.test-support.js";
import { getRuntimeConfigSnapshot } from "../../../../src/config/config.js";
import type { OpenClawConfig } from "../../../../src/config/types.openclaw.js";
import {
  disconnectGatewayClient,
  startGatewayWithClient,
} from "../../../../src/gateway/test-helpers.e2e.js";
import { buildMockOpenAiResponsesProvider } from "../../../../src/gateway/test-openai-responses-model.js";
import { captureEnv, deleteTestEnvValue, setTestEnvValue } from "../../../../src/test-utils/env.js";
import { writeOpenAiResponsesSse } from "../../../helpers/openai-responses-sse.js";
import { createDeferred } from "../../../helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../helpers/temp-dir.js";
import { isolatedGatewayEnv, listenLoopback } from "./gateway-recovery.test-support.js";
import { resetGatewayState } from "./gateway-startup-routing.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const PROOF_OUT = "/tmp/template-sandbox-tool.agent-turn.proof.txt";
const FINAL_REPLY = "Checklist reviewed through the automations tool.";

type ProviderBody = {
  instructions?: string;
  tools?: Array<{ type?: string; name?: string }>;
  input: Array<{
    role?: string;
    type?: string;
    call_id?: string;
    output?: string;
    content?: unknown;
  }>;
};

beforeEach(resetGatewayState);
afterEach(resetGatewayState);

function writeToolCall(response: ServerResponse, name: string, args: string, id: string) {
  const item = {
    type: "function_call",
    id: `fc_${id}`,
    call_id: `call_${id}`,
    name,
    arguments: args,
  };
  writeOpenAiResponsesSse(response, [
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    {
      type: "response.function_call_arguments.delta",
      item_id: item.id,
      output_index: 0,
      delta: args,
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: `resp_${id}`,
        status: "completed",
        output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ]);
}

function writeText(response: ServerResponse, text: string, id: string) {
  const message = {
    type: "message",
    id: `msg_${id}`,
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  writeOpenAiResponsesSse(response, [
    { type: "response.output_item.added", output_index: 0, item: { ...message, content: [] } },
    { type: "response.output_text.delta", item_id: message.id, output_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item: message },
    {
      type: "response.completed",
      response: {
        id: `resp_${id}`,
        status: "completed",
        output: [message],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ]);
}

// Proof for the remaining review gap on the seeded AGENTS.md fix: a real Gateway
// turn, a real sandbox tool policy, and a real agent loop that reads the corrected
// workspace instructions and executes the `automations` tool. Only model HTTP is
// synthetic; the tool call runs through the shipped Gateway path.
it(
  "a sandboxed agent turn follows the seeded instructions and executes automations",
  { timeout: 240_000 },
  async () => {
    const home = tempDirs.make("openclaw-template-agent-turn-");
    const stateDir = path.join(home, ".openclaw");
    const workspaceDir = path.join(home, "workspace");
    const bundledPluginsDir = path.join(home, "empty-bundled-plugins");
    const configPath = path.join(stateDir, "openclaw.json");
    await Promise.all([
      fs.mkdir(stateDir, { recursive: true, mode: 0o700 }),
      fs.mkdir(workspaceDir, { recursive: true }),
      fs.mkdir(bundledPluginsDir, { recursive: true }),
    ]);
    await fs.chmod(stateDir, 0o700);

    // Seed the workspace exactly as the shipped template ships it.
    const seeded = await fs.readFile(
      path.resolve("docs", "reference", "templates", "AGENTS.md"),
      "utf8",
    );
    assert(
      seeded.includes('tools.sandbox.tools.alsoAllow: ["automations"]'),
      "seeded template must document the sandbox gate",
    );
    assert(
      !seeded.includes("openclaw automations list"),
      "seeded template must not prescribe the host CLI command",
    );
    await fs.writeFile(path.join(workspaceDir, "AGENTS.md"), seeded, "utf8");

    const token = `template-agent-turn-${process.pid}`;
    const envPatch = {
      ...isolatedGatewayEnv,
      HOME: home,
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_GATEWAY_TOKEN: token,
      OPENCLAW_SKIP_CRON: "0",
      OPENCLAW_BUNDLED_PLUGINS_DIR: bundledPluginsDir,
      OPENCLAW_CONFIG_PATH: undefined,
      OPENCLAW_GATEWAY_URL: undefined,
      OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
    };
    const envSnapshot = captureEnv(Object.keys(envPatch));
    for (const [key, value] of Object.entries(envPatch)) {
      if (value === undefined) {
        deleteTestEnvValue(key);
      } else {
        setTestEnvValue(key, value);
      }
    }

    const providerBodies: ProviderBody[] = [];
    const observations: string[] = [];
    const failure = createDeferred<Error>();
    let sawAutomationsTool = false;
    let sawExecTool = false;
    let toolOutputText = "";
    let execOutputText = "";
    let promptHadGateText = false;
    let promptHadHostCli = true;

    const providerServer = createServer((request, response) => {
      void (async () => {
        if (request.method !== "POST" || request.url !== "/v1/responses") {
          response.writeHead(404).end();
          return;
        }
        const body = JSON.parse(await readBody(request)) as ProviderBody;
        providerBodies.push(body);
        const serialized = JSON.stringify(body);

        // A title request runs in its own tiny turn; answer it and stop.
        if (serialized.includes("Generate a concise session title")) {
          writeText(response, "Template automations", "title");
          return;
        }

        // The provider body escapes quotes inside message text; compare the plain text.
        const plain = serialized.replaceAll('\\"', '"');
        promptHadGateText ||= plain.includes('tools.sandbox.tools.alsoAllow: ["automations"]');
        promptHadHostCli &&= plain.includes("openclaw automations list");
        const toolNames = (body.tools ?? []).map((tool) => tool.name);
        sawAutomationsTool ||= toolNames.includes("automations");
        sawExecTool ||= toolNames.includes("exec");

        const execOutput = body.input.find(
          (item) => item.type === "function_call_output" && item.call_id === "call_exec",
        );
        const toolOutput = body.input.find(
          (item) => item.type === "function_call_output" && item.call_id === "call_automations",
        );
        if (execOutput && !toolOutput) {
          // The removed host command, run through the real sandboxed exec tool.
          execOutputText = execOutput.output ?? "";
          writeToolCall(
            response,
            "automations",
            JSON.stringify({ action: "list", includeDisabled: true }),
            "automations",
          );
          return;
        }
        if (toolOutput) {
          toolOutputText = toolOutput.output ?? "";
          writeText(response, FINAL_REPLY, "final");
          return;
        }
        writeToolCall(
          response,
          "exec",
          JSON.stringify({ command: "openclaw automations list --all", host: "auto" }),
          "exec",
        );
      })().catch((error: unknown) => {
        failure.resolve(error instanceof Error ? error : new Error(String(error)));
        response.end();
      });
    });

    let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
    try {
      const providerUrl = await listenLoopback(providerServer, "mock provider did not bind");
      const provider = buildMockOpenAiResponsesProvider(`${providerUrl}/v1`, "gpt-template-turn");
      const sandboxImage =
        process.env.OPENCLAW_SANDBOX_TEST_IMAGE ?? "openclaw-sandbox:trixie-slim";
      const config = {
        agents: {
          defaults: {
            workspace: workspaceDir,
            skipBootstrap: true,
            model: { primary: provider.modelRef },
            models: {
              [provider.modelRef]: { params: { transport: "sse", openaiWsWarmup: false } },
            },
            // Real sandbox classification: the Gateway applies the shipped sandbox
            // tool policy, which denies `automations` unless the template's gate is set.
            sandbox: {
              mode: "all",
              backend: "docker",
              scope: "session",
              workspaceAccess: "rw",
              workspaceRoot: path.join(home, "sandboxes"),
              docker: {
                image: sandboxImage,
                containerPrefix: `oc-qa-tpl-turn-${process.pid}-`,
              },
              browser: { enabled: false },
              prune: { idleHours: 0, maxAgeDays: 0 },
            },
          },
          entries: { main: {} },
        },
        models: {
          mode: "replace",
          providers: {
            [provider.providerId]: {
              ...provider.config,
              models: provider.config.models.map((model) =>
                Object.assign({}, model, { input: Array.from(model.input) }),
              ),
            },
          },
        },
        // The exact setting the corrected template tells a sandboxed operator to add.
        tools: {
          codeMode: false,
          toolSearch: false,
          sandbox: { tools: { alsoAllow: ["automations"] } },
        },
        gateway: { auth: { mode: "token", token } },
        plugins: { slots: { memory: "none" } },
      } satisfies OpenClawConfig;

      gateway = await startGatewayWithClient({
        cfg: config,
        configPath,
        token,
        clientDisplayName: "vitest-template-agent-turn",
      });
      const runtimeConfig = getRuntimeConfigSnapshot();
      assert(runtimeConfig, "gateway runtime config snapshot missing");
      withFastReplyConfig(runtimeConfig);

      const sessionKey = `agent:main:template-turn:${process.pid}`;
      const sent = await gateway.client.request<{ runId?: string }>("chat.send", {
        sessionKey,
        message: "Review the automation checklist as AGENTS.md describes.",
        deliver: false,
        idempotencyKey: `template-turn-${process.pid}`,
      });
      assert(sent.runId, "chat.send returned no run id");

      await expect.poll(() => toolOutputText, { timeout: 200_000, interval: 200 }).not.toBe("");

      const history = await gateway.client.request<{ messages?: unknown[] }>("chat.history", {
        sessionKey,
        limit: 50,
      });
      const historyText = JSON.stringify(history);

      observations.push(
        `provider requests: ${providerBodies.length}`,
        `model saw exec tool: ${sawExecTool}`,
        `model saw automations tool: ${sawAutomationsTool}`,
        `prompt carried the alsoAllow gate text: ${promptHadGateText}`,
        `prompt carried the old host CLI command: ${promptHadHostCli}`,
        `old host command inside the sandbox: ${execOutputText}`,
        `automations tool output: ${toolOutputText}`,
        `final reply delivered: ${historyText.includes(FINAL_REPLY)}`,
      );
      await fs.writeFile(PROOF_OUT, `${observations.join("\n")}\n`, "utf8");
      console.log(`template-agent-turn proof ${JSON.stringify(observations)}`);

      // The agent's turn carried the corrected guidance, not the removed command.
      expect(promptHadGateText, "seeded instructions did not reach the model").toBe(true);
      expect(promptHadHostCli, "removed host CLI command still reached the model").toBe(false);
      // The gate the template documents actually exposes the tool in a sandboxed turn.
      expect(sawExecTool, "exec was missing from the sandboxed surface").toBe(true);
      expect(sawAutomationsTool, "automations was filtered out of the sandboxed surface").toBe(
        true,
      );
      // The command the old template prescribed fails inside the real sandbox.
      expect(execOutputText, "the removed host CLI command unexpectedly worked").toMatch(
        /not found|127/,
      );
      // The real tool ran and returned a real inventory, not an error.
      expect(toolOutputText).toContain('"jobs"');
      expect(toolOutputText).toContain('"includeDisabled":true');
      expect(toolOutputText).not.toContain("not found");
      // The turn completed with the agent's follow-up reply.
      expect(historyText).toContain(FINAL_REPLY);
    } finally {
      failure.promise.catch(() => {});
      if (gateway) {
        await disconnectGatewayClient(gateway.client);
        await gateway.server.close({ reason: "template agent-turn proof complete" });
      }
      providerServer.closeAllConnections();
      await new Promise<void>((resolve) => {
        providerServer.close(() => resolve());
      });
      envSnapshot.restore();
    }
  },
);
