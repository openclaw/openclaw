// Route parity at the CLI boundary: a one-shot `agent --local` turn must not change what a
// following Gateway `agent` turn can do in the same workspace. Only model I/O is synthetic.
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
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
