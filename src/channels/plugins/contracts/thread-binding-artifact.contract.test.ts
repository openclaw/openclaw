import { beforeAll, describe, expect, it } from "vitest";
import {
  getBundledChannelThreadBindingArtifactAsync,
  listBundledChannelPluginIds,
} from "./test-helpers/bundled-channel-plugin-loader.js";

const DEFAULT_PLACEMENT_PLUGIN_IDS = ["discord", "matrix"] as const;
const CONTEXT_PLACEMENT_PLUGIN_IDS = ["msteams", "telegram"] as const;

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
    expect([...artifacts.keys()].toSorted()).toEqual(
      [...DEFAULT_PLACEMENT_PLUGIN_IDS, ...CONTEXT_PLACEMENT_PLUGIN_IDS, "slack"].toSorted(),
    );
    for (const id of DEFAULT_PLACEMENT_PLUGIN_IDS) {
      expect(["current", "child"]).toContain(artifacts.get(id)?.defaultTopLevelPlacement);
    }
    expect(artifacts.get("slack")).toMatchObject({
      matchesTranscriptTarget: expect.any(Function),
    });
    for (const id of CONTEXT_PLACEMENT_PLUGIN_IDS) {
      expect(artifacts.get(id)).toMatchObject({
        captureTransportContext: expect.any(Function),
        resolveDeliveryPlacement: expect.any(Function),
      });
    }
  });
});
