import { it } from "vitest";
import { withLocalServingContext } from "./local-serving-context.test-support.js";

it.each(["llama-app", "llama-cpp"])(
  "bounds the %s picker, runtime and compaction by the current slot",
  async (provider) => {
    const id = "local";
    let slot = 32768;
    let cap: number | undefined;
    await withLocalServingContext(
      {
        label: "llama-serving-context",
        provider,
        plugin: "llama-cpp",
        id,
        parameterCount: 596049920,
        handleRequest(req, res) {
          res.setHeader("Content-Type", "application/json");
          if (req.url === "/health") {
            res.end("{}");
            return;
          }
          if (req.url?.startsWith("/props")) {
            res.end(JSON.stringify({ default_generation_settings: { n_ctx: slot } }));
            return;
          }
          if (req.url === (provider === "llama-app" ? "/v1/models" : "/models")) {
            res.end(
              JSON.stringify({
                data: [
                  { id, meta: { n_ctx_train: 40960, n_params: 596049920 }, max_model_len: cap },
                ],
              }),
            );
            return;
          }
          res.writeHead(404).end();
        },
      },
      async (checkBudget) => {
        for (const [current, limit, expected] of [
          [32768, undefined, 16000],
          [8192, undefined, 8192],
          [8192, 4096, 4096],
          [2048, undefined, 2048],
          [32768, undefined, 16000],
        ] as const) {
          slot = current;
          cap = limit;
          await checkBudget(expected);
        }
      },
    );
  },
);
