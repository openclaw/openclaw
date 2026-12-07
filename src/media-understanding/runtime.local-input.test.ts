// Exercise the file API with real cache, filesystem, root policy, and MIME detection.
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { withTestDir } from "../test-helpers/temp-dir.js";
import { describeImageWithModel } from "./image-runtime.js";
import { describeImageFileWithModel, prepareImageDescriptionInput } from "./runtime.js";

vi.mock("./runner.js", async () => {
  return {
    ...(await import("./runner.attachments.js")),
    buildProviderRegistry: vi.fn(() => new Map()),
    runCapability: vi.fn(),
  };
});

vi.mock("./provider-registry.js", () => ({
  buildMediaUnderstandingRegistry: vi.fn(),
  getMediaUnderstandingProvider: vi.fn(),
  normalizeMediaProviderId: vi.fn(),
}));
vi.mock("./image-runtime.js", () => ({ describeImageWithModel: vi.fn() }));
// mock-isolation: The provider has no declared image-compression policy.
vi.mock("../agents/image-compression-policy.js", () => ({
  resolveImageCompressionModelPolicy: async () => ({}),
}));

describe("local image preparation", () => {
  it("keeps the pinned model byte limit through input and provider preparation", async () => {
    await withTestDir({ prefix: "openclaw-image-input-limit-" }, async (base) => {
      const filePath = path.join(base, "image.png");
      const buffer = Buffer.alloc(10 * 1024 * 1024 + 1);
      await fs.writeFile(filePath, buffer);
      const model = { provider: "ollama", model: "vision" };
      const selected = { ...model, capabilities: ["image" as const], maxBytes: buffer.length };
      const cfg = {
        tools: {
          media: {
            image: { maxBytes: 1 },
            models: [{ ...selected, model: "other", maxBytes: 1 }, selected],
          },
        },
      };
      const params = { ...model, filePath, cfg, agentDir: base, prompt: "Describe it" };
      vi.mocked(describeImageWithModel).mockResolvedValue({ text: "description", model: "vision" });

      await expect(describeImageFileWithModel(params)).resolves.toMatchObject({
        text: "description",
      });
      expect(vi.mocked(describeImageWithModel).mock.calls[0]?.[0].buffer.equals(buffer)).toBe(true);
      vi.mocked(describeImageWithModel).mockClear();
      selected.maxBytes -= 1;
      await expect(describeImageFileWithModel(params)).rejects.toThrow("size limit");
      await expect(prepareImageDescriptionInput({ filePath, cfg: {} })).rejects.toThrow("10485760");
      expect(describeImageWithModel).not.toHaveBeenCalled();
    });
  });

  it.skipIf(process.platform === "win32")("keeps rejecting local image symlinks", async () => {
    await withTestDir({ prefix: "openclaw-image-input-roots-" }, async (base) => {
      const allowed = path.join(base, "allowed");
      const outside = path.join(base, "outside.png");
      const filePath = path.join(allowed, "linked.png");
      await fs.mkdir(allowed);
      await fs.writeFile(outside, "outside");
      await fs.symlink(outside, filePath);
      await expect(prepareImageDescriptionInput({ filePath, cfg: {} })).rejects.toThrow();
    });
  });
});
