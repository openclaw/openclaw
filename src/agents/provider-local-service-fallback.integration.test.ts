import { readFile } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { installPrivateUpdateHandoffStore } from "../../test/helpers/private-update-handoff-store.js";
import { createTestRuntime } from "../commands/test-runtime-config-helpers.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { agentCommand } from "./agent-command.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "./prepared-model-runtime.test-support.js";
import { createProviderLocalServiceTestFixture } from "./provider-local-service.test-support.js";
import { completionChunk, startCompletionServer } from "./simple-completion.test-support.js";

const fixture = createProviderLocalServiceTestFixture();
afterEach(async () => {
  await fixture.cleanup();
  await resetPreparedModelRuntimeSnapshotsForTest();
  vi.restoreAllMocks();
});

it("serves the same turn on the configured fallback after a single failed start", async () => {
  await withOpenClawTestState({ label: "local-service-fallback" }, async (state) => {
    installPrivateUpdateHandoffStore(state.root);
    const starts = state.path("starts");
    const requests: Promise<string>[] = [];
    await using fallback = await startCompletionServer((req, res) => {
      requests.push(readRequestText(req));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(completionChunk("Fallback answered", "proof-model"));
    });
    const provider = {
      api: "openai-completions",
      apiKey: "synthetic-key",
      models: [{ id: "proof-model", name: "Proof model" }],
      request: { allowPrivateNetwork: true },
      agentRuntime: { id: "openclaw" },
    };
    await state.writeConfig({
      agents: {
        entries: { main: { workspace: state.workspaceDir } },
        defaults: {
          skipBootstrap: true,
          model: { primary: "proofsrv/proof-model", fallbacks: ["fallback/proof-model"] },
        },
      },
      models: {
        providers: {
          proofsrv: {
            ...provider,
            baseUrl: `http://127.0.0.1:${await fixture.claimPort()}/v1`,
            localService: {
              command: process.execPath,
              args: [
                "-e",
                `require("node:fs").appendFileSync(${JSON.stringify(starts)}, "S"); process.exit(17);`,
              ],
            },
          },
          fallback: { ...provider, baseUrl: fallback.baseUrl },
        },
      },
      plugins: { slots: { memory: "none" } },
      skills: { load: { watch: false } },
      tools: { deny: ["*"] },
    });
    const message = "Which provider received this turn?";
    const result = await agentCommand(
      {
        sessionKey: "agent:main:local-fallback",
        message,
        oneShotCliRun: true,
        cleanupBundleMcpOnRunEnd: true,
      },
      createTestRuntime(),
    );
    expect(result).toMatchObject({ payloads: [{ text: "Fallback answered" }] });
    expect(await Promise.all(requests)).toEqual([expect.stringContaining(message)]);
    expect(await readFile(starts, "utf8")).toBe("S");
  });
});
