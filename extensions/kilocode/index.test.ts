import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { stream, streamSimple, type Context, type Model } from "openclaw/plugin-sdk/llm";
import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { asRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { describe, expect, it, vi } from "vitest";
import plugin from "./index.js";
import { KILOCODE_BASE_URL } from "./provider-models.js";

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

  it("normalizes string stop after caller payload hooks", async () => {
    const run = await createPayloadRunner();
    const result = run("deepseek/deepseek-v4-flash", {}, undefined, {
      onPayload: (payload) => {
        (payload as Record<string, unknown>).stop = "\n";
      },
    });
    expect(result?.stop).toEqual(["\n"]);
  });

  const wireCases: {
    title: string;
    model?: Partial<Model<"openai-completions">>;
    reasoning?: "low" | "high" | "off";
    thinkingLevel?: "low" | "high" | "adaptive";
    effort?: string;
    asynchronous?: boolean;
    direct?: boolean;
  }[] = [
    { title: "synchronous replacement" },
    {
      title: "gateway off without an explicit mapping",
      model: { id: "openai/gpt-5.4" },
      reasoning: "off",
    },
    {
      title: "inferred model restriction",
      reasoning: "low",
      model: { id: "openai/gpt-5-pro" },
      effort: "high",
    },
    {
      title: "inherited model restriction",
      thinkingLevel: "low",
      model: { id: "openai/gpt-5-pro" },
      effort: "high",
    },
    {
      title: "direct model effort",
      direct: true,
      model: { thinkingLevelMap: { high: "low" } },
      effort: "low",
    },
    {
      title: "direct effort restriction",
      direct: true,
      model: { compat: { supportsReasoningEffort: false } },
    },
    { title: "asynchronous replacement", asynchronous: true },
    {
      title: "provider effort",
      reasoning: "high",
      model: { thinkingLevelMap: { high: "default" } },
      effort: "default",
      asynchronous: true,
    },
    {
      title: "configured compatibility",
      reasoning: "high",
      model: { compat: { reasoningEffortMap: { high: "low" } } },
      effort: "low",
    },
    { title: "disabled reasoning", reasoning: "high", model: { reasoning: false } },
    {
      title: "no supported levels",
      reasoning: "high",
      model: { compat: { supportedReasoningEfforts: [] } },
    },
    {
      title: "explicit off mapping",
      reasoning: "off",
      model: { thinkingLevelMap: { off: "none" } },
      effort: "none",
    },
    {
      title: "excluded wrapper level",
      thinkingLevel: "high",
      model: { thinkingLevelMap: { high: null } },
      effort: "medium",
    },
    {
      title: "adaptive wrapper level",
      thinkingLevel: "adaptive",
      model: { thinkingLevelMap: { medium: "low" } },
      effort: "low",
    },
    {
      title: "wrapper default",
      thinkingLevel: "low",
      model: { thinkingLevelMap: { low: "minimal" } },
      effort: "minimal",
    },
    {
      title: "supported list",
      reasoning: "high",
      model: { compat: { supportedReasoningEfforts: ["low", "medium"] } },
      effort: "medium",
    },
    {
      title: "excluded level",
      reasoning: "high",
      model: { thinkingLevelMap: { high: null } },
      effort: "medium",
    },
  ];
  it.each(
    wireCases.flatMap((entry) =>
      (["wrapStreamFn", "wrapSimpleCompletionStreamFn"] as const).map((hook) => ({
        entry,
        hook,
      })),
    ),
  )("$hook normalizes stop and respects $entry.title on the wire", async ({ hook, entry }) => {
    const { model: overrides, reasoning, thinkingLevel, effort, asynchronous, direct } = entry;
    vi.stubEnv("NO_PROXY", "127.0.0.1");
    vi.stubEnv("no_proxy", "127.0.0.1");
    const requests: Array<{ path?: string; body: Record<string, unknown> }> = [];
    try {
      await withServer(
        (request, response) => {
          let body = "";
          request.setEncoding("utf8").on("data", (chunk: string) => {
            body += chunk;
          });
          request.once("end", () => {
            requests.push({ path: request.url, body: JSON.parse(body) });
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.end(
              `data: ${JSON.stringify({ id: "kilo_fixture", choices: [{ index: 0, delta: { content: "READY" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
            );
          });
        },
        async (origin) => {
          const provider = await registerSingleProviderPlugin(plugin);
          const model: Model<"openai-completions"> = {
            id: "deepseek/deepseek-v4-flash",
            name: "Synthetic Kilo model",
            provider: "kilocode",
            api: "openai-completions",
            baseUrl: `${origin}/v1`,
            reasoning: true,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 8192,
            maxTokens: 128,
            ...overrides,
          };
          const wrapped = provider[hook]?.({
            provider: "kilocode",
            modelId: model.id,
            streamFn: direct
              ? (selected, context, options) => stream(selected, context, { ...options })
              : streamSimple,
            thinkingLevel,
          });
          expect(wrapped).toBeDefined();
          if (!wrapped) {
            throw new Error("Missing Kilo transport hook");
          }
          const response = await wrapped(
            model,
            { messages: [{ role: "user", content: "Synthetic probe", timestamp: 1 }] },
            {
              apiKey: "synthetic-key",
              ...(direct ? { reasoningEffort: "high" } : { reasoning }),
              onPayload: (payload) => {
                const replacement = { ...asRecord(payload), stop: "END", temperature: 0.25 };
                return asynchronous ? Promise.resolve(replacement) : replacement;
              },
            },
          );
          expect(await response.result()).toMatchObject({
            stopReason: "stop",
            content: [{ type: "text", text: "READY" }],
          });
          const body = requests[0]?.body;
          expect(body).not.toHaveProperty("reasoning_effort");
          if (effort === undefined) {
            expect(body).not.toHaveProperty("reasoning");
          } else {
            expect(body?.reasoning).toEqual({ effort });
          }
          expect(requests).toEqual([
            {
              path: "/v1/chat/completions",
              body: expect.objectContaining({
                model: model.id,
                stop: ["END"],
                temperature: 0.25,
              }),
            },
          ]);
        },
      );
    } finally {
      vi.unstubAllEnvs();
    }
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
