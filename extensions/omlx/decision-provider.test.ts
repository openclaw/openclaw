import {
  decisionResultV2ToV1,
  type DecisionBatchV2,
  type DecisionProviderContextV2,
} from "openclaw/plugin-sdk/decisions";
import { CUSTOM_LOCAL_AUTH_MARKER } from "openclaw/plugin-sdk/provider-auth";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildOmlxDecisionCapabilities } from "./decision-metadata.js";
import { buildOmlxDecisionProvider } from "./decision-provider.js";
import { OMLX_LOCAL_API_KEY } from "./defaults.js";
import plugin from "./index.js";
import providerDiscovery from "./provider-discovery.js";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), release: vi.fn() }));
vi.mock("openclaw/plugin-sdk/provider-http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/provider-http")>()),
  fetchWithProviderHttpGuard: async (request: {
    url: string;
    init: RequestInit;
    signal: AbortSignal;
  }) => {
    return {
      response: await mocks.fetch(request.url, { ...request.init, signal: request.signal }),
      release: mocks.release,
    };
  },
}));

const localBaseUrl = "http://127.0.0.1:8000/v1";

const batch: DecisionBatchV2 = {
  state: { type: "json", value: { report: "The parcel is damaged", count: 2 } },
  questions: {
    damaged: {
      type: "boolean",
      instructions: "Is it damaged?",
      criteria: { true: "Damage reported", false: "Intact" },
    },
    route: {
      type: "choice",
      instructions: "Choose a team",
      criteria: { support: { handles: "damage" }, sales: "New orders" },
    },
    urgency: {
      type: "score",
      instructions: "Rate urgency",
      criteria: ["Routine", "Soon", "Immediate"],
    },
  },
};

function response() {
  return {
    object: "decision",
    model: "clef-flash-4bit",
    answers: [
      { name: "damaged", type: "predicate", probability: 0.95 },
      {
        name: "route",
        type: "choice",
        choice: "support",
        confidence: 0.8,
        probabilities: [
          { value: "sales", probability: 0.2 },
          { value: "support", probability: 0.8 },
        ],
      },
      {
        name: "urgency",
        type: "score",
        score: 1.25,
        confidence: 0.7,
        probabilities: [
          { label: "2", value: 2, probability: 0.3 },
          { label: "0", value: 0, probability: 0.05 },
          { label: "1", value: 1, probability: 0.65 },
        ],
      },
    ],
    usage: { input_tokens: 42, output_tokens: 0 },
  };
}

function context(extra: Partial<DecisionProviderContextV2> = {}): DecisionProviderContextV2 {
  return {
    model: {
      provider: "omlx",
      id: "clef-flash-4bit",
      name: "clef-flash-4bit",
      api: "openai-completions",
      baseUrl: localBaseUrl,
      inference: {
        chat: false,
        decision: buildOmlxDecisionCapabilities({ supportsImage: true }),
      },
    },
    auth: { apiKey: CUSTOM_LOCAL_AUTH_MARKER, mode: "api-key" },
    config: {},
    isAdmissible: () => true,
    signal: new AbortController().signal,
    deadlineMonotonicMs: performance.now() + 30_000,
    ...extra,
  };
}

function evaluate(extra: Partial<DecisionProviderContextV2> = {}, input = batch) {
  return buildOmlxDecisionProvider().evaluate(input, context(extra));
}

async function expectUnavailable(reason: string, extra: Partial<DecisionProviderContextV2> = {}) {
  expect(await evaluate(extra)).toEqual({ status: "unavailable", reason });
}

const requestBody = () => JSON.parse(mocks.fetch.mock.calls[0]![1].body);

function replaceAnswer(index: number, overrides: Record<string, unknown>) {
  const answers = response().answers;
  Object.assign(answers[index]!, overrides);
  return { answers };
}

function reply(overrides: Record<string, unknown> = {}, status = 200) {
  mocks.fetch.mockImplementation(async () =>
    Response.json({ ...response(), ...overrides }, { status }),
  );
}

function expectDispatch(outcome: Awaited<ReturnType<typeof evaluate>>, allowed: boolean) {
  expect(allowed ? outcome.status : outcome).toEqual(
    allowed ? "ok" : { status: "unavailable", reason: "unsupported-input" },
  );
  expect(mocks.fetch).toHaveBeenCalledTimes(allowed ? 1 : 0);
}

beforeEach(() => {
  mocks.fetch.mockReset();
  mocks.release.mockReset();
  reply();
});

afterEach(() => {
  vi.restoreAllMocks();
});

it("registers the oMLX V2 decision provider after the shared provider", () => {
  const calls: string[] = [];
  const decisionProviders: unknown[] = [];
  plugin.register({
    registerEmbeddingProvider: () => {
      calls.push("embedding");
    },
    registerProvider: () => {
      calls.push("provider");
    },
    registerDecisionProvider: (provider: unknown) => {
      calls.push("decision");
      decisionProviders.push(provider);
    },
  } as never);
  expect(calls.indexOf("provider")).toBeGreaterThanOrEqual(0);
  expect(calls.indexOf("decision")).toBeGreaterThan(calls.indexOf("provider"));
  expect(decisionProviders).toContainEqual(
    expect.objectContaining({ id: "omlx", contractVersion: 2 }),
  );
});

it("translates all questions for /v1/decisions and omits Authorization for keyless markers", async () => {
  for (const marker of [CUSTOM_LOCAL_AUTH_MARKER, OMLX_LOCAL_API_KEY]) {
    mocks.fetch.mockClear();
    const outcome = await evaluate({ auth: { apiKey: marker, mode: "api-key" } });
    const probabilities = { sales: 0.2, support: 0.8 };
    expect(outcome).toEqual({
      status: "ok",
      result: {
        model: "clef-flash-4bit",
        answers: {
          damaged: { type: "boolean", probabilityTrue: 0.95 },
          route: { type: "choice", choice: "support", confidence: 0.8, probabilities },
          urgency: {
            type: "score",
            score: 1.25,
            confidence: 0.7,
            probabilities: [0.05, 0.65, 0.3],
          },
        },
        usage: { inputTokens: 42, outputTokens: 0 },
      },
    });
    if (outcome.status === "ok") {
      expect(decisionResultV2ToV1(batch, outcome.result)).toEqual(outcome.result);
    }
    const [url, init] = mocks.fetch.mock.calls[0]!;
    expect(url).toBe(`${localBaseUrl}/decisions`);
    expect(new Headers(init.headers).get("authorization")).toBeNull();
    expect(JSON.parse(init.body)).toEqual({
      model: "clef-flash-4bit",
      input: JSON.stringify({ report: "The parcel is damaged", count: 2 }),
      questions: [
        {
          name: "damaged",
          type: "predicate",
          instructions: "Is it damaged?\nTrue criterion: Damage reported\nFalse criterion: Intact",
        },
        {
          name: "route",
          type: "choice",
          instructions: "Choose a team",
          choices: [
            { value: "support", description: '{"handles":"damage"}' },
            { value: "sales", description: "New orders" },
          ],
        },
        {
          name: "urgency",
          type: "score",
          instructions: "Rate urgency",
          levels: [
            { label: "0", description: "Routine" },
            { label: "1", description: "Soon" },
            { label: "2", description: "Immediate" },
          ],
        },
      ],
    });
  }
});

it("sends Bearer authorization when a real API key is configured", async () => {
  await evaluate({ auth: { apiKey: "synthetic-omlx-key", mode: "api-key" } });
  const [, init] = mocks.fetch.mock.calls[0]!;
  expect(new Headers(init.headers).get("authorization")).toBe("Bearer synthetic-omlx-key");
});

it("supplies non-empty question instructions fallback when instructions are omitted", async () => {
  reply({
    answers: [
      { name: "escalate", type: "predicate", probability: 0.8 },
      {
        name: "route",
        type: "choice",
        choice: "ops",
        confidence: 0.9,
        probabilities: [
          { value: "ops", probability: 0.9 },
          { value: "sales", probability: 0.1 },
        ],
      },
    ],
  });
  const outcome = await evaluate(
    {},
    {
      state: { type: "text", text: "Checkout down" },
      questions: {
        escalate: { type: "boolean" },
        route: { type: "choice", criteria: { ops: "Operations", sales: null } },
      },
    },
  );
  expect(outcome.status).toBe("ok");
  expect(requestBody().questions).toEqual([
    { type: "predicate", name: "escalate", instructions: "escalate" },
    {
      type: "choice",
      name: "route",
      instructions: "route",
      choices: [
        { value: "ops", description: "Operations" },
        { value: "sales", description: "" },
      ],
    },
  ]);
});

it.each(["image/png", "image/jpeg", "image/webp"])("inlines %s evidence", async (mime) => {
  await evaluate(
    {},
    {
      ...batch,
      state: { type: "image", dataUri: `data:${mime};base64,AA==`, text: "inspect this" },
    },
  );
  expect(mocks.fetch).toHaveBeenCalledOnce();
  expect(requestBody().input).toEqual([
    {
      role: "user",
      content: [
        { type: "input_text", text: "inspect this" },
        { type: "input_image", image_url: `data:${mime};base64,AA==` },
      ],
    },
  ]);
});

it("rejects image evidence when the model decision capability is text-only", async () => {
  const outcome = await evaluate(
    {
      model: {
        ...context().model,
        inference: {
          chat: false,
          decision: buildOmlxDecisionCapabilities({ supportsImage: false }),
        },
      },
    },
    {
      ...batch,
      state: { type: "image", dataUri: "data:image/png;base64,AA==" },
    },
  );
  expect(outcome).toEqual({ status: "unavailable", reason: "unsupported-input" });
  expect(mocks.fetch).not.toHaveBeenCalled();
});

it.each([undefined, "auto", "on", "off"] as const)("gates reasoning %s", async (reasoning) => {
  const outcome = await evaluate({ reasoning });
  expectDispatch(outcome, reasoning === undefined || reasoning === "auto");
});

it.each([
  ["boolean", 200, 200],
  ["boolean", 201, 200],
  ["choice", 255, 255],
  ["choice", 256, 255],
  ["score", 10, 10],
  ["score", 11, 10],
] as const)("enforces oMLX %s capacity at %i before HTTP", async (type, count, limit) => {
  const names = Array.from({ length: count }, (_, index) => `option${index}`);
  const questions: DecisionBatchV2["questions"] =
    type === "boolean"
      ? Object.fromEntries(names.map((name) => [name, { type }]))
      : type === "choice"
        ? { route: { type, criteria: Object.fromEntries(names.map((name) => [name, name])) } }
        : { rating: { type, criteria: names } };
  const answers =
    type === "boolean"
      ? names.map((name) => ({ name, type: "predicate", probability: 0.5 }))
      : type === "choice"
        ? [
            {
              name: "route",
              type,
              choice: names[0],
              confidence: 1,
              probabilities: names.map((value, index) => ({
                value,
                probability: index === 0 ? 1 : 0,
              })),
            },
          ]
        : [
            {
              name: "rating",
              type,
              score: 0,
              confidence: 1,
              probabilities: names.map((_, index) => ({
                value: index,
                label: String(index),
                probability: index === 0 ? 1 : 0,
              })),
            },
          ];
  reply({ answers });
  const result = await evaluate({}, { state: { type: "text", text: "Evidence" }, questions });
  expectDispatch(result, count <= limit);
});

it("preserves successful siblings of a per-question refusal", async () => {
  reply({ answers: [{ name: "damaged", type: "refusal" }, ...response().answers.slice(1)] });
  const outcome = await evaluate();
  expect(outcome).toMatchObject({
    status: "ok",
    result: {
      answers: {
        damaged: { type: "error", code: "provider-error", providerCode: "refusal" },
        route: { type: "choice", choice: "support" },
        urgency: { type: "score", score: 1.25 },
      },
    },
  });
});

it.each([
  [400, "unsupported-input"],
  [401, "authentication"],
  [403, "authentication"],
  [413, "unsupported-input"],
  [422, "unsupported-input"],
  [429, "rate-limited"],
  [503, "transport"],
] as const)("maps HTTP %i to %s", async (status, reason) => {
  reply({ detail: "server error" }, status);
  await expectUnavailable(reason);
});

it("rejects non-omlx provider routes before HTTP", async () => {
  await expectUnavailable("unsupported-input", {
    model: { ...context().model, provider: "openai" },
  });
  expect(mocks.fetch).not.toHaveBeenCalled();
});

it.each([
  { answers: [] },
  { usage: { input_tokens: -1, output_tokens: 0 } },
  replaceAnswer(0, { name: "wrong", probability: 0.5 }),
  replaceAnswer(0, { probability: 2 }),
  replaceAnswer(1, {
    probabilities: [
      { value: "support", probability: 0.5 },
      { value: "support", probability: 0.5 },
    ],
  }),
  replaceAnswer(2, {
    score: 1,
    probabilities: [
      { label: "0", value: 1, probability: 0.3 },
      { label: "1", value: 0, probability: 0.4 },
      { label: "2", value: 2, probability: 0.3 },
    ],
  }),
])("rejects malformed answers %#", async (overrides) => {
  reply(overrides);
  await expectUnavailable("invalid-response");
});

it("preserves implicit chat support when augmentModelCatalog adds Decision capabilities", async () => {
  const augmented = await providerDiscovery.augmentModelCatalog({
    config: {},
    env: {},
    entries: [
      {
        provider: "omlx",
        id: "Qwen3-4B-Instruct",
        name: "Qwen3-4B-Instruct",
        input: ["text"],
      },
      {
        provider: "omlx",
        id: "Qwen3.5-VL-4B",
        name: "Qwen3.5-VL-4B",
        input: ["text", "image"],
      },
      {
        provider: "omlx",
        id: "clef-flash-4bit",
        name: "clef-flash-4bit",
        input: ["text"],
        inference: {
          chat: false,
          decision: buildOmlxDecisionCapabilities({ supportsImage: false }),
        },
      },
      {
        provider: "omlx",
        id: "bge-m3",
        name: "bge-m3",
        input: ["text"],
        inference: { chat: false },
      },
      {
        provider: "openai",
        id: "gpt-5",
        name: "gpt-5",
        input: ["text"],
      },
    ],
  });

  expect(augmented).toEqual([
    {
      provider: "omlx",
      id: "Qwen3-4B-Instruct",
      name: "Qwen3-4B-Instruct",
      input: ["text"],
      inference: {
        chat: true,
        decision: buildOmlxDecisionCapabilities({ supportsImage: false }),
      },
    },
    {
      provider: "omlx",
      id: "Qwen3.5-VL-4B",
      name: "Qwen3.5-VL-4B",
      input: ["text", "image"],
      inference: {
        chat: true,
        decision: buildOmlxDecisionCapabilities({ supportsImage: true }),
      },
    },
  ]);
});
