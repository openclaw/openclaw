import fs from "node:fs/promises";
import path from "node:path";
import { Command } from "commander";
import { afterEach, assert, expect, it, vi } from "vitest";
import { registerModelCapabilityCommands } from "../cli/capability-cli/model.js";
import { applyNonInteractiveAuthChoice } from "../commands/onboard-non-interactive/local/auth-choice.js";
import { readConfigFileSnapshot } from "../config/config.js";
import { captureRuntimeConfigAsyncReader } from "../config/io.runtime.js";
import { resetConfigRuntimeState } from "../config/runtime-snapshot.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import { writePersistedInstalledPluginIndex } from "../plugins/installed-plugin-index-store-write.js";
import { loadInstalledPluginIndex } from "../plugins/installed-plugin-index.js";
import { defaultRuntime } from "../runtime.js";
import { withFetchPreconnect } from "../test-utils/fetch-mock.js";
import { unstubGlobalsAndEnvs } from "../test-utils/mock-cleanup.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createNonExitingRuntimeEnv } from "../test-utils/plugin-runtime-env.js";
import { resolveModelAsync } from "./embedded-agent-runner/model.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import { resetModelsJsonReadyCacheForTest } from "./models-config-state.test-support.js";
import { ensureOpenClawModelsJson } from "./models-config.js";
import { loadPersistedPluginModelCatalogsReadOnly } from "./plugin-model-catalog.js";
import { resetPreparedModelCatalogStateForTest } from "./prepared-model-runtime.test-support.js";

const baseUrl = "http://127.0.0.1:8000/v1";
const selected = "vision";
const sibling = "vision-text-v2";
const listed = { input: ["text", "image"], reasoning: true, maxTokens: 2048 };
const saved = {
  id: selected,
  name: "My Vision",
  input: ["text"],
  reasoning: false,
  maxTokens: 777,
};
const readCold = () =>
  captureRuntimeConfigAsyncReader({ skipPluginValidation: true, observe: false })();

function stubHealthyListing() {
  const requests: boolean[] = [];
  vi.stubGlobal(
    "fetch",
    withFetchPreconnect(
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        const method = init?.method ?? (input instanceof Request ? input.method : "GET");
        const isListing = method === "GET" && url === `${baseUrl}/models`;
        requests.push(isListing);
        if (!isListing) {
          throw new Error("Unexpected request outside the oMLX listing fixture");
        }
        return Response.json({
          data: [selected, sibling].map((id) => ({
            id,
            model_type: "vlm",
            input_modalities: ["text", "image"],
            reasoning: true,
            max_model_len: 32_768,
            max_output_tokens: 2048,
          })),
        });
      }),
    ),
  );
  return requests;
}

async function inspect(id: string) {
  using sink = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  const cli = new Command();
  registerModelCapabilityCommands(cli.command("infer"));
  await cli.parseAsync(["infer", "model", "inspect", "--model", `omlx/${id}`, "--json"], {
    from: "user",
  });
  expect(sink).toHaveBeenCalledTimes(1);
  return sink.mock.lastCall?.[0] as ModelCatalogEntry;
}

afterEach(unstubGlobalsAndEnvs);

it.each([
  { name: "no flag", flag: undefined, existing: false },
  { name: "same-route sparse row", flag: undefined, existing: true, sparse: true },
  { name: "different model endpoint", flag: undefined, existing: true, different: true },
  { name: "explicit image", flag: true, existing: false },
  { name: "explicit text", flag: false, existing: false },
  { name: "saved text, reasoning false and limit", flag: undefined, existing: true },
])(
  "keeps healthy oMLX facts after setup: $name",
  async ({ flag, existing, sparse, different }) => {
    await withOpenClawTestState({ applyEnv: true }, async (state) => {
      // Exercise real setup and cold catalog reads without indexing unrelated bundled plugins.
      const bundled = path.join(state.root, "extensions");
      await fs.cp(
        path.resolve(import.meta.dirname, "../../extensions/omlx"),
        path.join(bundled, "omlx"),
        {
          recursive: true,
          filter: (source) => path.basename(source) !== "node_modules",
        },
      );
      vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", bundled);
      vi.stubEnv("OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR", "1");
      vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_SOURCE_OVERLAYS", "1");
      vi.stubEnv("OMLX_API_KEY", undefined);
      const requests = stubHealthyListing();
      const agentDir = state.agentDir("main");
      const differentUrl = "http://127.0.0.1:8001/v1";
      const initial =
        sparse || different
          ? { id: selected, name: selected, ...(different ? { baseUrl: differentUrl } : {}) }
          : saved;
      if (existing) {
        await state.writeConfig({
          models: { providers: { omlx: { baseUrl, models: [initial] } } },
        });
      }
      const baseConfig = existing ? (await readConfigFileSnapshot()).sourceConfig : {};
      const runtime = createNonExitingRuntimeEnv();
      const cfg = await applyNonInteractiveAuthChoice({
        nextConfig: baseConfig,
        baseConfig,
        authChoice: "omlx",
        opts: {
          customModelId: selected,
          ...(flag === undefined ? {} : { customImageInput: flag }),
        },
        runtime,
        target: { agentId: "main", agentDir, workspaceDir: state.workspaceDir },
      });
      expect(runtime.error).not.toHaveBeenCalled();
      const provider = cfg?.models?.providers?.omlx;
      assert(provider);
      expect(provider.baseUrl).toBe(baseUrl);
      const selectedInput = flag === false || existing ? ["text"] : listed.input;
      const flagRows =
        flag === undefined ? [] : [{ id: selected, name: selected, input: selectedInput }];
      expect(provider.models).toEqual(existing ? [initial] : flagRows);
      expect(requests.length).toBeGreaterThan(0);
      const setupRequests = requests.length;

      await state.writeConfig(cfg);
      const original = await fs.readFile(state.configPath);
      const cold = await readCold();
      const index = loadInstalledPluginIndex({ config: cold, env: process.env });
      expect(index.plugins.map((plugin) => plugin.pluginId)).toEqual(["omlx"]);
      await writePersistedInstalledPluginIndex(index, { env: process.env });
      await ensureOpenClawModelsJson(cold, agentDir, { providerDiscoveryProviderIds: ["omlx"] });
      expect(requests.length).toBeGreaterThan(setupRequests);
      const [entry] = loadPersistedPluginModelCatalogsReadOnly(agentDir, ["omlx"]);
      assert(entry?.pluginId === "omlx");
      const catalog = JSON.parse(entry.contents) as { providers: { omlx: ModelProviderConfig } };
      expect(catalog.providers.omlx.baseUrl).toBe(baseUrl);

      await resetPreparedModelCatalogStateForTest();
      resetModelsJsonReadyCacheForTest();
      resetConfigRuntimeState();
      const next = await readCold();
      for (const id of [selected, sibling]) {
        const expected =
          id === sibling || sparse
            ? listed
            : existing
              ? saved
              : { ...listed, input: selectedInput };
        const published = catalog.providers.omlx.models.find((row) => row.id === id);
        const { model, error } = await resolveModelAsync("omlx", id, agentDir, next, {
          agentId: "main",
        });
        expect(error).toBeUndefined();
        const inspected = await inspect(id);
        expect([model?.provider, model?.baseUrl, model?.id]).toEqual([
          "omlx",
          different && id === selected ? differentUrl : baseUrl,
          id,
        ]);
        expect([inspected.provider, inspected.id]).toEqual(["omlx", id]);
        const surfaces = [
          ["published", published],
          ["resolved", model],
        ] as const;
        if (different && id === selected) {
          expect(published?.baseUrl).toBe(differentUrl);
          for (const row of [published, model, inspected]) {
            expect(row?.input ?? []).not.toContain("image");
            expect(row?.reasoning).not.toBe(true);
          }
          for (const row of [published, model]) {
            expect(row?.maxTokens).not.toBe(2048);
          }
          continue;
        }
        for (const [surface, row] of surfaces) {
          const label = `${surface} omlx/${id}`;
          expect.soft(row?.input, `${label} input`).toEqual(expected.input);
          expect.soft(row?.reasoning, `${label} reasoning`).toBe(expected.reasoning);
          expect.soft(row?.maxTokens, `${label} output limit`).toBe(expected.maxTokens);
        }
        expect
          .soft([inspected.input, inspected.reasoning], `inspected omlx/${id}`)
          .toEqual([expected.input, expected.reasoning]);
      }
      expect(requests.every(Boolean)).toBe(true);
      expect((await fs.readFile(state.configPath)).equals(original)).toBe(true);
    });
  },
  120_000,
);
