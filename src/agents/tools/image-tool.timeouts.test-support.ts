import { expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import type { MediaUnderstandingProvider } from "../../plugin-sdk/media-understanding.js";
import {
  expectImageToolExecOk,
  firstImageRequest,
  withTempAgentDir,
  withTempWorkspacePng,
} from "./image-tool.fixtures.test-support.js";
import { createRequiredImageTool, replyImageOk } from "./image-tool.test-support.js";

export function registerImageTimeoutTests(
  installFastLocalImageProviderStubs: (...providers: MediaUnderstandingProvider[]) => void,
) {
  it.each([
    ["minimax-cn", "minimax"],
    ["minimax", "minimax-cn"],
  ])("isolates %s image timeouts from %s", async (provider, other) => {
    await withTempWorkspacePng(async ({ workspaceDir, imagePath }) => {
      await withTempAgentDir(async (agentDir) => {
        const describeImage = vi.fn(replyImageOk);
        installFastLocalImageProviderStubs({
          id: "minimax",
          capabilities: ["image"],
          describeImage,
        });
        const cfg: OpenClawConfig = {
          agents: { defaults: { imageModel: { primary: `${provider}/MiniMax-VL-01` } } },
          tools: {
            media: {
              image: { timeoutSeconds: 180 },
              models: [{ provider: other, capabilities: ["image"], timeoutSeconds: 90 }],
            },
          },
        };
        const tool = createRequiredImageTool({ config: cfg, agentDir, workspaceDir });
        await expectImageToolExecOk(tool, imagePath);
        expect(firstImageRequest(describeImage).timeoutMs).toBe(180_000);
      });
    });
  });

  const visionModel = "gemma4:26b-a4b-it-q4_K_M";
  const modelEntry = { model: visionModel, timeoutSeconds: 300 };
  const providerEntry = { timeoutSeconds: 90 };
  it.each([
    ["capability timeout", [], 180_000],
    ["matching model timeout", [modelEntry], 300_000],
    ["provider timeout after a model", [{ model: visionModel }, providerEntry], 90_000],
    ["model timeout after a provider", [providerEntry, modelEntry], 300_000],
  ] as const)("uses %s for provider calls", async (_name, models, expected) => {
    await withTempWorkspacePng(async ({ workspaceDir, imagePath }) => {
      await withTempAgentDir(async (agentDir) => {
        const describeImage = vi.fn(replyImageOk);
        installFastLocalImageProviderStubs({
          id: "ollama",
          capabilities: ["image"],
          describeImage,
        });
        const cfg: OpenClawConfig = {
          agents: { defaults: { imageModel: { primary: `ollama/${visionModel}` } } },
          tools: {
            media: {
              image: { timeoutSeconds: 180 },
              models: models.map((entry) => ({
                ...entry,
                provider: "ollama",
                capabilities: ["image"],
              })),
            },
          },
        };
        const tool = createRequiredImageTool({ config: cfg, agentDir, workspaceDir });
        await expectImageToolExecOk(tool, imagePath);
        expect(firstImageRequest(describeImage).timeoutMs).toBe(expected);
      });
    });
  });
}
