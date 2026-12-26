import "../../test-utils/prepare-compiled-subprocesses.js";
import { createServer } from "node:http";
import { Command } from "commander";
import { expect, it, vi } from "vitest";
import {
  readRequestText,
  respondJson,
} from "../../../test/helpers/gateway-integration-fixtures.js";
import { completionConfig } from "../../agents/simple-completion.test-support.js";
import { defaultRuntime } from "../../runtime.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../../test-utils/port-claims.js";
import { registerCapabilityCli } from "../capability-cli.js";

it("uses the agent's configured and explicitly requested ClawRouter embeddings without chat catalog rows", async () => {
  const embeddingModel = "openai/text-embedding-3-large";
  const configuredModel = "openai/text-embedding-3-small";
  const inputs = ["hello", "world"];
  const data = [
    { index: 1, embedding: [0, 1, 0] },
    { index: 0, embedding: [1, 0, 0] },
  ];
  const failures = [
    ["openai/forbidden", 403, "model_not_allowed"],
    ["openai/unknown", 404, "model_not_found"],
  ] as const;
  const requests: Array<{ url?: string; authorization?: string; body: unknown }> = [];
  const fixture = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((request, response) => {
        void readRequestText(request)
          .then((text) => {
            const body: { model: string; input: string[] } = JSON.parse(text);
            requests.push({ url: request.url, authorization: request.headers.authorization, body });
            if (request.url !== "/v1/embeddings") {
              response.writeHead(404).end();
              return;
            }
            const failure = failures.find(([model]) => model === body.model);
            const status = failure?.[1] ?? 200;
            respondJson(response, failure ? { error: { message: failure[2] } } : { data }, status);
          })
          .catch((error: unknown) =>
            response.destroy(error instanceof Error ? error : new Error(String(error))),
          );
      }),
  });
  try {
    await withOpenClawTestState({ label: "clawrouter-embedding-cli" }, async (state) => {
      await state.writeConfig(
        completionConfig(
          "clawrouter",
          {
            api: "openai-completions",
            baseUrl: `http://127.0.0.1:${fixture.claim.port}/v1`,
            apiKey: { source: "env", provider: "default", id: "CLAWROUTER_API_KEY" },
            models: [],
          },
          {
            agents: {
              entries: {
                main: { memory: { search: { provider: "clawrouter", model: configuredModel } } },
              },
            },
            plugins: { enabled: false },
          },
        ),
      );
      vi.stubEnv("CLAWROUTER_API_KEY", "synthetic-router-key");
      const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
      const errors = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
      vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
        throw new Error(`exit ${code}`);
      });
      const run = async (options: { model?: string; provider?: string } = {}) => {
        const argv = "infer embedding create --agent main --json".split(" ");
        if (options.model) {
          argv.push("--model", `clawrouter/${options.model}`);
        }
        if (options.provider) {
          argv.push("--provider", options.provider);
        }
        argv.push(...inputs.flatMap((text) => ["--text", text]));
        const program = new Command();
        await registerCapabilityCli(program, ["node", "openclaw", ...argv]);
        await program.parseAsync(argv, { from: "user" });
      };
      await run();
      expect(output).toHaveBeenLastCalledWith(
        expect.objectContaining({
          ok: true,
          provider: "openai-compatible",
          model: configuredModel,
          outputs: [
            { text: "hello", embedding: [1, 0, 0], dimensions: 3 },
            { text: "world", embedding: [0, 1, 0], dimensions: 3 },
          ],
        }),
        2,
      );
      await run({ provider: "clawrouter" });
      expect(output).toHaveBeenLastCalledWith(
        expect.objectContaining({
          ok: true,
          provider: "openai-compatible",
          model: configuredModel,
        }),
        2,
      );
      for (const [model, status, message] of failures) {
        await expect(run({ model })).rejects.toThrow("exit 1");
        expect(errors.mock.calls.at(-1)?.[0]).toContain(`HTTP ${status}`);
        expect(errors.mock.calls.at(-1)?.[0]).toContain(message);
      }
      await run({ model: embeddingModel });
      expect(output).toHaveBeenCalledTimes(3);
      expect(requests).toEqual(
        [configuredModel, configuredModel, ...failures.map(([model]) => model), embeddingModel].map(
          (model) => ({
            url: "/v1/embeddings",
            authorization: "Bearer synthetic-router-key",
            body: { model, input: inputs },
          }),
        ),
      );
    });
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fixture.listener.closeAllConnections();
    try {
      await fixture.releaseListener();
    } finally {
      await fixture.claim.release();
    }
  }
});
