import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { withTempDir } from "../test-utils/temp-dir.js";
import { withForkGateway } from "./gateway-plugin-forked-turn.test-support.js";
import { buildOpenAiResponsesTestModel } from "./test-openai-responses-model.js";

it(
  "gives plugins the persisted completed turn on embedded and CLI backends",
  { timeout: 150_000 },
  async () => {
    await withTempDir("openclaw-completed-turn-", async (pluginDir) => {
      await fs.writeFile(
        path.join(pluginDir, "package.json"),
        JSON.stringify({
          name: "completed-turn-cli",
          version: "1.0.0",
          openclaw: { extensions: ["./index.cjs"] },
        }),
      );
      await fs.writeFile(
        path.join(pluginDir, "openclaw.plugin.json"),
        JSON.stringify({
          id: "completed-turn-cli",
          cliBackends: ["completed-turn-cli"],
          activation: { onStartup: true },
          configSchema: { type: "object" },
        }),
      );
      await fs.writeFile(
        path.join(pluginDir, "index.cjs"),
        `module.exports = { id: "completed-turn-cli", register(api) {
        api.registerCliBackend({
          id: "completed-turn-cli", modelProvider: "completed-turn-cli",
          config: {
            command: ` +
          JSON.stringify(process.execPath) +
          `,
            args: ["-e", "console.log('CLI_COMPLETED')", "--"],
            input: "arg", output: "text", sessionMode: "none",
          },
        });
      } };`,
      );
      await withForkGateway(
        (config) => ({
          ...config,
          agents: {
            ...config.agents,
            defaults: {
              ...config.agents?.defaults,
              modelPolicy: { allow: ["mock-openai/fork-proof", "completed-turn-cli/proof"] },
            },
          },
          models: {
            ...config.models,
            providers: {
              ...config.models?.providers,
              "completed-turn-cli": {
                baseUrl: "http://127.0.0.1:1/v1",
                api: "openai-responses",
                apiKey: "test",
                models: [buildOpenAiResponsesTestModel("proof")],
              },
            },
          },
          plugins: {
            ...config.plugins,
            allow: [...(config.plugins?.allow ?? []), "completed-turn-cli"],
            load: { paths: [...(config.plugins?.load?.paths ?? []), pluginDir] },
          },
        }),
        async (fixture) => {
          for (const backend of ["embedded", "cli"]) {
            const sessionKey =
              "agent:main:dashboard:completed-turn-" + backend + "-" + randomUUID();
            await fixture.client.request("sessions.patch", {
              key: sessionKey,
              model: backend === "cli" ? "completed-turn-cli/proof" : "mock-openai/fork-proof",
              agentRuntime: backend === "cli" ? "completed-turn-cli" : "openclaw",
            });
            const { sessionId, entryId } = await fixture.dashboardTurn(sessionKey);
            const history = await fixture.client.request("chat.history", { sessionKey });
            expect(JSON.stringify(history)).toContain(
              backend === "cli" ? "CLI_COMPLETED" : "FOREGROUND_DONE",
            );
            console.log("completed-turn-proof:", backend, "reply persisted");
            await expect
              .poll(() => fixture.proof.agentEnds.find((end) => end.sessionKey === sessionKey))
              .toEqual({ sessionKey, completedTurn: { sessionId, entryId } });
          }
        },
      );
    });
  },
);
