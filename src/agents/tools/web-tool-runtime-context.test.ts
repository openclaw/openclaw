// Web tool runtime-context tests cover late-bound config snapshots and provider selection.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveWebToolRuntimeContext } from "./web-tool-runtime-context.js";

const mocks = vi.hoisted(() => ({
  getActiveRuntimeWebToolsMetadataFromState: vi.fn(),
  getActiveSecretsRuntimeConfigSnapshot: vi.fn(),
}));

vi.mock("../../secrets/runtime-web-tools-state.js", () => ({
  getActiveRuntimeWebToolsMetadataFromState: mocks.getActiveRuntimeWebToolsMetadataFromState,
}));

vi.mock("../../secrets/runtime-state.js", () => ({
  getActiveSecretsRuntimeConfigSnapshot: mocks.getActiveSecretsRuntimeConfigSnapshot,
}));

describe("web tool runtime context", () => {
  beforeEach(() => {
    mocks.getActiveRuntimeWebToolsMetadataFromState.mockReset().mockReturnValue(null);
    mocks.getActiveSecretsRuntimeConfigSnapshot.mockReset().mockReturnValue(null);
  });

  it("selects the configured provider over earlier runtime metadata", () => {
    mocks.getActiveRuntimeWebToolsMetadataFromState.mockReturnValue({
      search: { selectedProvider: "brave", providerSource: "configured", diagnostics: [] },
    });
    mocks.getActiveSecretsRuntimeConfigSnapshot.mockReturnValue({
      config: { tools: { web: { search: { provider: "Exa" } } } },
    });

    const resolved = resolveWebToolRuntimeContext({ kind: "search", lateBindRuntimeConfig: true });

    expect(resolved.providerSelectionId).toBe("exa");
  });

  it("names the auto-detected provider when config selects none", () => {
    const resolved = resolveWebToolRuntimeContext({
      kind: "fetch",
      config: {},
      runtimeMetadata: {
        selectedProvider: "firecrawl",
        providerSource: "auto-detect",
        diagnostics: [],
      },
    });

    expect(resolved.providerSelectionId).toBe("firecrawl");
  });
});
