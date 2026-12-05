import "openclaw/plugin-sdk/compiled-subprocess-testing";
import { json } from "node:stream/consumers";
import { Command } from "commander";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { expect, it } from "vitest";
import { registerMemoryCli } from "./cli.js";

it("indexes with each agent's saved embedding account while the Gateway is offline", async () => {
  const requests = new Set<string>();
  await withServer(
    (req, res) => {
      void json(req)
        .then((value) => {
          const { model, input } = value as { model: string; input: string[] };
          requests.add(`${model}: ${req.headers.authorization}`);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) }),
          );
        })
        .catch(() => res.destroy());
    },
    async (origin) => {
      await withOpenClawTestState(
        {
          env: {
            TEST_MAIN_EMBEDDING: "synthetic-main",
            TEST_OPS_EMBEDDING: "synthetic-ops",
            NO_PROXY: "127.0.0.1",
            no_proxy: "127.0.0.1",
          },
        },
        async (state) => {
          const provider = "openai-compatible";
          const profile = "openai-compatible:saved";
          const agents = ["main", "ops"];
          for (const agent of agents) {
            await state.writeText(`${agent}/MEMORY.md`, "Remember the observatory.");
            await state.writeAuthProfiles(
              {
                version: 1,
                profiles: {
                  [profile]: {
                    type: "api_key",
                    provider,
                    keyRef: {
                      source: "env",
                      provider: "default",
                      id: `TEST_${agent.toUpperCase()}_EMBEDDING`,
                    },
                  },
                },
              },
              agent,
            );
          }
          await state.writeText("explicit/MEMORY.md", "Remember the observatory.");
          await state.writeConfig({
            agents: {
              ownership: "explicit",
              entries: {
                ...Object.fromEntries(
                  agents.map((id) => [
                    id,
                    { workspace: state.statePath(id), memory: { search: { model: id } } },
                  ]),
                ),
                explicit: {
                  workspace: state.statePath("explicit"),
                  memory: {
                    search: { model: "explicit", remote: { apiKey: "synthetic-explicit" } },
                  },
                },
              },
            },
            memory: { search: { provider, sources: ["memory"] } },
            models: {
              providers: {
                [provider]: {
                  api: "openai-completions",
                  baseUrl: `${origin}/v1`,
                  apiKey: profile,
                  models: [],
                },
              },
            },
            plugins: { enabled: false },
          });
          const program = new Command();
          registerMemoryCli(program);
          const previousExitCode = process.exitCode;
          try {
            await program.parseAsync(["memory", "index"], { from: "user" });
            expect(requests).toEqual(
              new Set([
                "main: Bearer synthetic-main",
                "ops: Bearer synthetic-ops",
                "explicit: Bearer synthetic-explicit",
              ]),
            );
            expect(process.exitCode ?? 0).toBe(0);
          } finally {
            process.exitCode = previousExitCode;
          }
        },
      );
    },
  );
});
