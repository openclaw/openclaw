import { describe, expect, it, vi } from "vitest";
import { createTestGatewayClient } from "../../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../../test-helpers/gateway-methods.ts";
import { createWikiState, loadWikiResource } from "./wiki.ts";

function createState() {
  const request = vi.fn<(method: string, payload?: unknown) => Promise<unknown>>();
  return {
    state: createWikiState({
      client: createTestGatewayClient(request),
      connected: true,
      selectedAgentId: "main",
    }),
    request,
  };
}

describe("wiki resources", () => {
  it("falls back to config gating for wiki import insights when methods are not advertised", async () => {
    const { state, request } = createState();
    state.configSnapshot = {
      hash: "hash-1",
      config: { plugins: { entries: { "memory-wiki": { enabled: true } } } },
    };
    request.mockResolvedValue({
      sourceType: "chatgpt",
      totalItems: 1,
      totalClusters: 1,
      clusters: [],
    });

    await loadWikiResource(state, "wikiImportInsights");

    expect(request).toHaveBeenCalledWith("wiki.importInsights", { agentId: "main" });
    expect(state).toMatchObject({
      wikiImportInsights: { totalItems: 1, totalClusters: 1 },
    });
  });

  it("skips wiki import insights when memory-wiki is not enabled", async () => {
    const { state, request } = createState();
    state.configSnapshot = {
      hash: "hash-1",
      config: { plugins: {} },
    };
    state.wikiImportInsights = {
      sourceType: "chatgpt",
      totalItems: 1,
      totalClusters: 1,
      truncated: false,
      clusters: [],
    };
    state.resourceReads.wikiImportInsights = { promise: Promise.resolve(), pending: false };

    await loadWikiResource(state, "wikiImportInsights");

    expect(request).not.toHaveBeenCalled();
    expect(state).toMatchObject({
      wikiImportInsights: null,
    });
  });

  it("skips wiki import insights when the gateway does not advertise the method", async () => {
    const { state, request } = createState();
    state.hello = gatewayHelloForMethods(["doctor.memory.status"], []);
    state.configSnapshot = {
      hash: "hash-1",
      config: { plugins: { entries: { "memory-wiki": { enabled: true } } } },
    };
    state.wikiImportInsights = {
      sourceType: "chatgpt",
      totalItems: 1,
      totalClusters: 1,
      truncated: false,
      clusters: [],
    };
    state.resourceReads.wikiImportInsights = { promise: Promise.resolve(), pending: false };

    await loadWikiResource(state, "wikiImportInsights");

    expect(request).not.toHaveBeenCalled();
    expect(state.wikiImportInsights).toBeNull();
    expect(state.resourceReads.wikiImportInsights).toBeUndefined();
    expect(state.resourceReads.wikiImportInsights?.pending ?? false).toBe(false);
  });
});
