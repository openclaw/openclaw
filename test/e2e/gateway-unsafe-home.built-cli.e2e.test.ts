// A group-writable $HOME blocks only file logs: the Gateway still starts and runs a turn,
// as `agent --local` does in the same HOME. Only model I/O is synthetic.
import fs from "node:fs/promises";
import { expect, it } from "vitest";
import { readRequestText } from "../helpers/gateway-integration-fixtures.js";
import {
  createOpenAiResponsesModelConfig,
  startOpenAiResponsesModelServer,
} from "../helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "../helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "../helpers/openclaw-test-instance.js";

it.skipIf(process.platform === "win32")(
  "starts the Gateway and runs a turn under a group-writable HOME",
  { timeout: 180_000 },
  async () => {
    let modelCalls = 0;
    const model = await startOpenAiResponsesModelServer({
      modelId: "unsafe-home",
      bindError: "synthetic model did not bind",
      onRequest: async (request, response) => {
        await readRequestText(request);
        modelCalls += 1;
        writeOpenAiResponsesText(response, {
          text: "UNSAFE_HOME_TURN",
          messageId: "message_1",
          responseId: "response_1",
        });
      },
    });
    const instance = await createOpenClawTestInstance({
      name: "gateway-unsafe-home",
      config: createOpenAiResponsesModelConfig({
        baseUrl: model.baseUrl,
        providerId: "unsafe-home",
        modelId: "unsafe-home",
        reasoning: false,
        toolProfile: "minimal",
      }),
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
      // Shared container volumes mount HOME group-writable without a sticky bit.
      await fs.chmod(instance.homeDir, 0o775);
      await instance.startGateway();
      expect(instance.logs()).toContain("log file: unavailable");
      // The transport's warning, not the startup line, names the cause and the fix.
      expect(instance.logs()).toContain("log directory unavailable; records dropped");
      expect(instance.logs()).toContain("chmod go-w");

      const turn = await instance.cli(
        ["agent", "--json", "--session-key", "agent:main:main", "-m", "hi"],
        { timeoutMs: 60_000 },
      );
      expect(turn.code, turn.stdout + turn.stderr).toBe(0);
      expect(turn.stdout).toContain("UNSAFE_HOME_TURN");
      expect(modelCalls).toBe(1);
    } finally {
      await fs.chmod(instance.homeDir, 0o700);
      await instance.cleanup();
      await model.close();
    }
  },
);
