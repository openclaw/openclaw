import fs from "node:fs/promises";
import path from "node:path";
import { registerEmbeddingProvider } from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, it, vi } from "vitest";
import { createManagerIndexFixture } from "./manager-index.test-support.js";

const { closeAllMemorySearchManagers, getMemorySearchManager } = await import("./index.js");
const embeddings = await import("./embeddings.js");
const fixture = createManagerIndexFixture({ getMemorySearchManager, closeAllMemorySearchManagers });
const provider = fixture.provider;

async function openMediaIndex(batchEnabled = false) {
  const id = batchEnabled ? "batch-test" : "local";
  registerEmbeddingProvider({
    id,
    transport: batchEnabled ? "remote" : "local",
    mediaModalities: () => ["image", "audio"],
    create: async () => ({ provider: null }),
  });
  const media = path.join(fixture.paths.workspace, "media");
  await fs.mkdir(media);
  const cfg = fixture.createConfig({
    provider: id,
    batchEnabled,
    model: "local-embed",
    fallback: "none",
    cacheEnabled: false,
    extraPaths: [media],
    multimodal: { enabled: true, allowPartial: false },
  });
  const manager = await fixture.getFreshManager(cfg, "cli", true);
  return { manager, media };
}

it("skips rejected media in a serial strict sync, dropping stale hits and indexing later files", async () => {
  const attempts: string[] = [];
  const create = embeddings.createEmbeddingProvider;
  using factory = vi
    .spyOn(embeddings, "createEmbeddingProvider")
    .mockImplementation(async (options) => {
      const result = await create(options);
      const local = result.provider;
      if (!local) {
        throw new Error("Missing local fixture provider");
      }
      return {
        ...result,
        runtime: { id: "local", inlineIndexConcurrency: 1 },
        provider: {
          ...local,
          embedBatch: async (inputs, callOptions) => {
            const [input] = inputs;
            const part =
              typeof input !== "string" &&
              input?.parts?.find((item) => item.type === "inline-data");
            if (part) {
              const content = Buffer.from(part.data, "base64").toString();
              attempts.push(content);
              if (content === "damaged") {
                throw Object.assign(new Error("Cannot decode image"), {
                  code: "EMBEDDING_INPUT_UNDECODABLE",
                  status: 500,
                });
              }
              if (content === "long audio") {
                throw Object.assign(new Error("Shorten or split the audio clip"), {
                  code: "EMBEDDING_INPUT_TOO_LARGE",
                  status: 500,
                });
              }
            }
            return local.embedBatch(inputs, callOptions);
          },
        },
      };
    });
  const { manager, media } = await openMediaIndex();
  const image = path.join(media, "01.jpg");
  await fs.writeFile(image, "original");
  await manager.sync({ reason: "cli" });
  expect((await manager.search("image")).map((hit) => hit.path)).toContain("media/01.jpg");
  const closes = provider.providerCloseCalls;
  await fs.writeFile(image, "damaged");
  await fs.writeFile(path.join(media, "02.wav"), "long audio");
  await fs.writeFile(path.join(media, "03.png"), "valid");
  await manager.sync({ reason: "cli" });
  expect(attempts).toEqual(["original", "damaged", "long audio", "valid"]);
  expect(provider.providerCloseCalls).toBe(closes);
  expect(await manager.statusAsync()).toMatchObject({
    files: 2,
    chunks: 2,
    provider: "local",
    sourceCounts: [{ source: "memory", eligible: 2 }],
    custom: {
      skippedMediaFiles: [
        "Skipped media/01.jpg: Cannot decode image",
        "Skipped media/02.wav: Shorten or split the audio clip",
      ],
    },
  });
  const images = (await manager.search("image")).map((hit) => hit.path);
  expect(images).toContain("media/03.png");
  expect(images).not.toContain("media/01.jpg");
  await fs.writeFile(image, "repaired");
  await fs.writeFile(path.join(media, "02.wav"), "short");
  await manager.sync({ reason: "cli" });
  const recovered = await manager.statusAsync();
  expect(recovered).toMatchObject({ files: 4, chunks: 4 });
  expect(recovered.custom?.skippedMediaFiles).toBeUndefined();
  expect(factory).toHaveBeenCalledTimes(1);
});

it("does not resubmit a classified media rejection through the inline fallback", async () => {
  const { manager, media } = await openMediaIndex(true);
  await manager.sync({ reason: "cli" });
  await fs.writeFile(path.join(media, "image.jpg"), "damaged");
  provider.providerRuntimeBatchErrors.push(
    Object.assign(new Error("Cannot decode image"), { code: "EMBEDDING_INPUT_UNDECODABLE" }),
  );
  await manager.sync({ reason: "cli" });
  expect(await manager.statusAsync()).toMatchObject({
    files: 1,
    chunks: 1,
    batch: { enabled: true, failures: 0 },
    custom: { skippedMediaFiles: ["Skipped media/image.jpg: Cannot decode image"] },
  });
});

it("distinguishes an all-skipped index from a failed worker", async () => {
  await fs.unlink(path.join(fixture.paths.memory, "2026-01-12.md"));
  const { manager, media } = await openMediaIndex();
  await fs.writeFile(path.join(media, "image.jpg"), "large");
  provider.embedBatchPermanentFailure = new Error("payload too large");
  await manager.sync({ reason: "cli" });
  expect(await manager.statusAsync()).toMatchObject({
    files: 0,
    chunks: 0,
    sourceCounts: [{ source: "memory", eligible: 0 }],
    provider: "local",
    custom: { skippedMediaFiles: ["Skipped media/image.jpg: payload too large"] },
  });
  await fs.writeFile(path.join(media, "image.jpg"), "valid");
  const failure = new Error("Local embedding worker process 413 exited unexpectedly");
  provider.embedBatchPermanentFailure = failure;
  await manager.sync({ reason: "cli" });
  const status = await manager.statusAsync();
  expect(status.lastSyncError).toContain(failure.message);
  expect(status.provider).toBe("none");
  expect(status.custom?.skippedMediaFiles).toBeUndefined();
});
