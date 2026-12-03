import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { capturePluginRegistration } from "../../plugin-sdk/plugin-test-runtime.js";
import {
  getProviderHttpMocks,
  installProviderHttpMockCleanup,
} from "../../plugin-sdk/provider-http-test-mocks.js";

// A model list on a provider is examples. Any id reaches the provider, whose
// error is the answer; no adapter refuses an id because it is missing from a local list.
const UNLISTED_MODEL = "openclaw-unlisted-model-7";
const sentinel = new Error("provider request intercepted");
const { postJsonRequestMock, postMultipartRequestMock, fetchWithTimeoutMock } =
  getProviderHttpMocks();
installProviderHttpMockCleanup();
afterEach(() => vi.unstubAllGlobals());

const extensions = fileURLToPath(new URL("../../../extensions/", import.meta.url));
const fixtures = fs.readdirSync(extensions).flatMap((dir) => {
  const manifestPath = path.join(extensions, dir, "openclaw.plugin.json");
  if (!fs.existsSync(manifestPath)) {
    return [];
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const ids: string[] = manifest.contracts?.videoGenerationProviders ?? [];
  // Comfy runs a configured workflow and has no model id to send.
  return ids.length && dir !== "comfy" ? [{ dir, ids }] : [];
});

it.each(fixtures)("$dir video generation sends an unlisted model id", async ({ dir, ids }) => {
  const requests: string[] = [];
  const record = (...args: unknown[]) => {
    requests.push(
      JSON.stringify(args, (_key, value) => (value instanceof URL ? value.href : value)),
    );
    throw sentinel;
  };
  postJsonRequestMock.mockImplementation(record);
  postMultipartRequestMock.mockImplementation(record);
  fetchWithTimeoutMock.mockImplementation(record);
  vi.stubGlobal("fetch", vi.fn(record));
  // Each bundled plugin entry is selected from its manifest at runtime.
  const { default: plugin } = await import(
    pathToFileURL(path.join(extensions, dir, "index.ts")).href
  );
  const providers = capturePluginRegistration(plugin).videoGenerationProviders.filter((entry) =>
    ids.includes(entry.id),
  );
  expect(providers.length).toBeGreaterThan(0);
  for (const provider of providers) {
    requests.length = 0;
    await expect(
      provider.generateVideo({
        provider: provider.id,
        model: UNLISTED_MODEL,
        prompt: "a lobster on a beach",
        cfg: { models: { providers: { [provider.id]: { apiKey: "test-key", models: [] } } } },
      }),
    ).rejects.toThrow(sentinel.message);
    expect(requests.join("\n")).toContain(UNLISTED_MODEL);
  }
});
