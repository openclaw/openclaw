import fs from "node:fs/promises";
import path from "node:path";
import {
  buildFileEntry,
  listMemoryFiles,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { defaultRuntime } from "openclaw/plugin-sdk/memory-core-host-runtime-cli";
import { registerEmbeddingProvider } from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, it, vi } from "vitest";
import { runMemoryStatus } from "../cli-status.runtime.js";
import { runInMemoryTestBackgroundContext } from "./background-context.test-support.js";
import { createManagerIndexFixture } from "./manager-index.test-support.js";
import {
  inspectMemorySourceState,
  resolveMemorySourceFileEntries,
} from "./manager-source-state.js";

const { closeAllMemorySearchManagers, getMemorySearchManager } = await import("./index.js");
const fixture = createManagerIndexFixture({ getMemorySearchManager, closeAllMemorySearchManagers });
const webp = Buffer.from("524946460c000000574542505650382000000000", "hex");

it.each(["gemini", "clawrouter"])(
  "reports the first %s image against a clean index without starting embeddings",
  async (provider) => {
    registerEmbeddingProvider({
      id: provider,
      transport: "remote",
      ...(provider === "gemini"
        ? { mediaModalities: () => ["image", "audio"] as const }
        : { supportsMultimodalEmbeddings: () => true }),
      create: async () => ({ provider: null }),
    });
    const photo = path.join(fixture.paths.workspace, "photo.jpg");
    const cfg = fixture.createConfig({
      provider,
      model: provider === "gemini" ? "gemini-embedding-2" : "google/gemini-embedding-2",
      fallback: "none",
      extraPaths: [{ path: photo }],
      multimodal: { enabled: true, modalities: ["image"] },
      vectorEnabled: false,
    });
    const manager = await fixture.getFreshManager(cfg, "cli");
    await manager.sync({ reason: "cli" });
    await manager.close();
    const starts = fixture.provider.providerCalls.length;
    await fs.writeFile(photo, Buffer.from("ffd8ffe000104a4649460001", "hex"));
    using report = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    await runMemoryStatus(
      { agent: "main", json: true },
      { runInBackgroundContext: runInMemoryTestBackgroundContext },
    );
    expect(fixture.provider.providerCalls).toHaveLength(starts);
    expect(report).toHaveBeenCalledWith([
      expect.objectContaining({
        status: expect.objectContaining({ files: 1, dirty: true }),
        scan: {
          totalFiles: 2,
          issues: [],
          sources: [{ source: "memory", totalFiles: 2, issues: [] }],
        },
      }),
    ]);
  },
);

it("does not publish pre-index drift in a clean status --index result", async () => {
  fixture.createConfig({ provider: "none", vectorEnabled: false });
  using report = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  await runMemoryStatus(
    { agent: "main", json: true, index: true },
    { runInBackgroundContext: runInMemoryTestBackgroundContext },
  );
  expect(report).toHaveBeenCalledWith([
    expect.objectContaining({
      status: expect.objectContaining({
        dirty: false,
        sourceCounts: [
          {
            source: "memory",
            files: 1,
            chunks: 1,
            chunkBytes: expect.any(Number),
            eligible: 1,
            issues: [],
          },
        ],
      }),
    }),
  ]);
});

it("uses the adapter's preflight list after a successful deep probe without a runtime override", async () => {
  registerEmbeddingProvider({
    id: "local",
    transport: "local",
    mediaModalities: () => ["image"],
    mediaMimeTypes: () => ["image/jpeg"],
    create: async () => ({ provider: null }),
  });
  const photo = path.join(fixture.paths.workspace, "photo.webp");
  const cfg = fixture.createConfig({
    provider: "local",
    model: "local-embed",
    fallback: "none",
    extraPaths: [{ path: photo }],
    multimodal: { enabled: true, modalities: ["image"] },
    vectorEnabled: false,
  });
  const manager = await fixture.getFreshManager(cfg, "cli");
  await manager.sync({ reason: "cli" });
  await manager.close();
  await fs.writeFile(photo, webp);
  using report = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  await runMemoryStatus(
    { agent: "main", json: true, deep: true },
    { runInBackgroundContext: runInMemoryTestBackgroundContext },
  );
  const issues = ["Skipped photo.webp (unsupported media format: image/webp)."];
  expect(report).toHaveBeenCalledWith([
    expect.objectContaining({
      embeddingProbe: expect.objectContaining({ ok: true }),
      status: expect.objectContaining({
        files: 1,
        dirty: false,
        sourceCounts: [expect.objectContaining({ source: "memory", eligible: 1, issues })],
      }),
      scan: { totalFiles: 1, issues, sources: [{ source: "memory", totalFiles: 1, issues }] },
    }),
  ]);
});

it("checks stored media but never infers drift from an unopened sibling", async () => {
  const workspaceDir = fixture.paths.workspace;
  const saved = path.join(workspaceDir, "saved.webp");
  const oversized = path.join(workspaceDir, "oversized.webp");
  const scan = {
    workspaceDir,
    settings: {
      extraPaths: [{ path: saved }, { path: oversized }],
      mediaMimeTypes: ["image/jpeg"],
      multimodal: { enabled: true, modalities: ["image" as const], maxFileBytes: 32 },
    },
    concurrency: 1,
  };
  const runtime = ["image/jpeg", "image/webp"];
  await fs.writeFile(saved, webp);
  const { entries } = await resolveMemorySourceFileEntries({ ...scan, mediaMimeTypes: runtime });
  await fs.writeFile(oversized, Buffer.alloc(33));
  const inspectFile = vi.fn(buildFileEntry);
  const status = (mediaMimeTypes?: string[]) =>
    inspectMemorySourceState({
      ...scan,
      mediaMimeTypes,
      readIndexedRows: async () => entries,
      files: { listFiles: listMemoryFiles, inspectFile },
    });
  const provisional = { eligible: null, issues: [expect.stringContaining("--deep")] };
  await expect(status()).resolves.toMatchObject({ ...provisional, dirty: false });
  expect(inspectFile.mock.calls.map(([file]) => file).toSorted()).toEqual(
    [path.join(fixture.paths.memory, "2026-01-12.md"), saved].toSorted(),
  );
  await expect(status(runtime)).resolves.toMatchObject({ dirty: false, eligible: 2, issues: [] });
  await fs.appendFile(saved, "edit");
  await expect(status()).resolves.toMatchObject({ ...provisional, dirty: true });
  await fs.unlink(saved);
  await expect(status()).resolves.toMatchObject({ ...provisional, dirty: true });
});
