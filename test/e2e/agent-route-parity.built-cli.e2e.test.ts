// Route parity at the CLI boundary: `agent --local` and the Gateway route prepare the same
// turn the same way (workspace seeding, run deadline). Only model I/O is synthetic.
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { runCliProcessChild } from "../../src/cli/cli-process-child.test-helpers.js";
import { readRequestText } from "../helpers/gateway-integration-fixtures.js";
import {
  createOpenAiResponsesModelConfig,
  startOpenAiResponsesModelServer,
} from "../helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "../helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "../helpers/openclaw-test-instance.js";

it(
  "runs a Gateway turn in a project workspace after a one-shot --local turn",
  { timeout: 180_000 },
  async () => {
    let modelCalls = 0;
    const model = await startOpenAiResponsesModelServer({
      modelId: "route-parity",
      bindError: "synthetic model did not bind",
      onRequest: async (request, response) => {
        await readRequestText(request);
        modelCalls += 1;
        writeOpenAiResponsesText(response, {
          text: `ROUTE_PARITY_${modelCalls}`,
          messageId: `message_${modelCalls}`,
          responseId: `response_${modelCalls}`,
        });
      },
    });
    const config = createOpenAiResponsesModelConfig({
      baseUrl: model.baseUrl,
      providerId: "route-parity",
      modelId: "route-parity",
      reasoning: false,
      toolProfile: "minimal",
    });
    // The first persistent conversation seeds the workspace; that is the step under test.
    delete config.agents!.defaults!.skipBootstrap;
    const instance = await createOpenClawTestInstance({
      name: "agent-route-parity",
      config,
      entrypoint: ["dist/index.js"],
      env: {
        OPENCLAW_SKIP_PROVIDERS: undefined,
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        NO_PROXY: "127.0.0.1,localhost",
        no_proxy: "127.0.0.1,localhost",
      },
    });
    try {
      const workspace = instance.state.statePath("project");
      await fs.mkdir(workspace, { recursive: true });
      await fs.writeFile(path.join(workspace, "README.md"), "# task\n");
      const current = JSON.parse(await fs.readFile(instance.configPath, "utf8"));
      current.agents.defaults.workspace = workspace;
      await instance.state.writeConfig(current);
      const turn = ["agent", "--json", "--session-key", "agent:main:main", "-m", "hi"];

      const local = await instance.cli([...turn, "--local"], { timeoutMs: 60_000 });
      expect(local.code, local.stdout + local.stderr).toBe(0);

      await instance.startGateway();
      const gateway = await instance.cli(turn, { timeoutMs: 60_000 });
      expect(gateway.code, gateway.stdout + gateway.stderr).toBe(0);
      expect(gateway.stdout).toContain("ROUTE_PARITY_2");
      expect(modelCalls).toBe(2);
    } finally {
      await instance.cleanup();
      await model.close();
    }
  },
);

it(
  "gives a turn without --timeout the run owner's deadline on both routes",
  { timeout: 180_000 },
  async () => {
    // The model answers after the owner's deadline, so the turn shows which deadline applied.
    const model = await startOpenAiResponsesModelServer({
      modelId: "route-deadline",
      bindError: "synthetic model did not bind",
      onRequest: async (request, response) => {
        await readRequestText(request);
        // A run that times out closes the request; closing the server ends any wait left.
        const closed = new AbortController();
        response.once("close", () => closed.abort());
        try {
          await delay(8_000, undefined, { signal: closed.signal });
        } catch {
          return;
        }
        if (response.destroyed) {
          return;
        }
        writeOpenAiResponsesText(response, {
          text: "ROUTE_DEADLINE_LATE_REPLY",
          messageId: "message_late",
          responseId: "response_late",
        });
      },
    });
    const config = createOpenAiResponsesModelConfig({
      baseUrl: model.baseUrl,
      providerId: "route-deadline",
      modelId: "route-deadline",
      reasoning: false,
      toolProfile: "minimal",
    });
    // resolveAgentTimeoutMs reads this on the host that runs the turn (48 h when unset).
    config.agents!.defaults!.timeoutSeconds = 2;
    const instance = await createOpenClawTestInstance({
      name: "agent-route-deadline",
      config,
      entrypoint: ["dist/index.js"],
      env: {
        OPENCLAW_SKIP_PROVIDERS: undefined,
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        NO_PROXY: "127.0.0.1,localhost",
        no_proxy: "127.0.0.1,localhost",
      },
    });
    try {
      const turn = ["agent", "--json", "--session-key", "agent:main:main", "-m", "hi"];
      const timedOut = "Request timed out before a response was generated";

      const local = await instance.cli([...turn, "--local"], { timeoutMs: 60_000 });
      expect(local.stdout + local.stderr).toContain(timedOut);
      expect(local.stdout).not.toContain("ROUTE_DEADLINE_LATE_REPLY");

      // A CLI whose own config sets no deadline must not impose one on the Gateway's run:
      // without --timeout the Gateway resolves its own default, as --local did above.
      await instance.startGateway();
      const clientConfigPath = instance.state.statePath("client-openclaw.json");
      const { gateway: gatewayConfig } = JSON.parse(await fs.readFile(instance.configPath, "utf8"));
      await fs.writeFile(clientConfigPath, JSON.stringify({ gateway: gatewayConfig }));
      const gateway = await runCliProcessChild({
        nodeArgs: [...(await instance.entrypoint()), ...turn],
        env: { ...instance.env, OPENCLAW_CONFIG_PATH: clientConfigPath },
        timeoutMs: 60_000,
      });
      expect(gateway.stdout + gateway.stderr).toContain(timedOut);
      expect(gateway.stdout).not.toContain("ROUTE_DEADLINE_LATE_REPLY");
      expect(gateway.code).toBe(local.code);
    } finally {
      await instance.cleanup();
      await model.close();
    }
  },
);
