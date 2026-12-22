import { expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { createEmptyPluginMetadataSnapshot } from "../../plugins/plugin-metadata-empty.test-support.js";
import { createEmptyPreparedModelRuntimeFixture } from "../embedded-agent-runner/model.fixture.test-support.js";
import { withTempAgentDir } from "./image-tool.fixtures.test-support.js";
import { executeImplicitImageTool } from "./image-tool.test-support.js";

export function registerVisionDefaultTest(openAiPrimaryCfg: OpenClawConfig) {
  it("uses the default model when the catalog lists image input", async () => {
    vi.stubEnv("OPENAI_API_KEY", "openai-test");
    await withTempAgentDir(async (agentDir) => {
      const catalogWith = (input: Array<"text" | "image">) => ({
        entries: [{ provider: "openai", id: "gpt-5.4", name: "gpt-5.4", input }],
        routeVariants: [],
      });
      const execute = (
        input: Array<"text" | "image">,
        failures = 0,
        admitted?: Array<"text" | "image">,
      ) =>
        executeImplicitImageTool(
          {
            config: openAiPrimaryCfg,
            agentDir,
            preparedModelRuntime: {
              ...createEmptyPreparedModelRuntimeFixture({
                agentDir,
                config: openAiPrimaryCfg,
                metadataSnapshot: createEmptyPluginMetadataSnapshot(),
                createStores: () => expect.fail("Image model selection must not acquire stores"),
              }),
              modelCatalog: catalogWith(input),
              ...(admitted
                ? {
                    capturedModelCatalog: {
                      admitted: catalogWith(admitted),
                      published: catalogWith(input),
                    },
                  }
                : {}),
            },
          },
          failures,
        );

      expect((await execute(["text", "image"])).requests).toEqual(["openai/gpt-5.4"]);
      expect((await execute(["text", "image"], 1)).requests).toEqual([
        "openai/gpt-5.4",
        "openai/gpt-5.4-mini",
      ]);
      expect((await execute(["text"])).requests).toEqual(["openai/gpt-5.4-mini"]);
      expect((await execute(["text", "image"], 0, ["text"])).requests).toEqual([
        "openai/gpt-5.4-mini",
      ]);
    });
  });
}
