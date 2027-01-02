import { json } from "node:stream/consumers";
import type { ProviderPrepareDynamicModelContext } from "openclaw/plugin-sdk/plugin-entry";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { expect, it } from "vitest";
import { llamaCppProviderDiscovery } from "../../provider-discovery.js";
import { modelConfig } from "./external-server.test-support.js";
import { prepareLlamaServerDynamicModel } from "./provider.js";
import { prepareLlamaServerSetup } from "./setup.js";

type RenderRequest = {
  url?: string;
  authorization?: string;
  body: {
    model: string;
    messages: { role: string }[];
    tools?: unknown[];
    reasoning_effort: string;
    chat_template_kwargs?: Record<string, unknown>;
  };
};
type Turn = "chat" | "tools" | "tool result";
type Render = (effort: string, turn: Turn) => string | number;

const QWEN_REPORT = {
  supports_reasoning_effort: true,
  supports_tool_calls: true,
  reasoning_effort_levels: ["low", "high", "xhigh"],
  reasoning_effort_rejected: ["minimal", "medium", "max"],
};

const qwen: Render = (effort) =>
  effort === "none" ? "assistant<think>\n\n</think>\n\n" : `effort ${effort} assistant<think>`;

function readTurn({ messages, tools }: RenderRequest["body"]): Turn {
  return messages.at(-1)?.role === "tool" ? "tool result" : tools ? "tools" : "chat";
}

async function withModel(
  render: Render,
  run: (server: {
    props: Record<string, unknown>;
    rows: Record<string, unknown>[];
    renders: RenderRequest[];
    baseUrl: string;
    efforts: (provider?: Partial<ModelProviderConfig>) => Promise<unknown>;
  }) => Promise<void>,
  caps: Record<string, unknown> = QWEN_REPORT,
) {
  const props: Record<string, unknown> = { chat_template: "template", chat_template_caps: caps };
  const rows: Record<string, unknown>[] = [{ id: "model" }];
  const renders: RenderRequest[] = [];
  await withServer(
    (request, response) => {
      response.setHeader("Content-Type", "application/json");
      if (!request.url?.startsWith("/apply-template")) {
        response.end(JSON.stringify(request.url?.endsWith("/models") ? { data: rows } : props));
        return;
      }
      void json(request).then((value) => {
        const body = value as RenderRequest["body"];
        renders.push({ url: request.url, authorization: request.headers.authorization, body });
        const prompt = render(body.reasoning_effort, readTurn(body));
        response.statusCode = typeof prompt === "number" ? prompt : 200;
        response.end(JSON.stringify(typeof prompt === "number" ? { error: {} } : { prompt }));
      });
    },
    async (baseUrl) => {
      const efforts = async (provider: Partial<ModelProviderConfig> = {}) => {
        const catalog = await llamaCppProviderDiscovery.catalog.run({
          config: { models: { providers: { "llama-cpp": { baseUrl, models: [], ...provider } } } },
          env: {},
          resolveProviderApiKey: () => ({ apiKey: undefined }),
          resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
        });
        if (!catalog || !("provider" in catalog)) {
          throw new Error("Expected a successful llama-server catalog refresh");
        }
        const found = catalog.provider.models.map(({ id, compat }) => [
          id,
          compat?.supportedReasoningEfforts,
        ]);
        return found.length === 1 ? found[0]?.[1] : found;
      };
      await run({ props, rows, renders, baseUrl, efforts });
    },
  );
}

it.each<[string, Render, string[] | undefined]>([
  ["every turn accepts them", qwen, ["none", "low", "high", "xhigh"]],
  [
    "xhigh fails with tools",
    (effort, turn) => (effort === "xhigh" && turn !== "chat" ? 500 : qwen(effort, turn)),
    ["none", "low", "high"],
  ],
  [
    "high fails only without tools",
    (effort, turn) => (effort === "high" && turn === "chat" ? 500 : qwen(effort, turn)),
    undefined,
  ],
  [
    "xhigh fails after a tool result",
    (effort, turn) => (effort === "xhigh" && turn === "tool result" ? 500 : qwen(effort, turn)),
    ["none", "low", "high"],
  ],
  [
    "unknown efforts fail",
    (effort, turn) => (effort === "openclaw-unknown" ? 500 : qwen(effort, turn)),
    ["none", "low", "high", "xhigh"],
  ],
  [
    "tools ignore one effort",
    (effort, turn) =>
      qwen(effort === "high" && turn === "tools" ? "openclaw-unknown" : effort, turn),
    undefined,
  ],
  ["tools accept no effort", (effort, turn) => (turn === "tools" ? 500 : effort), undefined],
  [
    "off closes the marker only without tools",
    (effort, turn) => (effort === "none" && turn !== "chat" ? "<think>" : qwen(effort, turn)),
    ["low", "high", "xhigh"],
  ],
  [
    "off closes the marker only before a tool result",
    (effort, turn) =>
      effort === "none" && turn === "tool result" ? "</think>done<think>" : qwen(effort, turn),
    ["low", "high", "xhigh"],
  ],
  [
    "off fails",
    (effort, turn) => (effort === "none" ? 500 : qwen(effort, turn)),
    ["low", "high", "xhigh"],
  ],
])("offers the efforts that work in every turn when %s", async (_name, render, expected) => {
  await withModel(render, async ({ efforts }) => {
    await expect(efforts()).resolves.toEqual(expected);
  });
});

it.each([
  ["medium is unclassified", ["low", "high"], ["minimal"]],
  ["high is listed only as its alias max", ["low", "medium", "max"], ["minimal"]],
  ["rejected efforts are missing", ["low", "high"], undefined],
  ["no efforts are listed", [], ["minimal", "low", "medium", "high"]],
  ["only none is listed", ["none"], ["minimal", "low", "medium", "high"]],
])("leaves efforts unchanged when %s", async (_name, levels, rejected) => {
  await withModel(qwen, async ({ efforts }) => expect(efforts()).resolves.toBeUndefined(), {
    supports_reasoning_effort: true,
    reasoning_effort_levels: levels,
    reasoning_effort_rejected: rejected,
  });
});

it.each([400, 401, 404, 503])(
  "leaves efforts unchanged when rendering returns %i",
  async (status) => {
    await withModel(
      () => status,
      async ({ efforts }) => expect(efforts()).resolves.toBeUndefined(),
    );
  },
);

it("discards a check that the server stops answering", async () => {
  let state: "ready" | "evicted" | "failing" = "ready";
  let lowRenders = 0;
  const render: Render = (effort, turn) => {
    if (state === "evicted" && effort === "xhigh") {
      return 400;
    }
    const answers = state !== "failing" || (effort === "low" && ++lowRenders <= 3);
    return answers ? qwen(effort, turn) : 500;
  };
  await withModel(render, async ({ efforts, props }) => {
    const verified = await efforts();
    expect(verified).toEqual(["none", "low", "high", "xhigh"]);
    for (const failure of ["evicted", "failing"] as const) {
      state = failure;
      await expect(efforts()).resolves.toEqual(verified);
    }
    props.chat_template = "replaced";
    lowRenders = 0;
    await expect(efforts()).resolves.toBeUndefined();
  });
});

it("renders the requests that a turn sends without loading a model", async () => {
  await withModel(qwen, async ({ efforts, renders }) => {
    await efforts({ headers: { Authorization: "Bearer fixture" } });
    for (const { url, authorization, body } of renders) {
      expect(url).toBe("/apply-template?autoload=false");
      expect(authorization).toBe("Bearer fixture");
      expect(body.model).toBe("model");
      expect(body.chat_template_kwargs).toEqual(
        body.reasoning_effort === "none"
          ? { enable_thinking: false, preserve_thinking: true }
          : undefined,
      );
    }
    expect(new Set(renders.map(({ body }) => readTurn(body)))).toEqual(
      new Set(["chat", "tools", "tool result"]),
    );
  });
});

it("uses the provider API key and carries efforts to an unlisted model", async () => {
  await withModel(qwen, async ({ baseUrl, renders }) => {
    const provider = { baseUrl, apiKey: "sk-fixture", models: [] };
    const model = await prepareLlamaServerDynamicModel({
      config: { models: { providers: { "llama-cpp": provider } } },
      provider: "llama-cpp",
      modelId: "model",
      modelRegistry: {} as ProviderPrepareDynamicModelContext["modelRegistry"],
      providerConfig: provider,
    });
    expect(model?.compat).toMatchObject({
      supportedReasoningEfforts: ["none", "low", "high", "xhigh"],
    });
    expect(new Set(renders.map(({ authorization }) => authorization))).toEqual(
      new Set(["Bearer sk-fixture"]),
    );
  });
});

it("checks only chat turns when the model cannot use tools", async () => {
  await withModel(
    (effort, turn) => (turn === "chat" ? qwen(effort, turn) : 500),
    async ({ efforts }) => expect(efforts()).resolves.toEqual(["none", "low", "high", "xhigh"]),
    { ...QWEN_REPORT, supports_tool_calls: false },
  );
});

it("keeps verified efforts while a model sleeps without waking it", async () => {
  await withModel(qwen, async ({ efforts, props, rows, renders }) => {
    props.is_sleeping = true;
    await expect(efforts()).resolves.toBeUndefined();
    expect(renders).toEqual([]);
    props.is_sleeping = false;
    const verified = await efforts();
    expect(verified).toEqual(["none", "low", "high", "xhigh"]);
    const awake = renders.length;
    rows[0] = { id: "model", status: { value: "sleeping" } };
    await expect(efforts()).resolves.toEqual(verified);
    props.chat_template = "replaced";
    await expect(efforts()).resolves.toBeUndefined();
    expect(renders).toHaveLength(awake);
  });
});

it("does not render models that are not loaded", async () => {
  await withModel(qwen, async ({ efforts, rows, renders }) => {
    rows[0] = { id: "loaded", status: { value: "loaded" } };
    rows[1] = { id: "unloaded", status: { value: "unloaded" } };
    rows[2] = { id: "other", status: { value: "loaded" } };
    await expect(efforts()).resolves.toEqual([
      ["loaded", ["none", "low", "high", "xhigh"]],
      ["unloaded", undefined],
      ["other", ["none", "low", "high", "xhigh"]],
    ]);
    expect(new Set(renders.map(({ body }) => body.model))).toEqual(new Set(["loaded", "other"]));
  });
});

it("fills missing efforts without replacing authored thinking settings", async () => {
  const models = [
    modelConfig({ id: "plain", reasoning: true }),
    modelConfig({ id: "efforts", compat: { supportedReasoningEfforts: ["high"] } }),
    modelConfig({ id: "effort-map", compat: { reasoningEffortMap: { medium: "max" } } }),
    modelConfig({ id: "level-map", thinkingLevelMap: { minimal: "off" } }),
    modelConfig({ id: "switch", compat: { thinkingFormat: "qwen-chat-template" } }),
  ];
  await withModel(qwen, async ({ efforts, rows }) => {
    rows.splice(0, 1, ...models.map(({ id }) => ({ id })));
    await expect(efforts({ models })).resolves.toEqual([
      ["plain", ["none", "low", "high", "xhigh"]],
      ["efforts", ["high"]],
      ["effort-map", undefined],
      ["level-map", undefined],
      ["switch", undefined],
    ]);
  });
});

it("does not verify or save efforts during setup", async () => {
  await withModel(qwen, async ({ baseUrl, renders }) => {
    const setup = await prepareLlamaServerSetup({
      config: { models: { mode: "replace", providers: { "llama-cpp": { baseUrl, models: [] } } } },
      env: {},
      modelRef: "llama-cpp/model",
    });
    const saved = setup?.configPatch?.models?.providers?.["llama-cpp"]?.models;
    expect(saved).toMatchObject([{ id: "model", compat: { supportsReasoningEffort: true } }]);
    expect(JSON.stringify(saved)).not.toContain("supportedReasoningEfforts");
    expect(renders).toEqual([]);
  });
});
