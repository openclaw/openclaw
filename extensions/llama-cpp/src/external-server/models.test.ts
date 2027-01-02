import { expect, it } from "vitest";
import { buildLlamaServerProviderConfig, mapLlamaServerModel } from "./models.js";

const row = (id: string) => ({ id, object: "model" });
const mapProps = (props: Parameters<typeof mapLlamaServerModel>[1]) =>
  mapLlamaServerModel(row("model"), props);

it("maps runtime context and chat-template capabilities", () => {
  const caps = { supports_tools: true, supports_tool_calls: true, supports_typed_content: true };
  expect(
    mapLlamaServerModel(
      { ...row("ggml-org/model:Q4_K_M"), status: { value: "loaded" } },
      {
        default_generation_settings: { n_ctx: 65536, params: { max_tokens: 4096 } },
        chat_template_caps: caps,
      },
    ),
  ).toMatchObject({
    status: "loaded",
    config: {
      id: "ggml-org/model:Q4_K_M",
      contextWindow: 65536,
      contextTokens: 65536,
      maxTokens: 4096,
      compat: {
        supportsTools: true,
        supportsUsageInStreaming: true,
        supportsJsonSchemaResponseFormat: true,
        requiresStringContent: false,
        maxTokensField: "max_tokens",
      },
    },
  });
});

it.each([
  [65_536, 32_768],
  [32_768, 16_384],
  [8_192, 8_192],
])("sizes the unadvertised output default to n_ctx %i", (nCtx, maxTokens) => {
  expect(mapProps({ default_generation_settings: { n_ctx: nCtx } })?.config.maxTokens).toBe(
    maxTokens,
  );
});

it("keeps cold native context without inventing a loaded runtime cap", () => {
  for (const useRuntimeDefaults of [true, false]) {
    const config = mapLlamaServerModel(
      { ...row("model"), context_length: 40960, status: { value: "unloaded" } },
      undefined,
      useRuntimeDefaults,
    )?.config;
    expect(config?.contextWindow).toBe(40960);
    expect(config?.contextTokens).toBeUndefined();
  }
});

it.each(["loading", "unloaded", "failed"])("ignores stale slot limits for a %s model", (value) => {
  const model = mapLlamaServerModel(
    {
      ...row("cold"),
      status: { value, failed: value === "failed" },
      meta: { n_ctx_train: 40960, n_ctx: 2048 },
      max_model_len: 1024,
    },
    undefined,
    false,
  );
  expect(model?.config.contextWindow).toBe(40960);
  expect(model?.config.contextTokens).toBeUndefined();
});

it("keeps loaded native context and effective limits separate", () => {
  const discovered = mapLlamaServerModel(
    { ...row("model"), context_length: 40960, meta: { n_ctx: 4096, n_ctx_train: 40960 } },
    { default_generation_settings: { n_ctx: 4096, params: { max_tokens: -1 } } },
  );
  const metadataOnly = mapLlamaServerModel({
    ...row("metadata-only"),
    meta: { n_ctx: 4096, n_ctx_train: 40960 },
  });
  if (!discovered || !metadataOnly) {
    throw new Error("expected model fixtures to map");
  }
  expect(discovered.config).toMatchObject({
    contextWindow: 40960,
    contextTokens: 4096,
    maxTokens: 4096,
  });
  expect(metadataOnly.config).toMatchObject({ contextWindow: 40960, contextTokens: 4096 });
});

it.each([undefined, "loaded", "sleeping"])(
  "reads exact parameter totals for status %s",
  (value) => {
    const model = {
      ...row("example/35b-a3b:Q4_K_M"),
      ...(value ? { status: { value } } : {}),
      meta: { n_params: 35_000_000_000, n_ctx: 8192 },
      parameterCount: 3_000_000_000,
    };
    expect(mapLlamaServerModel(model)?.config.parameterCount).toBe(35_000_000_000);
  },
);

it("ignores invalid totals and never derives size from quantization, context or a name", () => {
  for (const n_params of [
    undefined,
    "8000000000",
    0,
    -1,
    1.5,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    const mapped = mapLlamaServerModel({
      ...row("8B-Q8_0"),
      meta: { n_params, n_ctx_train: 32768 },
      parameterCount: n_params,
    });
    expect(mapped?.config.id).toBe("8B-Q8_0");
    expect(mapped?.config).not.toHaveProperty("parameterCount");
  }
});

it("preserves image and audio input advertised by router rows or runtime properties", () => {
  expect(
    mapLlamaServerModel({
      ...row("router-vision"),
      architecture: { input_modalities: ["text", "image"] },
    })?.config.input,
  ).toEqual(["text", "image"]);
  expect(
    mapLlamaServerModel({
      ...row("router-omni"),
      architecture: { input_modalities: ["text", "image", "audio"] },
    })?.config.input,
  ).toEqual(["text", "image", "audio"]);
  expect(
    mapLlamaServerModel({
      ...row("top-level-audio"),
      input_modalities: ["text", "audio"],
    })?.config.input,
  ).toEqual(["text", "audio"]);
  expect(
    mapLlamaServerModel({
      ...row("capability-audio"),
      capabilities: { audio_input: { supported: true } },
    })?.config.input,
  ).toEqual(["text", "audio"]);
  expect(
    mapLlamaServerModel({
      ...row("modalities-input-audio"),
      modalities: { input: ["text", "audio"] },
    })?.config.input,
  ).toEqual(["text", "audio"]);
  expect(
    mapLlamaServerModel(
      {
        ...row("denied-audio"),
        architecture: { input_modalities: ["text", "audio"] },
        capabilities: { audio_input: { supported: false } },
      },
      { modalities: { audio: true } },
    )?.config.input,
  ).toEqual(["text"]);
  expect(mapProps({ modalities: { vision: true } })?.config.input).toEqual(["text", "image"]);
  expect(mapProps({ modalities: { audio: true } })?.config.input).toEqual(["text", "audio"]);
});

it("uses the tool-call capability for fallback tool descriptions", () => {
  const props = { chat_template_caps: { supports_tools: false, supports_tool_calls: true } };
  expect(mapProps(props)?.config.compat?.supportsTools).toBe(true);
});

it("uses only a template argument that switches a thinking marker, including for tools", () => {
  const branch = "{%- if enable_thinking %}{{- '<think>' }}{%- endif %}";
  const template =
    "{%- set enable_thinking = enable_thinking if enable_thinking is defined else True %}" + branch;
  expect(mapProps({ chat_template: template })?.config.reasoning).toBe(true);
  expect(mapProps({ chat_template: branch })?.config.reasoning).toBe(true);
  for (const props of [
    { chat_template: branch.replace("if enable_thinking", "if ns.enable_thinking") },
    { chat_template: "{% set enable_thinking = true %}" + branch },
    { chat_template: "{# " + branch + " #}{% raw %}" + branch + "{% endraw %}" },
    { chat_template: branch.replace("<think>", "flags") },
    { chat_template: template, chat_template_tool_use: "{{ messages }}" },
  ]) {
    expect(mapProps(props)?.config.reasoning).toBe(false);
  }
  const scalar = mapProps({
    chat_template: template,
    chat_template_caps: { supports_reasoning_effort: true },
  });
  expect(scalar?.config.reasoning).toBe(true);
  expect(scalar?.config.compat?.defaultThinkingLevel).toBeUndefined();
});

it.each([
  ["enable_thinking", true],
  ["enable_thinking if enable_thinking is defined else True", true],
  ["enable_thinking|default(true)", true],
  ["enable_thinking | default(true, false)", true],
  ["enable_thinking | default(true, boolean=false)", true],
  ["enable_thinking | default(default_value=true, boolean=false)", true],
  ["enable_thinking | d(true)", true],
  ["enable_thinking | default(true, boolean=true)", false],
  ["enable_thinking | default(false, true)", true],
  ["enable_thinking or False", true],
  ["enable_thinking and true", true],
  ["enable_thinking is true", true],
  ["enable_thinking or true", false],
  ["enable_thinking and false", false],
  ["enable_thinking|default(true, true)", false],
  ["enable_thinking is defined", false],
  ["enable_thinking | default(none)", true],
  ["enable_thinking | default(none, true)", false],
] as const)("checks whether %s keeps an explicit thinking choice", (expression, switchable) => {
  const branch = "{% if enable_thinking %}{{ '<think>' }}{% endif %}";
  const template = `{% set enable_thinking = ${expression} %}${branch}`;
  for (const props of [
    { chat_template: template },
    { chat_template: branch, chat_template_tool_use: template },
  ]) {
    const config = mapProps(props)?.config;
    expect(config?.reasoning).toBe(switchable);
    expect(config?.compat?.thinkingLevels).toEqual(switchable ? ["off", "low"] : undefined);
  }
});

const indirectSwitch =
  "{%- set enable_thinking = enable_thinking | default(none) -%}" +
  "{%- if enable_thinking is none -%}{%- set effort = reasoning_effort -%}" +
  "{%- elif enable_thinking -%}{%- set effort = reasoning_effort -%}" +
  "{%- else -%}{%- if reasoning_effort -%}{{ raise_exception('conflict') }}{%- endif -%}" +
  "{%- set effort = 'off' -%}{%- endif -%}" +
  "{{- '<think>' -}}{%- if effort == 'off' -%}{{- '</think>' -}}{%- endif -%}";

function effortsFor(
  template: string,
  levels: string[],
  rejected?: string[],
  extra: Record<string, unknown> = {},
) {
  const config = mapProps({
    chat_template: template,
    ...extra,
    chat_template_caps: {
      supports_reasoning_effort: true,
      reasoning_effort_levels: levels,
      ...(rejected ? { reasoning_effort_rejected: rejected } : {}),
    },
  })?.config;
  expect(config?.reasoning).toBe(true);
  expect(config?.compat?.thinkingLevels).toBeUndefined();
  return config?.compat?.supportedReasoningEfforts;
}

it("offers only efforts that the template honors", () => {
  const ignoresAboveHigh =
    "{% set strengths = {'minimal': 1, 'low': 16, 'medium': 64, 'high': 256} %}" +
    "{% if reasoning_effort in strengths %}{{ strengths[reasoning_effort] }}{% endif %}";
  expect(effortsFor(ignoresAboveHigh, ["minimal", "low", "medium", "high"], [])).toEqual([
    "minimal",
    "low",
    "medium",
    "high",
  ]);
  const rejectsOthers = ["minimal", "medium", "max"];
  expect(effortsFor("{{ reasoning_effort }}", ["low", "high", "xhigh"], rejectsOthers)).toEqual([
    "low",
    "high",
    "xhigh",
  ]);
});

it.each([
  ["medium renders like the template default", ["low", "high"], []],
  ["minimal renders like the template default", ["low", "medium", "high"], []],
  ["high is listed only as its alias max", ["low", "medium", "max"], ["minimal"]],
  ["the server does not report rejected efforts", ["low", "high"], undefined],
  ["the server lists no efforts", [], ["low", "medium", "high"]],
  ["the server lists only none", ["none"], ["low", "medium", "high"]],
])("leaves efforts unchanged when %s", (_name, levels, rejected) => {
  expect(effortsFor(indirectSwitch, levels, rejected)).toBeUndefined();
});

it("leaves efforts unchanged when tools use another template", () => {
  const all = ["minimal", "low", "medium", "high"];
  const extra = { chat_template_tool_use: indirectSwitch };
  expect(effortsFor(indirectSwitch, all, [], extra)).toBeUndefined();
});

it.each([
  ["a marker branch", "{% if enable_thinking %}<think>{% endif %}", true],
  ["a value that closes the marker", indirectSwitch, true],
  ["validation only", "{% if enable_thinking is boolean %}{% endif %}<think>", false],
  [
    "a value that is replaced",
    indirectSwitch.replace("{{- '<think>'", "{% set effort = 'low' %}{{- '<think>'"),
    false,
  ],
  [
    "a value also used when on",
    indirectSwitch.replace("elif enable_thinking", "elif tools"),
    false,
  ],
  [
    "a value set after an unrelated condition",
    indirectSwitch.replace("if enable_thinking is none", "if tools"),
    false,
  ],
  ["a value that leaves the marker open", indirectSwitch.replace("'</think>'", "'brief'"), false],
  ["an overwritten choice", "{% set enable_thinking = true %}" + indirectSwitch, false],
  [
    "a value replaced with another",
    indirectSwitch.replace(
      "{{- '<think>'",
      "{% set effort, budget = reasoning_effort, 512 %}{{- '<think>'",
    ),
    false,
  ],
  [
    "a value replaced by a block",
    indirectSwitch.replace("{{- '<think>'", "{% set effort %}low{% endset %}{{- '<think>'"),
    false,
  ],
  [
    "a value hidden by a loop variable",
    indirectSwitch.replace("{{- '<think>'", "{% for effort in efforts %}{% endfor %}{{- '<think>'"),
    false,
  ],
  [
    "a value that closes only past turns",
    indirectSwitch.replace(
      "{%- if effort == 'off'",
      "{% for m in messages %}{%- if effort == 'off'",
    ) + "{% endfor %}<think>",
    false,
  ],
  [
    "a marker branch for past turns",
    "{% for m in messages %}{% if enable_thinking %}<think>{% endif %}{% endfor %}<think>",
    false,
  ],
  ["a listed none without a switch", "<think>{{ reasoning_effort }}", false],
])("offers none only when false disables thinking: %s", (_name, template, disables) => {
  const rejected = ["minimal", "medium"];
  expect(effortsFor(template, ["low", "high"], rejected)).toEqual([
    ...(disables ? ["none"] : []),
    "low",
    "high",
  ]);
  expect(effortsFor(template, ["none", "low", "high"], rejected)).toEqual(["low", "high"]);
});

it("rejects malformed and non-model rows", () => {
  expect(mapLlamaServerModel({ id: " " })).toBeNull();
  expect(mapLlamaServerModel({ id: "model", object: "collection" })).toBeNull();
});

it.each([
  ["https://models.example/proxy/v1/", true],
  ["https://MODELS.example:443/proxy/v1", true],
  ["https://models.example/proxy", false],
  ["https://models.example/proxy/v1?pool=other", false],
  ["https://models.example/proxy/V1", false],
])("keeps discovered facts on the model transport at %s", (baseUrl, matches) => {
  const discovered = mapLlamaServerModel(
    { ...row("local"), meta: { n_params: 596049920 } },
    { chat_template_caps: { supports_tool_calls: true } },
  );
  if (!discovered) {
    throw new Error("expected a discovered model");
  }
  const { parameterCount: _count, compat: _compat, ...configured } = discovered.config;
  const { models } = buildLlamaServerProviderConfig({
    configured: {
      baseUrl: "https://models.example/proxy",
      models: [{ ...configured, baseUrl }],
    },
    discoveredModels: [discovered],
  });
  expect(models).toHaveLength(1);
  expect(models[0]?.baseUrl).toBe(baseUrl);
  expect(models[0]?.parameterCount).toBe(matches ? 596049920 : undefined);
  expect(models[0]?.compat?.supportsTools).toBe(matches ? true : undefined);
});

it("keeps explicit model rows ahead of discovered rows", () => {
  const explicit = {
    id: "model",
    name: "Configured model",
    compat: { toolSchemaProfile: "gemini" },
    reasoning: true,
    input: ["text"] as Array<"text" | "image">,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32768,
    contextTokens: 2048,
    maxTokens: 2048,
  };
  const discovered = mapLlamaServerModel(
    { ...row("model"), context_length: 40960, meta: { n_ctx: 4096 } },
    { chat_template_caps: { supports_reasoning_effort: false } },
  );
  const second = mapLlamaServerModel(row("other"));
  if (!discovered || !second) {
    throw new Error("expected model fixtures to map");
  }

  const provider = buildLlamaServerProviderConfig({
    configured: { baseUrl: "http://localhost:8080/v1", models: [explicit] },
    discoveredModels: [discovered, second],
  });

  expect(provider.models).toHaveLength(2);
  expect(provider.models[0]).toMatchObject(explicit);
  expect(provider.models[1]).toMatchObject({
    id: "other",
    compat: { toolSchemaProfile: "llamacpp" },
  });
  const differentRoute = buildLlamaServerProviderConfig({
    configured: {
      baseUrl: provider.baseUrl,
      models: [{ ...explicit, baseUrl: "http://localhost:9001/v1", compat: undefined }],
    },
    discoveredModels: [discovered],
  });
  expect(differentRoute.models[0]?.compat?.toolSchemaProfile).toBeUndefined();
});

it("carries runtime audio=false denials over stale configured audio while keeping absent properties distinct", () => {
  const staleConfigured = {
    id: "local-audio",
    name: "Local Audio",
    reasoning: false,
    input: ["text", "audio"] as Array<"text" | "image" | "audio">,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8192,
    maxTokens: 2048,
  };
  const denied = mapLlamaServerModel(row("local-audio"), { modalities: { audio: false } });
  const deniedOverListing = mapLlamaServerModel(
    { ...row("local-audio"), input_modalities: ["text", "audio"] },
    { modalities: { audio: false } },
  );
  const silent = mapLlamaServerModel(row("local-audio"), { modalities: { vision: false } });
  if (!denied || !deniedOverListing || !silent) {
    throw new Error("expected llama-server models to map");
  }
  expect(denied.config.input).toEqual(["text"]);
  expect(denied.config.inference).toEqual({ chat: true, audioInput: false });
  expect(deniedOverListing.config.input).toEqual(["text"]);
  expect(deniedOverListing.config.inference).toEqual({ chat: true, audioInput: false });
  expect(silent.config.input).toEqual(["text"]);
  expect(silent.config.inference).toBeUndefined();

  const mergedDenied = buildLlamaServerProviderConfig({
    configured: { baseUrl: "http://localhost:8080/v1", models: [staleConfigured] },
    discoveredModels: [denied],
  });
  expect(mergedDenied.models[0]?.input).toEqual(["text"]);
  expect(mergedDenied.models[0]?.inference).toEqual({ chat: true, audioInput: false });

  const mergedSilent = buildLlamaServerProviderConfig({
    configured: { baseUrl: "http://localhost:8080/v1", models: [staleConfigured] },
    discoveredModels: [silent],
  });
  expect(mergedSilent.models[0]?.input).toEqual(["text", "audio"]);
  expect(mergedSilent.models[0]?.inference).toBeUndefined();

  const differentRoute = buildLlamaServerProviderConfig({
    configured: {
      baseUrl: "http://localhost:8080/v1",
      models: [{ ...staleConfigured, baseUrl: "http://localhost:9001/v1" }],
    },
    discoveredModels: [denied],
  });
  expect(differentRoute.models[0]?.input).toEqual(["text", "audio"]);
  expect(differentRoute.models[0]?.inference).toBeUndefined();
});
