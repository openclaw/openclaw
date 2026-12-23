import { configureAiTransportHost, createLlmRuntime, getAiTransportHost } from "@openclaw/ai";
import type { OpenAIResponsesOptions } from "@openclaw/ai/internal/openai";
import { registerBuiltInApiProviders } from "@openclaw/ai/providers";
import { createAzureOpenAIResponsesTransportStreamFn } from "@openclaw/ai/transports";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import type { Model } from "openclaw/plugin-sdk/llm";
import { expect, it, vi } from "vitest";
import { makeProviderModelFixture } from "../agents/test-helpers/provider-model-fixture.js";
import { createCodexNativeWebSearchWrapper } from "../llm/providers/stream-wrappers/openai.js";
import { createAssistantMessageEventStream } from "../llm/utils/event-stream.js";
import type { ProviderPlugin } from "../plugins/provider-plugin.types.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import {
  createAnthropicHostedWebSearchWrapper,
  createOpenAIHostedWebSearchWrapper,
} from "./provider-stream-shared.js";

const model = makeProviderModelFixture<"openai-responses">({
  api: "openai-responses",
  provider: "openai",
  id: "fixture",
  baseUrl: "https://api.openai.com/v1",
  reasoning: true,
  contextWindow: 8192,
  maxTokens: 1024,
}) satisfies Model<"openai-responses">;

it("keeps Web IQ on the selected embedded resource without transferring it to a package override", async () => {
  const target = makeProviderModelFixture<"azure-openai-responses">({
    api: "azure-openai-responses",
    provider: "azure-openai-responses",
    id: "gpt-5.5",
    baseUrl: "https://selected.openai.azure.com/openai/v1",
  });
  const override = "https://other.openai.azure.com/openai/v1";
  const previous = getAiTransportHost();
  const captured: Array<{ url: string; tools: unknown }> = [];
  try {
    vi.stubEnv("AZURE_OPENAI_BASE_URL", override);
    vi.stubEnv("AZURE_OPENAI_API_VERSION", "v1");
    configureAiTransportHost({
      buildModelFetch: () => async (input, init) => {
        const request = new Request(input, init);
        captured.push({ url: request.url, tools: asOptionalRecord(await request.json())?.tools });
        return Response.json({ error: { message: "captured" } }, { status: 400 });
      },
    });
    const { buildOpenAIProvider } = await loadBundledPluginFacade<{
      buildOpenAIProvider: () => ProviderPlugin;
    }>({ pluginId: "openai", artifactBasename: "api.ts" });
    const provider = buildOpenAIProvider();
    const hosted = (base: StreamFn) => {
      const wrapped = provider.wrapStreamFn?.({
        provider: target.provider,
        modelId: target.id,
        model: target,
        streamFn: base,
        config: { tools: { web: { search: { azureWebIQ: { enabled: true } } } } },
        nativeWebSearchAllowedByToolPolicy: true,
        agentDir: "/tmp/azure-web-iq-test",
      });
      if (!wrapped) {
        throw new Error("Missing OpenAI provider stream wrapper");
      }
      return wrapped;
    };
    const run = async (stream: StreamFn) =>
      (
        await stream(
          target,
          { messages: [{ role: "user", content: "Look up the forecast", timestamp: 1 }] },
          { apiKey: "fixture-token" },
        )
      ).result();
    const pkg = createLlmRuntime();
    registerBuiltInApiProviders(pkg.registry);
    await run(hosted(createAzureOpenAIResponsesTransportStreamFn()));
    expect(captured).toEqual([
      { url: target.baseUrl + "/responses?api-version=v1", tools: [{ type: "web_search" }] },
    ]);
    expect((await run(hosted(pkg.streamSimple))).errorMessage).toContain("Web IQ");
    expect(captured).toHaveLength(1);
    await run(pkg.streamSimple);
    expect(captured[1]).toEqual({ url: override + "/responses?api-version=v1", tools: undefined });
    vi.stubEnv("AZURE_OPENAI_BASE_URL", target.baseUrl);
    const alternateDeployment: StreamFn = (selected, context, options) => {
      const overrides = { ...options, azureDeploymentName: "unrelated" };
      return pkg.stream(selected, context, overrides);
    };
    expect((await run(hosted(alternateDeployment))).errorMessage).toContain("Web IQ");
    expect(captured).toHaveLength(2);
    await run(hosted(pkg.streamSimple));
    expect(captured[2]).toEqual(captured[0]);
    vi.stubEnv("AZURE_OPENAI_BASE_URL", override);
    await run(createOpenAIHostedWebSearchWrapper(pkg.streamSimple, () => true));
    expect(captured[3]).toEqual({
      url: override + "/responses?api-version=v1",
      tools: [{ type: "web_search" }],
    });
  } finally {
    configureAiTransportHost(previous);
    vi.unstubAllEnvs();
  }
});

it("preserves native OpenAI hosted-search payload bytes and async replacement-hook semantics", async () => {
  let wire = "";
  const base: StreamFn = async (selected, _context, options) => {
    const payload = {
      model: selected.id,
      tools: [
        { type: "function", name: "read" },
        { type: "function", name: "web_search" },
      ],
      reasoning: { effort: "minimal" },
      stream: true,
    };
    wire = JSON.stringify((await options?.onPayload?.(payload, selected)) ?? payload);
    const stream = createAssistantMessageEventStream();
    stream.end();
    return stream;
  };
  const allowed = new Set<string>();
  const wrapped = createOpenAIHostedWebSearchWrapper(base, () => true);
  const options: Parameters<StreamFn>[2] &
    Pick<OpenAIResponsesOptions, "openclawCodeModeAllowedHostedToolTypes"> = {
    openclawCodeModeAllowedHostedToolTypes: allowed,
  };
  await wrapped(model, { messages: [] }, options);
  const nativeWire =
    '{"model":"fixture","tools":[{"type":"function","name":"read"},{"type":"web_search"}],"reasoning":{"effort":"low"},"stream":true}';
  expect(wire).toBe(nativeWire);
  await wrapped(
    { ...model, compat: { ...model.compat, supportsTools: false } },
    { messages: [] },
    options,
  );
  expect(wire).toBe(nativeWire);
  expect(allowed).toEqual(new Set(["web_search"]));
  await wrapped(
    model,
    { messages: [] },
    {
      onPayload: async () => ({
        tools: [{ type: "function", name: "web_search" }],
        reasoning: { effort: "minimal" },
      }),
    },
  );
  expect(wire).toBe('{"tools":[{"type":"web_search"}],"reasoning":{"effort":"low"}}');
  await wrapped(
    model,
    { messages: [] },
    {
      onPayload: (payload) => {
        (payload as Record<string, unknown>).reasoning = { effort: "high" };
      },
    },
  );
  expect(JSON.parse(wire).reasoning).toEqual({ effort: "high" });
});

it.each([true, false])(
  "keeps only admitted Anthropic search on Code Mode egress (admitted=%s)",
  async (admitted) => {
    const visible = ["exec", "wait", "computer"].map((name) => ({
      name,
      input_schema: { type: "object" },
    }));
    const hosted = { type: "web_search_20250305", name: "web_search" };
    const managed = { name: "web_search", input_schema: { type: "object" } };
    let sent: unknown;
    const base: StreamFn = async (selected, _context, options) => {
      const payload = { tools: [...visible, managed] };
      sent = (await options?.onPayload?.(payload, selected)) ?? payload;
      const stream = createAssistantMessageEventStream();
      stream.end();
      return stream;
    };
    const guarded = createCodexNativeWebSearchWrapper(
      createAnthropicHostedWebSearchWrapper(base, admitted, () => true),
      { codeModeToolSurfaceEnabled: true, nativeWebSearchAllowedByToolPolicy: admitted },
    );
    await guarded(
      makeProviderModelFixture<"anthropic-messages">({
        api: "anthropic-messages",
        provider: "anthropic",
        id: "fixture",
        baseUrl: "https://api.anthropic.com",
      }),
      {
        messages: [],
        tools: visible.map(({ name }) => ({ name, description: "", parameters: {} })),
      },
      {
        onPayload: (payload) => {
          const { tools } = payload as { tools: unknown[] };
          tools.push(managed, { type: "image_generation" });
          if (!admitted) {
            tools.push(hosted);
          }
        },
      },
    );
    expect(sent).toEqual({ tools: [...visible, ...(admitted ? [hosted] : [])] });
  },
);
