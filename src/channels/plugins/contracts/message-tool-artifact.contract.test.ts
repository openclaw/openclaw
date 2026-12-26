import { beforeAll, describe, expect, it } from "vitest";
import {
  getBundledChannelMessageToolArtifactAsync,
  listBundledChannelPluginIds,
} from "./test-helpers/bundled-channel-plugin-loader.js";

const MESSAGE_TOOL_ARTIFACT_PLUGIN_IDS = ["a2a", "imessage", "slack"] as const;

describe("bundled channel message-tool artifact parity", () => {
  const artifactDescribers = new Map<string, unknown>();

  beforeAll(async () => {
    for (const id of listBundledChannelPluginIds()) {
      const artifact = await getBundledChannelMessageToolArtifactAsync(id);
      if (artifact) {
        artifactDescribers.set(id, artifact.describeMessageTool);
      }
    }
  });

  it("keeps the artifact table in sync with bundled channels that ship one", () => {
    expect([...artifactDescribers.keys()].toSorted()).toEqual([
      ...MESSAGE_TOOL_ARTIFACT_PLUGIN_IDS,
    ]);
    for (const id of MESSAGE_TOOL_ARTIFACT_PLUGIN_IDS) {
      expect(typeof artifactDescribers.get(id)).toBe("function");
    }
  });
});
