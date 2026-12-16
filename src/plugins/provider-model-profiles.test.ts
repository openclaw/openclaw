import { beforeEach, expect, it, vi } from "vitest";
import { resolveProviderModelProfilePolicy } from "./provider-model-profiles.js";

const { loadPolicy } = vi.hoisted(() => ({ loadPolicy: vi.fn() }));
vi.mock(import("./provider-policy-surface.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  resolveDirectBundledProviderPolicySurface: loadPolicy,
}));
beforeEach(() => loadPolicy.mockReset());

it("carries the selected runtime owner's hooks without another policy lookup", () => {
  const plugin = {
    id: "openai",
    label: "OpenAI",
    auth: [],
    resolveModelProfileClasses: () => undefined,
  };
  expect(
    resolveProviderModelProfilePolicy({
      provider: "openai",
      runtimeHandle: { provider: "openai", plugin },
    }),
  ).toBe(plugin);
  expect(loadPolicy).not.toHaveBeenCalled();
});

it("loads a missing hook from the selected plugin owner rather than its provider alias", () => {
  const policy = { prepareModelProfileExtraParams: vi.fn() };
  loadPolicy.mockReturnValue(policy);
  expect(
    resolveProviderModelProfilePolicy({
      provider: "openclaw_token_sharing",
      runtimeHandle: {
        provider: "openclaw_token_sharing",
        plugin: { id: "openclaw_token_sharing", pluginId: "openai", label: "OpenAI", auth: [] },
      },
    }),
  ).toBe(policy);
  expect(loadPolicy).toHaveBeenCalledExactlyOnceWith("openai");
});

it("uses the selected provider for lightweight status preparation", () => {
  loadPolicy.mockReturnValue(null);
  expect(resolveProviderModelProfilePolicy({ provider: "openai" })).toBeUndefined();
  expect(loadPolicy).toHaveBeenCalledExactlyOnceWith("openai");
});
