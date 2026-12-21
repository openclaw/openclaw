import { expect, test, vi } from "vitest";
import type { ToolsEffectiveResult } from "../../packages/gateway-protocol/src/schema/tools-catalog.js";
import { awaitGateBeforeSettlement, withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import * as runtimeFacts from "../agents/prepared-model-runtime.facts.js";
import * as runtimePublication from "../agents/prepared-model-runtime.plugin-lifetime.js";
import { writeConfigFile } from "../config/config.js";
import { resolveRemoteCatalogUrl } from "../model-catalog/remote-config.js";
import {
  captureRemoteModelCatalogStartupSnapshot,
  publishRemoteModelCatalogSnapshot,
  type ActiveRemoteModelCatalog,
} from "../model-catalog/remote-overlay.js";
import { setRemoteModelCatalogOverlaySourcesForTest } from "../model-catalog/remote-overlay.test-support.js";
import { installGatewayTestHooks, rpcReq, startConnectedServerWithClient } from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

function catalog(generatedAt: number): ActiveRemoteModelCatalog {
  return {
    sourceUrl: resolveRemoteCatalogUrl({}),
    revision: String(generatedAt),
    generatedAt,
    providers: {},
    recommendations: {},
    pricing: {},
    upstreamPricing: {},
  };
}

test("tools.effective returns the policy-filtered inventory when the accepted model catalog changes during preparation", async ({
  signal,
}) => {
  await writeConfigFile({
    agents: { defaults: { model: { primary: "openai/inventory-preview-fixture" } } },
    tools: { profile: "full", deny: ["exec"] },
  });
  const { ws, server, envSnapshot } = await startConnectedServerWithClient();
  const before = catalog(100);
  const after = catalog(200);
  const published: (number | undefined)[] = [];
  const prepared: (number | undefined)[] = [];
  const gate = createEnteredGate();
  let hold = false;
  const prepare = runtimeFacts.prepareWorkspaceBuildGroup;
  const publish = runtimePublication.publishPreparedPluginGeneration;
  const buildSpy = vi
    .spyOn(runtimeFacts, "prepareWorkspaceBuildGroup")
    .mockImplementation(async (...args) => {
      const result = await prepare(...args);
      if (args[0][0]?.readOnly) {
        prepared.push(result.pluginGeneration.remoteCatalog?.generatedAt);
        if (hold) {
          hold = false;
          await gate.wait();
        }
      }
      return result;
    });
  const publishSpy = vi
    .spyOn(runtimePublication, "publishPreparedPluginGeneration")
    .mockImplementation((owner, generation) => {
      publish(owner, generation);
      if (owner.input.readOnly) {
        published.push(generation.remoteCatalog?.generatedAt);
      }
    });
  const read = (sessionKey: string) =>
    rpcReq<ToolsEffectiveResult>(ws, "tools.effective", { sessionKey });
  const expectInventory = (response: Awaited<ReturnType<typeof read>>) => {
    expect(response.ok, JSON.stringify(response.error)).toBe(true);
    const tools = response.payload?.groups.flatMap((group) => group.tools.map(({ id }) => id));
    expect(tools).toContain("read");
    expect(tools).not.toContain("exec");
    return tools;
  };
  try {
    const controlKey = "agent:main:catalog-control";
    const overlapKey = "agent:main:catalog-overlap";
    for (const key of [controlKey, overlapKey]) {
      const created = await rpcReq(ws, "sessions.create", { key });
      expect(created.ok, JSON.stringify(created.error)).toBe(true);
    }
    expect(
      publishRemoteModelCatalogSnapshot(before, captureRemoteModelCatalogStartupSnapshot()),
    ).toBe(true);
    const control = expectInventory(await read(controlKey));
    expect(published).toEqual([100]);

    hold = true;
    const pending = read(overlapKey);
    const settled = Promise.allSettled([pending]);
    try {
      await withinTest(
        awaitGateBeforeSettlement(
          gate.entered,
          pending,
          "tools.effective did not start read-only preparation",
        ),
        signal,
      );
      expect(prepared).toEqual([100, 100]);
      expect(publishRemoteModelCatalogSnapshot(after, before)).toBe(true);
    } finally {
      gate.release();
      await settled;
    }
    expect(expectInventory(await pending)).toEqual(control);
    expect(published).toEqual([100, 200]);
  } finally {
    buildSpy.mockRestore();
    publishSpy.mockRestore();
    await runQaGatewayFixture(
      async () => {
        ws.close();
        await server.close();
      },
      () => {
        setRemoteModelCatalogOverlaySourcesForTest();
        envSnapshot.restore();
      },
    );
  }
});
