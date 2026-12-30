import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  publishNodeSessionPluginTools,
  removeConnectedNodePluginTools,
} from "../gateway/node-plugin-tool-snapshot.js";
import { makeNodeSession } from "../gateway/node-registry.test-helpers.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { createOpenClawCodingToolsInternal } from "./agent-tools.js";
import { createStubTool } from "./test-helpers/agent-tool-stubs.js";

vi.mock("./channel-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./channel-tools.js")>()),
  listChannelAgentTools: () => [createStubTool("channel_echo")],
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => removeConnectedNodePluginTools("assembly-node"));

describe("node tools in coding-tool assembly", () => {
  it.each([true, false])(
    "preserves earlier channel tools when OpenClaw tools are %s",
    (includeOpenClawTools) => {
      const node = makeNodeSession("assembly-node", {
        commands: ["remote.echo"],
        declaredNodePluginTools: [
          {
            pluginId: "remote-demo",
            name: "channel_echo",
            description: "Echo on the node",
            command: "remote.echo",
          },
        ],
      });
      publishNodeSessionPluginTools(node, undefined, []);

      const tools = createOpenClawCodingToolsInternal({
        config: { plugins: { enabled: false }, tools: { toolSearch: false } },
        cwd: tempDirs.make("node-tool-assembly-"),
        senderIsOwner: true,
        toolConstructionPlan: {
          includeBaseCodingTools: false,
          includeShellTools: false,
          includeChannelTools: true,
          includeOpenClawTools,
          includePluginTools: true,
        },
      });

      expect(tools.filter((tool) => tool.name === "channel_echo").map(getPluginToolMeta)).toEqual([
        undefined,
      ]);
      expect(
        tools.filter((tool) => tool.name === "assembly_node_channel_echo").map(getPluginToolMeta),
      ).toEqual([expect.objectContaining({ pluginId: "remote-demo", ownerUnverified: true })]);
    },
  );
});
