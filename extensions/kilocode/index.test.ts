import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import type { Context, Model } from "openclaw/plugin-sdk/llm";
import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { describe, expect, it } from "vitest";
import plugin from "./index.js";
import { KILOCODE_BASE_URL } from "./provider-models.js";

function asRecord(value: unknown) {
  return value as Record<string, unknown>;
}

async function createPayloadRunner(
  hook: "wrapStreamFn" | "wrapSimpleCompletionStreamFn" = "wrapStreamFn",
) {
  const provider = await registerSingleProviderPlugin(plugin);
  return (
    modelId: string,
    payload: Record<string, unknown>,
    thinkingLevel?: "high",
    options: Parameters<StreamFn>[2] = {},
  ) => {
    let capturedPayload: Record<string, unknown> | undefined;
    const streamFn: StreamFn = (model, _context, streamOptions) => {
      streamOptions?.onPayload?.(payload as never, model as never);
      capturedPayload = payload;
      return {} as never;
    };
    const wrapped = provider[hook]?.({
      provider: "kilocode",
      modelId,
      thinkingLevel,
      streamFn,
    } as never);
    void wrapped?.(
      {
        api: "openai-completions",
        provider: "kilocode",
        id: modelId,
        // Omitting the endpoint selects native OpenAI off semantics instead of Kilo’s.
        baseUrl: KILOCODE_BASE_URL,
        reasoning: true,
      } as Model<"openai-completions">,
      { messages: [] } as Context,
      options,
    );
    return capturedPayload;
  };
}

describe("kilocode provider plugin", () => {
  it("wires kilocode-thinking stream hooks", async () => {
    const run = await createPayloadRunner();
    const makePayload = () => ({ config: { thinkingConfig: { thinkingBudget: -1 } } });
    expect(run("openai/gpt-5.4", makePayload(), "high")).toEqual({
      config: { thinkingConfig: { thinkingBudget: -1 } },
      reasoning: { effort: "high" },
    });
    expect(run("kilo-auto/balanced", makePayload(), "high")).not.toHaveProperty("reasoning");
  });

  it.each(["wrapStreamFn", "wrapSimpleCompletionStreamFn"] as const)(
    "honors per-call effort, exclusions and final caller fields through %s",
    async (hook) => {
      const run = await createPayloadRunner(hook);
      const supported = "openai/gpt-5.4";
      const payload = () => ({ reasoning_effort: "high" });
      for (const id of ["kilo-auto/balanced", "x-ai/grok-4"]) {
        expect(run(id, payload(), "high", { reasoning: "low" })).toEqual({});
      }
      expect(run(supported, payload(), "high", { reasoning: "low" })).toEqual({
        reasoning: { effort: "low" },
      });
      expect(run(supported, payload(), "high", { reasoning: "off" })).toEqual({});
      expect(run(supported, { reasoning: { max_tokens: 128 } }, "high")).toEqual({
        reasoning: { max_tokens: 128 },
      });
      expect(
        run(supported, payload(), "high", {
          onPayload: (request) => {
            const body = asRecord(request);
            body.reasoning_effort = "medium";
            asRecord(body.reasoning).exclude = true;
          },
        }),
      ).toEqual({ reasoning_effort: "medium", reasoning: { exclude: true } });
      for (const fields of [
        { reasoning_effort: "low" },
        { reasoning: { effort: "low" } },
        { reasoning_effort: "low", reasoning: { exclude: true } },
      ]) {
        expect(
          run(supported, payload(), "high", {
            onPayload: (request) => Object.assign(asRecord(request), fields),
          }),
        ).toEqual(fields);
      }
    },
  );

  it("moves mapped scalar effort into nested reasoning without overriding explicit budgets", async () => {
    const run = await createPayloadRunner();
    expect(
      run("openai/gpt-5.4", { reasoning_effort: "high" }, "high", { reasoning: "high" }),
    ).toEqual({ reasoning: { effort: "high" } });
    expect(
      run("openai/gpt-5.4", { reasoning_effort: "high", reasoning: { max_tokens: 42 } }, "high"),
    ).toEqual({ reasoning: { max_tokens: 42 } });
  });

  it("normalizes string stop after caller payload hooks", async () => {
    const run = await createPayloadRunner();
    const result = run("deepseek/deepseek-v4-flash", {}, undefined, {
      onPayload: (payload) => {
        (payload as Record<string, unknown>).stop = "\n";
      },
    });
    expect(result?.stop).toEqual(["\n"]);
  });

  it("publishes configured Kilo models through plugin-owned catalog augmentation", async () => {
    const provider = await registerSingleProviderPlugin(plugin);

    expect(
      provider.augmentModelCatalog?.({
        config: {
          models: {
            providers: {
              kilocode: {
                models: [
                  {
                    id: "google/gemini-3-pro-preview",
                    name: "Gemini 3 Pro Preview",
                    input: ["text", "image"],
                    reasoning: true,
                    contextWindow: 1048576,
                  },
                ],
              },
            },
          },
        },
      } as never),
    ).toEqual([
      {
        provider: "kilocode",
        id: "google/gemini-3.1-pro-preview",
        name: "Gemini 3 Pro Preview",
        input: ["text", "image"],
        reasoning: true,
        contextWindow: 1048576,
      },
    ]);
  });
});
