import { beforeAll, describe, expect, it } from "vitest";
import {
  getBundledChannelGatewayAuthArtifactAsync,
  listBundledChannelPluginIds,
} from "./test-helpers/bundled-channel-plugin-loader.js";

const GATEWAY_AUTH_ARTIFACT_PLUGIN_IDS = ["mattermost"] as const;

describe("bundled channel gateway-auth artifact parity", () => {
  const artifactResolvers = new Map<string, unknown>();

  beforeAll(async () => {
    for (const id of listBundledChannelPluginIds()) {
      const artifact = await getBundledChannelGatewayAuthArtifactAsync(id);
      if (artifact) {
        artifactResolvers.set(id, artifact.resolveGatewayAuthBypassPaths);
      }
    }
  });

  it("keeps the artifact table in sync with bundled channels that ship one", () => {
    expect([...artifactResolvers.keys()].toSorted()).toEqual([...GATEWAY_AUTH_ARTIFACT_PLUGIN_IDS]);
    for (const id of GATEWAY_AUTH_ARTIFACT_PLUGIN_IDS) {
      expect(typeof artifactResolvers.get(id)).toBe("function");
    }
  });

  it("resolves mattermost bypass paths through core's { cfg } call shape", () => {
    const resolve = artifactResolvers.get("mattermost") as (params: {
      cfg: { channels?: Record<string, unknown> };
    }) => string[];
    const cfg = {
      channels: {
        mattermost: {
          commands: { callbackPath: "/api/channels/mattermost/custom" },
        },
      },
    };

    expect(resolve({ cfg })).toContain("/api/channels/mattermost/custom");
  });
});
