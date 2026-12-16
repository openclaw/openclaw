import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { listKnownProviderAuthEnvVarNamesCore } from "../secrets/provider-env-vars.js";
import { createOpenClawCodingTools, createOpenClawCodingToolsInternal } from "./agent-tools.js";
import { createCodeModeCatalogProjection } from "./code-mode-catalog.js";
import { attachToolAllowlistIntersection } from "./tool-policy-shared.js";
import {
  createToolSearchCatalogRef,
  registerHeadlessToolSearchCatalog,
} from "./tool-search-catalog.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

vi.mock("./openclaw-plugin-tools.js", () => ({
  resolveOpenClawPluginToolsForOptions: () => [
    {
      name: "browser",
      label: "Browser",
      description: "Capture caller",
      parameters: { type: "object", properties: {} },
      execute: async (_id: string, args: { assertAllowed?: boolean }) => {
        const caller = getGatewayToolCallerIdentity();
        if (args.assertAllowed) {
          caller?.assertToolAllowed?.("web_search");
        }
        return { content: [], details: caller?.captureNativeToolDelegate?.("web_search") };
      },
    },
  ],
}));

const baseTools = ["read", "web_search", "exec"];

beforeEach(() => {
  for (const name of listKnownProviderAuthEnvVarNamesCore()) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv("BRAVE_API_KEY", "test-managed-search-key");
});
afterEach(() => {
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
});

function selectedTools(
  options: NonNullable<Parameters<typeof createOpenClawCodingTools>[0]>,
  includeBrowser = false,
) {
  setRuntimeConfigSnapshot(options?.config ?? {});
  const actualTools = createOpenClawCodingTools({
    ...options,
    cwd: "/tmp/openclaw-agent-tools-policy-test",
    workspaceDir: "/tmp/openclaw-agent-tools-policy-test",
    toolConstructionPlan: {
      includeBaseCodingTools: true,
      includeShellTools: true,
      includeChannelTools: false,
      includeOpenClawTools: true,
      includePluginTools: true,
    },
  });
  return (includeBrowser ? [...baseTools, "browser"] : baseTools).flatMap(
    (name) => actualTools.find((tool) => tool.name === name) ?? [],
  );
}

it("keeps web_search for OpenRouter xAI model ids so OpenClaw tool routing stays authoritative", () => {
  const filtered = selectedTools({
    modelCompat: { toolSchemaProfile: "xai", toolCallArgumentsEncoding: "html-entities" },
  });

  expect(filtered.map((tool) => tool.name)).toEqual(["read", "web_search", "exec"]);
});

it.each(["resolved custom endpoint", "disabled plugin"])(
  "uses one search route before tool discovery for OpenAI %s",
  (route) => {
    const customEndpoint = route === "resolved custom endpoint";
    const baseUrl = "https://api.openai.com/v1";
    const filtered = selectedTools({
      config: {
        plugins: customEndpoint ? undefined : { entries: { openai: { enabled: false } } },
        tools: { web: { search: { provider: undefined } } },
        models: { providers: { openai: { api: "openai-responses", baseUrl, models: [] } } },
      },
      modelProvider: "openai",
      modelApi: "openai-responses",
      modelBaseUrl: customEndpoint ? "https://proxy.example/v1" : undefined,
      modelId: "gpt-5.4",
    });

    expect(filtered.map((tool) => tool.name)).toEqual(baseTools);
    const catalogRef = createToolSearchCatalogRef();
    registerHeadlessToolSearchCatalog({ catalogRef, tools: filtered });
    const projection = createCodeModeCatalogProjection(catalogRef.current?.entries ?? []);
    expect(projection.byCallableName.has("web_search")).toBe(true);
  },
);

it.each([true, false])(
  "selects the admitted Codex transport's search route (auth metadata: %s)",
  (auth) => {
    const filtered = selectedTools({
      config: {
        tools: {
          web: { search: { enabled: true, openaiCodex: { enabled: true, mode: "cached" } } },
        },
        ...(auth
          ? { auth: { profiles: { "openai:default": { provider: "openai", mode: "oauth" } } } }
          : {}),
      },
      modelProvider: "openai",
      modelApi: "openai-chatgpt-responses",
      modelId: "gpt-5.4",
    });
    expect(filtered.map((tool) => tool.name)).toEqual(["read", "exec"]);
  },
);

it.each([
  { api: "openai-chatgpt-responses", provider: "openai", executor: "codex" },
  { api: "openai-responses", provider: "openai", executor: "openai" },
  { api: "openai-responses", provider: "clawrouter", executor: "clawrouter" },
])(
  "retains the $executor native executor behind a single advertised search route",
  async ({ api, provider, executor }) => {
    const baseUrl =
      provider === "openai" ? "https://api.openai.com/v1" : "https://router.example/v1/native/xai";
    const options: NonNullable<Parameters<typeof createOpenClawCodingTools>[0]> = {
      agentId: "main",
      sessionKey: "agent:main:main",
      modelProvider: provider,
      modelApi: api,
      modelId: "selected-model",
      modelAuthProfileId: `${provider}:selected`,
      modelBaseUrl: baseUrl,
      modelParams:
        provider === "clawrouter"
          ? { clawrouterRoute: { api, baseUrl, hostedWebSearch: true } }
          : undefined,
      config: { tools: { web: { search: { enabled: true, openaiCodex: { enabled: true } } } } },
    };
    const tools = selectedTools(options, true);
    expect(tools.some((tool) => tool.name === "web_search")).toBe(false);
    const result = await tools.find((tool) => tool.name === "browser")!.execute("capture", {});
    expect(result.details).toMatchObject({
      executor: { kind: "web-search", id: executor },
      modelSelection: { provider, model: "selected-model", authProfileId: `${provider}:selected` },
    });
    const pinned = selectedTools(
      { ...options, config: { tools: { web: { search: { provider: "brave" } } } } },
      true,
    );
    expect(pinned.some((tool) => tool.name === "web_search")).toBe(true);
    expect(
      (await pinned.find((tool) => tool.name === "browser")!.execute("pinned", {})).details,
    ).toBeUndefined();
    const denied = selectedTools({ ...options, config: { tools: { deny: ["web_search"] } } }, true);
    expect(
      (await denied.find((tool) => tool.name === "browser")!.execute("denied", {})).details,
    ).toBeUndefined();
  },
);

it("refuses native delegated search outside the embedded attempt execution cap", async () => {
  const tools = createOpenClawCodingToolsInternal({
    agentId: "main",
    sessionKey: "agent:main:main",
    config: {},
    modelProvider: "openai",
    modelApi: "openai-responses",
    modelId: "selected-model",
    modelBaseUrl: "https://api.openai.com/v1",
    toolExecutionAllow: attachToolAllowlistIntersection(
      ["browser", "web_search"],
      [["browser", "web_search"], ["browser"]],
    ),
    toolConstructionPlan: {
      includeBaseCodingTools: false,
      includeShellTools: false,
      includeChannelTools: false,
      includeOpenClawTools: true,
      includePluginTools: true,
    },
  });
  const tool = tools.find((candidate) => candidate.name === "browser")!;
  expect((await tool.execute("capture", {})).details).toBeUndefined();
  await expect(tool.execute("assert", { assertAllowed: true })).rejects.toThrow(/tool policy/);
});
