// Thread-binding lightweight artifact contract for bundled channel plugins.
//
// Core resolves default thread placement from lightweight `thread-binding-api`
// artifacts before full plugin loading (src/channels/conversation-resolution.ts).
// This shard owns artifact inventory and placement shape; loaded-plugin parity
// lives in plugin-shape.contract.test.ts.
import { beforeAll, describe, expect, it } from "vitest";
import {
  getBundledChannelThreadBindingArtifactAsync,
  listBundledChannelPluginIds,
} from "./test-helpers/bundled-channel-plugin-loader.js";

const DEFAULT_PLACEMENT_PLUGIN_IDS = ["discord", "matrix"] as const;

describe("bundled channel thread-binding artifact parity", () => {
  const artifacts = new Map<
    string,
    NonNullable<Awaited<ReturnType<typeof getBundledChannelThreadBindingArtifactAsync>>>
  >();

  beforeAll(async () => {
    for (const id of listBundledChannelPluginIds()) {
      const artifact = await getBundledChannelThreadBindingArtifactAsync(id);
      if (artifact) {
        artifacts.set(id, artifact);
      }
    }
  });

  it("keeps the artifact table in sync with bundled channels that ship one", () => {
    expect([...artifacts.keys()].toSorted()).toEqual([...DEFAULT_PLACEMENT_PLUGIN_IDS, "telegram"]);
    for (const id of DEFAULT_PLACEMENT_PLUGIN_IDS) {
      expect(["current", "child"]).toContain(artifacts.get(id)?.defaultTopLevelPlacement);
    }
    expect(artifacts.get("telegram")).toMatchObject({
      captureTransportContext: expect.any(Function),
      resolveDeliveryPlacement: expect.any(Function),
    });
  });
});
