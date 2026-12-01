import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, it, vi } from "vitest";
import plugin from "./index.js";

vi.mock("openclaw/plugin-sdk/channel-entry-contract", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/channel-entry-contract")>()),
  loadBundledEntryExportSync: () => {
    throw new Error("An unused stream hook loaded a companion");
  },
}));
// mock-isolation: cold registration must fail if it initializes stream transports.
vi.mock("openclaw/plugin-sdk/provider-stream-family", () => {
  throw new Error("Registering ClawRouter loaded stream transports");
});
// mock-isolation: cold registration must fail if it initializes the shared stream wrappers.
vi.mock("openclaw/plugin-sdk/provider-stream-shared", () => {
  throw new Error("Registering ClawRouter loaded stream wrappers");
});

it("registers the catalog and declines empty stream hooks without loading transports", async () => {
  const provider = await registerSingleProviderPlugin(plugin);
  expect(provider.catalog?.run).toBeTypeOf("function");
  const ctx = { provider: "clawrouter", modelId: "openai/test" };
  expect(
    provider.createStreamFn?.({
      ...ctx,
      model: {
        id: ctx.modelId,
        name: "Test",
        api: "openai-responses",
        provider: ctx.provider,
        baseUrl: "https://clawrouter.invalid",
        input: ["text"],
        reasoning: false,
        contextWindow: 8192,
        maxTokens: 1024,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    }),
  ).toBeUndefined();
  expect(provider.wrapStreamFn?.(ctx)).toBeUndefined();
  expect(provider.wrapSimpleCompletionStreamFn?.(ctx)).toBeUndefined();
});
