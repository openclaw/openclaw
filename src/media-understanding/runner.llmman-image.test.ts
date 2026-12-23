import "openclaw/plugin-sdk/compiled-subprocess-testing";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { withTempHome } from "openclaw/plugin-sdk/test-env";
import { describe, expect, it, vi } from "vitest";
import { providerSupportsCapability } from "../../packages/media-understanding-common/src/provider-supports.js";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import type { OpenClawConfig } from "../config/types.js";
import type { MediaUnderstandingModelConfig } from "../config/types.tools.js";
import { resolveEffectiveMediaEntryCapabilities } from "./entry-capabilities.js";
import { buildMediaUnderstandingCapabilityRegistry } from "./provider-capability-registry.js";
import {
  buildProviderRegistry,
  createMediaAttachmentCache,
  normalizeMediaAttachments,
  resolveAutoImageModel,
  runCapability,
} from "./runner.js";
import { withAudioFixture, withVideoFixture } from "./runner.test-utils.js";

const VISION_MODEL = "gemma4:12b";
const IMAGE_TEXT = "a picture of text";

function llmmanConfig(params: {
  image: boolean;
  models?: MediaUnderstandingModelConfig[];
}): OpenClawConfig {
  return {
    plugins: { allow: ["llmman"], entries: { llmman: { enabled: true } } },
    models: {
      providers: {
        llmman: {
          baseUrl: "http://127.0.0.1:1/v1",
          apiKey: "llmman-local",
          models: [
            {
              id: VISION_MODEL,
              name: VISION_MODEL,
              reasoning: false,
              input: params.image ? ["text", "image"] : ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 8192,
              maxTokens: 1024,
            },
          ],
        },
      },
    },
    ...(params.models ? { tools: { media: { models: params.models } } } : {}),
  } as OpenClawConfig;
}

async function withImage<T>(
  run: (
    params: Pick<Parameters<typeof runCapability>[0], "ctx" | "media" | "attachments">,
  ) => Promise<T>,
): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "llmman-image-"));
  const file = path.join(dir, "picture.png");
  await fs.writeFile(file, createSolidPngBuffer(16, 16, { r: 20, g: 40, b: 60 }));
  const ctx = { media: [{ path: file, contentType: "image/png" }] };
  const media = normalizeMediaAttachments(ctx);
  const cache = createMediaAttachmentCache(media, {
    localPathRoots: [dir],
    includeDefaultLocalPathRoots: false,
  });
  try {
    return await run({ ctx, media, attachments: cache });
  } finally {
    await cache.cleanup();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function attemptedProviders(result: Awaited<ReturnType<typeof runCapability>>): string[] {
  return result.decision.attachments.flatMap((attachment) =>
    attachment.attempts.map((attempt) => attempt.provider ?? ""),
  );
}

function runImage(cfg: OpenClawConfig, describeImage: ReturnType<typeof describeStub>) {
  return withImage(async (media) =>
    runCapability({
      capability: "image",
      cfg,
      agentDir: os.tmpdir(),
      providerRegistry: buildProviderRegistry({ llmman: { id: "llmman", describeImage } }, cfg),
      ...media,
    }),
  );
}

function describeStub() {
  return vi.fn(async ({ model }: { model: string }) => ({ text: IMAGE_TEXT, model }));
}

const imageOutput = { kind: "image.description", provider: "llmman", model: VISION_MODEL };

// The image cases below describe what origin/main does for a configured llmman provider.
describe("llmman with an image-capable model keeps its image routing", () => {
  it("lists llmman as an image provider", async () => {
    await withTempHome(async () => {
      const provider = buildProviderRegistry(undefined, llmmanConfig({ image: true })).get(
        "llmman",
      );
      expect(providerSupportsCapability(provider, "image")).toBe(true);
      expect(provider?.explicitSelectionOnly?.includes("image") ?? false).toBe(false);
    });
  });

  it("runs an explicit image entry", async () => {
    await withTempHome(async () => {
      const describeImage = describeStub();
      const cfg = llmmanConfig({
        image: true,
        models: [{ provider: "llmman", model: VISION_MODEL, capabilities: ["image"] }],
      });
      const result = await runImage(cfg, describeImage);
      expect(result.decision.outcome).toBe("success");
      expect(result.outputs).toMatchObject([{ ...imageOutput, text: IMAGE_TEXT }]);
      expect(describeImage).toHaveBeenCalledOnce();
    });
  });

  it("runs a shared entry without capabilities for image input", async () => {
    await withTempHome(async () => {
      const describeImage = describeStub();
      const cfg = llmmanConfig({
        image: true,
        models: [{ provider: "llmman", model: VISION_MODEL }],
      });
      expect(
        resolveEffectiveMediaEntryCapabilities({
          entry: { provider: "llmman", model: VISION_MODEL },
          providerRegistry: buildMediaUnderstandingCapabilityRegistry(cfg),
        }),
      ).toEqual(["image"]);
      const result = await runImage(cfg, describeImage);
      expect(result.decision.outcome).toBe("success");
      expect(result.outputs).toMatchObject([{ ...imageOutput, text: IMAGE_TEXT }]);
      expect(describeImage).toHaveBeenCalledOnce();
    });
  });

  it.each([true, false])(
    "never takes a shared entry without capabilities for audio (image model: %s)",
    async (image) => {
      await withTempHome(async () => {
        const cfg = llmmanConfig({ image, models: [{ provider: "llmman", model: VISION_MODEL }] });
        let result: Awaited<ReturnType<typeof runCapability>> | undefined;
        await withAudioFixture("llmman-shared-audio", async (media) => {
          result = await runCapability({
            capability: "audio",
            cfg,
            agentDir: os.tmpdir(),
            providerRegistry: buildProviderRegistry(undefined, cfg),
            ctx: media.ctx,
            media: media.media,
            attachments: media.cache,
          });
        });
        expect(result?.outputs).toEqual([]);
        expect(attemptedProviders(result!)).toEqual([]);
      });
    },
  );

  it("selects llmman for automatic image selection", async () => {
    await withTempHome(async () => {
      const cfg = llmmanConfig({ image: true });
      expect(await resolveAutoImageModel({ cfg })).toEqual({
        provider: "llmman",
        model: VISION_MODEL,
      });
      const describeImage = describeStub();
      const result = await runImage(cfg, describeImage);
      expect(result.decision.outcome).toBe("success");
      expect(result.outputs).toMatchObject([{ ...imageOutput, text: IMAGE_TEXT }]);
    });
  });

  it.each<[string, Pick<MediaUnderstandingModelConfig, "capabilities">, string]>([
    ["an explicit entry", { capabilities: ["video"] }, "failed"],
    ["a shared entry without capabilities", {}, "skipped"],
  ])("never handles video through %s", async (_name, extra, outcome) => {
    await withTempHome(async () => {
      const cfg = llmmanConfig({
        image: true,
        models: [{ provider: "llmman", model: VISION_MODEL, ...extra }],
      });
      let result: Awaited<ReturnType<typeof runCapability>> | undefined;
      await withVideoFixture("llmman-video", async (media) => {
        result = await runCapability({
          capability: "video",
          cfg,
          agentDir: os.tmpdir(),
          providerRegistry: buildProviderRegistry(undefined, cfg),
          ctx: media.ctx,
          media: media.media,
          attachments: media.cache,
        });
      });
      expect(result?.outputs).toEqual([]);
      expect(result?.decision.outcome).toBe(outcome);
    });
  });

  it("does not offer a shared entry for image input when no llmman model takes images", async () => {
    await withTempHome(async () => {
      const cfg = llmmanConfig({
        image: false,
        models: [{ provider: "llmman", model: VISION_MODEL }],
      });
      const result = await withImage(async (media) =>
        runCapability({
          capability: "image",
          cfg,
          agentDir: os.tmpdir(),
          providerRegistry: buildProviderRegistry(undefined, cfg),
          ...media,
        }),
      );
      expect(result.outputs).toEqual([]);
      expect(attemptedProviders(result)).toEqual([]);
    });
  });
});
