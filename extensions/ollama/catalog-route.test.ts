import { expectDefined } from "@openclaw/normalization-core";
import { capturePluginRegistration } from "openclaw/plugin-sdk/plugin-test-runtime";
import { beforeEach, expect, it, vi } from "vitest";
import plugin from "./index.js";
import { createModel } from "./model.test-support.js";

const localBaseUrl = "http://127.0.0.1:11434";
const showMock = vi.hoisted(() => vi.fn());
vi.mock("./src/provider-models.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./src/provider-models.js")>()),
  queryOllamaModelShowInfo: showMock,
}));
beforeEach(() => {
  showMock.mockReset();
});
function configuredRefs(ref: string) {
  return { agents: { defaults: { models: { [ref]: {} } } } };
}
function ollamaConfig<T extends object>(provider: T) {
  return { models: { providers: { ollama: provider } } };
}
function augmentCatalog(overrides: Record<string, unknown>) {
  const provider = expectDefined(
    capturePluginRegistration(plugin).providers.find((entry) => entry.id === "ollama"),
    "Ollama provider",
  );
  return provider.augmentModelCatalog?.({ config: {}, env: {}, entries: [], ...overrides });
}
it("keeps exact show metadata on the matching server before probing configured refs", async () => {
  const alternate = "http://localhost:12434";
  const compatible = `${localBaseUrl}/v1`;
  const config = {
    ...configuredRefs("ollama/unrelated"),
    ...ollamaConfig({
      baseUrl: localBaseUrl,
      models: [
        { ...createModel("other", "Other"), baseUrl: alternate },
        { ...createModel("same", "Same"), baseUrl: compatible, api: "openai-completions" },
      ],
    }),
  };
  showMock.mockResolvedValue({ parameterCount: 500_000_000 });
  const rows = await augmentCatalog({
    config,
    entries: [
      { provider: "ollama", id: "other", name: "Other", baseUrl: alternate },
      { provider: "ollama", id: "unrelated", name: "Different host", baseUrl: alternate },
      { provider: "ollama", id: "same", name: "Other variant", baseUrl: alternate },
      { provider: "ollama", id: "same", name: "Same", baseUrl: compatible },
    ],
  });
  expect(showMock.mock.calls).toEqual([[localBaseUrl, "same", {}]]);
  expect(rows).toMatchObject([
    { id: "same", baseUrl: compatible, api: "openai-completions", parameterCount: 500_000_000 },
  ]);
});

it("probes the first incomplete variant per ID in reference then discovery order", async () => {
  const complete = {
    provider: "ollama",
    name: "Native",
    api: "ollama",
    baseUrl: localBaseUrl,
    parameterCount: 70_000_000_000,
    contextWindow: 128_000,
    reasoning: false,
    input: ["text"],
    compat: { supportsTools: false },
  };
  const compatible = {
    provider: "ollama",
    name: "Compatible",
    api: "openai-completions",
    baseUrl: `${localBaseUrl}/v1`,
  };
  showMock.mockResolvedValue({ parameterCount: 500_000_000 });
  const rows = await augmentCatalog({
    config: configuredRefs("ollama/explicit"),
    entries: [
      { ...complete, id: "first-complete" },
      { ...compatible, id: "first-incomplete" },
      { ...complete, id: "first-incomplete" },
      { ...compatible, id: "first-complete" },
      { ...compatible, id: "two-incomplete" },
      { ...complete, id: "two-incomplete", parameterCount: undefined },
      { ...complete, id: "explicit" },
      { ...complete, id: "skipped" },
    ],
  });
  const expected = ["explicit", "first-incomplete", "first-complete", "two-incomplete"];
  expect(showMock.mock.calls).toEqual(expected.map((id) => [localBaseUrl, id, {}]));
  expect(rows).toMatchObject(
    expected.map((id) => {
      const { name, api, baseUrl } = id === "explicit" ? complete : compatible;
      return { id, name, api, baseUrl, parameterCount: 500_000_000 };
    }),
  );
});
