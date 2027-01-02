import { it } from "vitest";
import { withLocalServingContext } from "./local-serving-context.test-support.js";

it.each([
  ["meta.n_ctx", (slot: number) => ({ meta: { n_ctx: slot, n_ctx_train: 40960 } })],
  ["context_length", (slot: number) => ({ context_length: slot, meta: { n_ctx_train: 40960 } })],
])(
  "bounds the llmman picker, runtime and compaction by the current slot (%s)",
  async (_shape, shape) => {
    const provider = "llmman";
    const id = "local";
    let slot = 32768;
    await withLocalServingContext(
      {
        label: "llmman-serving-context",
        provider,
        plugin: provider,
        id,
        models: { "llmman/*": {} },
        handleRequest(req, res) {
          res.setHeader("Content-Type", "application/json");
          if (req.url === "/v1/models") {
            const data = [{ id, ...shape(slot) }];
            if (slot === 8192) {
              data.unshift({ id, ...shape(32768) });
            }
            res.end(JSON.stringify({ data }));
            return;
          }
          res.writeHead(404).end();
        },
      },
      async (checkBudget) => {
        for (const [current, expected] of [
          [32768, 16000],
          [8192, 8192],
          [2048, 2048],
          [32768, 16000],
        ] as const) {
          slot = current;
          await checkBudget(expected);
        }
      },
    );
  },
);
