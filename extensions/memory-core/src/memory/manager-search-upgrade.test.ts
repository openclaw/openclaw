import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  decodeMemoryEmbedding,
  encodeMemoryEmbedding,
  hashText,
  MEMORY_CHUNKING_VERSION,
  normalizeExtraMemoryPathEntries,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { defaultRuntime } from "openclaw/plugin-sdk/memory-core-host-runtime-cli";
import { registerEmbeddingProvider } from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { expect, it, vi } from "vitest";
import { runMemoryIndex } from "../cli-index-search.runtime.js";
import { runMemoryStatus } from "../cli-status.runtime.js";
import { runInMemoryTestBackgroundContext } from "./background-context.test-support.js";
import { keepPublishedCacheDuplicates } from "./manager-cache-retention.test-support.js";
import { createManagerIndexFixture } from "./manager-index.test-support.js";
import {
  MEMORY_INDEX_PROVENANCE_VERSION,
  resolveConfiguredScopeHash,
  type MemoryIndexMeta,
} from "./manager-reindex-state.js";

const { closeAllMemorySearchManagers, getMemorySearchManager } = await import("./index.js");
const embeddings = await import("./embeddings.js");
const fixture = createManagerIndexFixture({ getMemorySearchManager, closeAllMemorySearchManagers });
const provider = fixture.provider;
const createConfig = (model = "mock-embed") =>
  fixture.createConfig({ model, vectorEnabled: false });
const alphaResult = expect.arrayContaining([
  expect.objectContaining({ path: "memory/2026-01-12.md" }),
]);
const versionKeys = ["chunkingVersion", "provenanceVersion"] as const;
const versions = {
  chunkingVersion: MEMORY_CHUNKING_VERSION,
  provenanceVersion: MEMORY_INDEX_PROVENANCE_VERSION,
};
const stableMultimodal = {
  enabled: false,
  modalities: [] as Array<"image" | "audio" | "all">,
  maxFileBytes: 20 * 1024 * 1024,
};
type VersionKey = keyof typeof versions;
async function closeManager(manager: Awaited<ReturnType<typeof fixture.getFreshManager>>) {
  await manager.close();
  await closeAllMemorySearchManagers();
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
}
function withDatabase<T>(dbPath: string, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath);
  try {
    return run(db);
  } finally {
    db.close();
  }
}
function readMeta(db: DatabaseSync): MemoryIndexMeta {
  const value = db
    .prepare("SELECT value FROM memory_index_meta WHERE key = 'memory_index_meta_v1'")
    .get()?.value;
  if (typeof value !== "string") {
    throw new Error("fixture index metadata is missing");
  }
  return JSON.parse(value) as MemoryIndexMeta;
}
function updateMeta(db: DatabaseSync, meta: MemoryIndexMeta) {
  db.prepare("UPDATE memory_index_meta SET value = ? WHERE key = 'memory_index_meta_v1'").run(
    JSON.stringify(meta),
  );
}
function legacyLocaleScopeHash(workspaceDir: string, extraPaths: string[]) {
  const normalizedPaths = normalizeExtraMemoryPathEntries(workspaceDir, extraPaths)
    .map((entry) => {
      const normalizedPath = entry.path.replaceAll("\\", "/");
      return entry.pattern ? { path: normalizedPath, pattern: entry.pattern } : normalizedPath;
    })
    .toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right), "zh-CN"));
  return hashText(
    JSON.stringify({
      extraPaths: normalizedPaths,
      multimodal: { ...stableMultimodal, modalities: [...stableMultimodal.modalities].toSorted() },
    }),
  );
}
async function publishIndex(
  cfg: ReturnType<typeof createConfig>,
  versionKey?: VersionKey,
  offset = -1,
): Promise<string> {
  const manager = await fixture.getFreshManager(cfg);
  await manager.sync({ reason: "test", force: true });
  const dbPath = manager.status().dbPath;
  if (!dbPath) {
    throw new Error("fixture database path is missing");
  }
  await closeManager(manager);
  if (versionKey) {
    withDatabase(dbPath, (db) =>
      updateMeta(db, { ...readMeta(db), [versionKey]: versions[versionKey] + offset }),
    );
  }
  return dbPath;
}
it.each(["unchanged", "endpoint", "sources", "scope"])(
  "rebuilds only an exact predecessor on ordinary search (settings %s)",
  async (change) => {
    const requested = "embedding@desk";
    const settings = { model: requested, cacheEnabled: true, vectorEnabled: false };
    const cfg = fixture.createConfig(settings);
    const create = embeddings.createEmbeddingProvider;
    let upgraded = false;
    const factory = vi
      .spyOn(embeddings, "createEmbeddingProvider")
      .mockImplementation(async (...args) => {
        const result = await create(...args);
        const backend = result.provider;
        if (!backend) {
          return result;
        }
        const model = upgraded ? "embedding-owner" : requested;
        const key = (name: string) => ({
          provider: backend.id,
          baseUrl: upgraded && change === "endpoint" ? "endpoint-b" : "endpoint-a",
          model: name,
        });
        return {
          ...result,
          provider: {
            ...backend,
            model,
            embedBatch: async (...inputs) => {
              const vectors = await backend.embedBatch(...inputs);
              return upgraded ? vectors.map(() => [1, 0, 0, 1]) : vectors;
            },
          },
          runtime: {
            ...result.runtime,
            id: backend.id,
            cacheKeyData: key(model),
            ...(upgraded
              ? { indexRebuildFrom: { model: requested, cacheKeyData: key(requested) } }
              : {}),
          },
        };
      });
    try {
      const dbPath = await publishIndex(cfg);
      const old = withDatabase(dbPath, readMeta);
      expect(old.model).toBe(requested);
      const batches = provider.embedBatchCalls;
      upgraded = true;
      const currentConfig = fixture.createConfig({
        ...settings,
        sources: change === "sources" ? ["memory", "sessions"] : undefined,
        sessionMemory: change === "sources",
        ...(change === "scope" ? { extraPaths: [fixture.paths.memory] } : {}),
      });
      const manager = await fixture.getFreshManager(currentConfig, "default");
      const hits = await manager.search("alpha");
      if (change !== "unchanged") {
        expect(manager.status().custom?.indexIdentity).toMatchObject({
          status: "mismatched",
          owner: "configuration",
          code: "model",
        });
        expect(hits).toEqual([]);
        expect(provider.embedBatchCalls).toBe(batches);
        expect(withDatabase(dbPath, readMeta)).toEqual(old);
        await closeManager(manager);
        return;
      }
      expect(hits).toEqual(alphaResult);
      expect(provider.embedBatchCalls).toBe(batches + 1);
      expect(manager.status().custom?.indexIdentity).toEqual({ status: "valid" });
      await closeManager(manager);
      const current = withDatabase(dbPath, readMeta);
      expect(current.model).toBe("embedding-owner");
      expect(current.providerKey).not.toBe(old.providerKey);
      const chunks = withDatabase(dbPath, (db) =>
        db.prepare("SELECT embedding FROM memory_index_chunks").all(),
      );
      expect(chunks.length).toBeGreaterThan(0);
      for (const chunk of chunks) {
        if (!(chunk.embedding instanceof Uint8Array)) {
          throw new Error("missing embedding");
        }
        expect(decodeMemoryEmbedding(chunk.embedding)).toEqual([1, 0, 0, 1]);
      }
      const reopened = await fixture.getFreshManager(cfg, "default");
      expect(await reopened.search("alpha")).toEqual(alphaResult);
      expect(provider.embedBatchCalls).toBe(batches + 1);
      await closeManager(reopened);
    } finally {
      factory.mockRestore();
    }
  },
);

it.each([256, 384])(
  "rebuilds a previously ignored %i-wide setting before the first query",
  async (width) => {
    const cfg = fixture.createConfig({
      outputDimensionality: width,
      cacheEnabled: true,
      vectorEnabled: false,
    });
    let declared: number | undefined;
    const create = embeddings.createEmbeddingProvider;
    const factory = vi
      .spyOn(embeddings, "createEmbeddingProvider")
      .mockImplementation(async (...args) => {
        const result = await create(...args);
        const backend = result.provider;
        if (!backend) {
          throw new Error("missing embedding fixture");
        }
        const vector = Array.from({ length: declared ?? 1024 }, (_, i) => Number(i === 0));
        return {
          ...result,
          provider: {
            ...backend,
            dimensions: declared,
            embed: async () => vector,
            embedBatch: async (...input) => (await backend.embedBatch(...input)).map(() => vector),
          },
          runtime: {
            id: backend.id,
            cacheKeyData: { provider: backend.id, model: backend.model, dimensions: width },
          },
        };
      });
    try {
      const dbPath = await publishIndex(cfg);
      const snapshot = () =>
        withDatabase(dbPath, (db) => ({
          meta: readMeta(db),
          cached: db.prepare("SELECT dims FROM memory_embedding_cache").all(),
        }));
      // Successful publication can retire duplicate cache rows. Seed a surviving
      // entry with the original provider key to exercise both reuse paths.
      withDatabase(dbPath, (db) => {
        const meta = readMeta(db);
        if (!meta.providerKey) {
          throw new Error("fixture provider key is missing");
        }
        db.prepare(`INSERT OR REPLACE INTO memory_embedding_cache
          (provider, model, provider_key, hash, embedding, dims, updated_at)
          SELECT ?, ?, ?, hash, embedding, 1024, 1 FROM memory_index_chunks`).run(
          meta.provider,
          meta.model,
          meta.providerKey,
        );
      });
      const old = snapshot();
      expect(old.meta.vectorDims).toBe(1024);
      expect(old.cached).toEqual([{ dims: 1024 }]);
      const batches = provider.embedBatchCalls;
      declared = width;
      const manager = await fixture.getFreshManager(cfg, "default");
      expect(await manager.search("alpha")).toEqual(alphaResult);
      expect(provider.embedBatchCalls).toBe(batches + 1);
      expect(snapshot()).toMatchObject({
        meta: { vectorDims: width, providerKey: old.meta.providerKey },
      });
      expect(manager.status().custom?.indexIdentity).toEqual({ status: "valid" });
      await closeManager(manager);
      const reopened = await fixture.getFreshManager(cfg, "default");
      expect(await reopened.search("alpha")).toEqual(alphaResult);
      expect(provider.embedBatchCalls).toBe(batches + 1);
    } finally {
      factory.mockRestore();
    }
  },
);

it("rebuilds unchanged version 6 content on the first default search", async () => {
  const cfg = createConfig();
  const dbPath = await publishIndex(cfg, "chunkingVersion", 6 - MEMORY_CHUNKING_VERSION);
  const manager = await fixture.getFreshManager(cfg, "default");
  expect(withDatabase(dbPath, readMeta).chunkingVersion).toBe(6);
  expect(await manager.search("alpha", { lexicalOnly: true })).toEqual(alphaResult);
  expect(manager.status().custom?.indexIdentity).toEqual({ status: "valid" });
  expect(withDatabase(dbPath, readMeta).chunkingVersion).toBe(MEMORY_CHUNKING_VERSION);
  await closeManager(manager);
  const publication = () =>
    withDatabase(dbPath, (db) => ({
      meta: readMeta(db),
      revision: db.prepare("SELECT revision FROM memory_index_state WHERE id = 1").get(),
    }));
  const rebuilt = publication();
  const embedded = provider.embedBatchCalls;
  const reopened = await fixture.getFreshManager(cfg, "default");
  await reopened.sync({ reason: "watch" });
  expect(await reopened.search("alpha", { lexicalOnly: true })).not.toEqual([]);
  expect(provider.embedBatchCalls).toBe(embedded);
  expect(publication()).toEqual(rebuilt);
});

it("keeps status inspection read-only during a version 6 upgrade", async () => {
  const cfg = createConfig();
  const dbPath = await publishIndex(cfg, "chunkingVersion", 6 - MEMORY_CHUNKING_VERSION);
  const manager = await fixture.getFreshManager(cfg, "status");
  expect(manager.status().custom?.indexIdentity).toMatchObject({
    status: "mismatched",
    code: "chunking_version",
    owner: "openclaw",
  });
  expect(withDatabase(dbPath, readMeta).chunkingVersion).toBe(6);
});

it("rebuilds a persisted v2026.11.5 CJK scope hash on normal search", async () => {
  const extraPaths = ["notes/备", "notes/阿"];
  const cfg = fixture.createConfig({
    extraPaths,
    multimodal: stableMultimodal,
    vectorEnabled: false,
  });
  const dbPath = await publishIndex(cfg);
  const persistedLegacyHash = legacyLocaleScopeHash(fixture.paths.workspace, extraPaths);
  const configuredHash = resolveConfiguredScopeHash({
    workspaceDir: fixture.paths.workspace,
    extraPaths,
    multimodal: stableMultimodal,
  });
  expect(persistedLegacyHash).not.toBe(configuredHash);
  withDatabase(dbPath, (db) => updateMeta(db, { ...readMeta(db), scopeHash: persistedLegacyHash }));
  const previousChunkCount = withDatabase(
    dbPath,
    (db) => db.prepare("SELECT count(*) AS count FROM memory_index_chunks").get()?.count,
  );

  const manager = await fixture.getFreshManager(cfg, "default");
  expect(await manager.search("alpha", { lexicalOnly: true })).toEqual(alphaResult);
  await vi.waitFor(() => expect(withDatabase(dbPath, readMeta).scopeHash).toBe(configuredHash), {
    timeout: 30_000,
    interval: 50,
  });
  expect(await manager.search("alpha", { lexicalOnly: true })).toEqual(alphaResult);
  expect(manager.status().custom?.indexIdentity).toEqual({ status: "valid" });
  expect(
    withDatabase(
      dbPath,
      (db) => db.prepare("SELECT count(*) AS count FROM memory_index_chunks").get()?.count,
    ),
  ).toBe(previousChunkCount);
  await closeManager(manager);

  const reopened = await fixture.getFreshManager(cfg, "default");
  expect(await reopened.search("alpha", { lexicalOnly: true })).toEqual(alphaResult);
  expect(reopened.status().custom?.indexIdentity).toEqual({ status: "valid" });
  await closeManager(reopened);
});

it.each([
  ["formats only", { mimeTypes: ["image/jpeg"] }, ["media/photo.jpg"], false],
  ["reuse only", { preservesTextEmbeddings: true }, ["media/diagram.png"], true],
  ["empty formats", { mimeTypes: [] }, [], false],
  ["explicit false", { preservesTextEmbeddings: false }, ["media/diagram.png"], false],
  ["non-boolean guarantee", { preservesTextEmbeddings: "true" }, ["media/diagram.png"], false],
] as const)(
  "applies independent runtime media declarations: %s",
  async (_label, inlineMedia, files, reuse) => {
    registerEmbeddingProvider({
      id: "gemini",
      mediaModalities: () => ["image"],
      mediaMimeTypes: () => ["image/png"],
      create: async () => ({ provider: null }),
    });
    const media = path.join(fixture.paths.workspace, "media");
    await fs.mkdir(media);
    await fs.writeFile(path.join(media, "diagram.png"), "png");
    await fs.writeFile(path.join(media, "photo.jpg"), "jpg");
    const config = (enabled: boolean) =>
      fixture.createConfig({
        provider: "gemini",
        model: "both",
        cacheEnabled: false,
        fallback: "none",
        extraPaths: [media],
        multimodal: { enabled, modalities: ["image"] },
      });
    const dbPath = await publishIndex(config(false));
    const note = "memory/2026-01-12.md";
    withDatabase(dbPath, (db) => {
      expect(
        db.prepare("UPDATE memory_index_chunks SET updated_at = 17 WHERE path = ?").run(note)
          .changes,
      ).toBe(1);
    });
    const create = embeddings.createEmbeddingProvider;
    using factory = vi
      .spyOn(embeddings, "createEmbeddingProvider")
      .mockImplementation(async (options) => {
        const result = await create(options);
        if (result.runtime) {
          Object.assign(result.runtime, { inlineMedia });
        }
        return result;
      });
    const manager = await fixture.getFreshManager(config(true), "default");
    await manager.sync({ reason: "cli" });
    await closeManager(manager);
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ mediaModalities: ["image"] }));
    const rows = withDatabase(dbPath, (db) =>
      db.prepare("SELECT path, updated_at FROM memory_index_chunks ORDER BY path").all(),
    );
    expect(rows.map((row) => row.path)).toEqual([...files, note]);
    expect(rows.at(-1)?.updated_at === 17).toBe(reuse);
  },
);

const mediaUpgradeCases = [
  { mode: "enable" },
  { mode: "force" },
  { mode: "change paths" },
  { mode: "interrupt" },
  { mode: "media folder", pattern: "**/*.{png,wav}" },
  { mode: "append audio", pattern: "**/*.wav" },
  { mode: "skip", pattern: "**/*.{png,wav}" },
  { mode: "image only", pattern: "**/*.{png,jpg,wav,mp3}" },
  { mode: "explicit Markdown", pattern: "**/*.png", rebuild: true },
  { mode: "mixed Markdown", pattern: "**/*.{png,wav,md}", rebuild: true },
  { mode: "unknown suffix", pattern: "**/*.{png,wav,unknown}", rebuild: true },
];

it.each(mediaUpgradeCases)(
  "reuses text only for additive media indexing: $mode",
  async ({ mode, pattern, rebuild }) => {
    const media = path.join(fixture.paths.workspace, "media");
    await fs.mkdir(media);
    await fs.writeFile(path.join(media, "diagram.png"), "png");
    await fs.writeFile(path.join(media, "meeting.wav"), "wav");
    await fs.writeFile(path.join(media, "unsupported.webp"), "webp");
    const explicit = mode === "explicit Markdown";
    const notePath = path.join(fixture.paths.workspace, "new.md");
    if (explicit) {
      await fs.writeFile(notePath, "New Markdown note");
    }
    const skipped = mode === "skip";
    let supportsMedia = !skipped;
    registerEmbeddingProvider({
      id: "gemini",
      mediaModalities: () => (supportsMedia ? ["image", "audio"] : []),
      mediaMimeTypes: () => ["image/png", "audio/wav", "audio/x-wav"],
      create: async () => ({ provider: null }),
    });
    const folder = pattern !== undefined;
    const imageOnly = mode === "image only";
    if (folder) {
      await fixture.seedSessionTranscript({
        sessionId: "media-upgrade",
        messages: [
          {
            role: "user",
            timestamp: 1,
            content: "Existing conversation about beta.",
            senderIsOwner: true,
          },
        ],
      });
    }
    const reports = { path: path.join(fixture.paths.workspace, "reports"), pattern: "*.md" };
    const existing = mode === "append audio" ? [{ path: media, pattern: "**/*.png" }] : [];
    const config = (enabled: boolean) =>
      fixture.createConfig({
        provider: "gemini",
        model: "both",
        cacheEnabled: false,
        fallback: "none",
        ...(folder ? { sources: ["memory", "sessions"], sessionMemory: true } : {}),
        extraPaths: folder
          ? [
              reports,
              ...existing,
              ...(enabled ? [{ path: explicit ? notePath : media, pattern }] : []),
            ]
          : !enabled && mode === "change paths"
            ? []
            : [media],
        multimodal: {
          enabled,
          allowPartial: skipped,
          modalities: imageOnly ? ["image"] : undefined,
        },
      });
    const dbPath = await publishIndex(config(skipped));
    supportsMedia = true;
    const note = "memory/2026-01-12.md";
    const before = withDatabase(dbPath, (db) => {
      db.prepare("UPDATE memory_index_chunks SET updated_at = 17 WHERE path = ?").run(note);
      if (folder) {
        expect(
          db
            .prepare("UPDATE memory_index_chunks SET updated_at = 23 WHERE source = 'sessions'")
            .run().changes,
        ).toBeGreaterThan(0);
      }
      return readMeta(db);
    });
    const create = embeddings.createEmbeddingProvider;
    const spy = vi
      .spyOn(embeddings, "createEmbeddingProvider")
      .mockImplementation(async (options) => {
        const result = await create(options);
        if (result.runtime && options.mediaModalities?.length) {
          result.runtime.inlineMedia = {
            mimeTypes: ["image/png", "audio/wav", "audio/x-wav"],
            preservesTextEmbeddings: true,
          };
        }
        return result;
      });
    try {
      const textCalls = provider.embedBatchCalls;
      const cfg = config(true);
      const manager = await fixture.getFreshManager(cfg, "default");
      if (mode === "interrupt") {
        provider.beforeEmbedBatch = async () => {
          throw new Error("interrupted media indexing");
        };
        try {
          await expect(manager.sync({ reason: "cli" })).rejects.toThrow(
            "interrupted media indexing",
          );
        } finally {
          provider.beforeEmbedBatch = null;
          await closeManager(manager);
        }
        const retry = await fixture.getFreshManager(cfg, "default");
        await retry.sync({ reason: "cli" });
        await closeManager(retry);
        const recovered = withDatabase(dbPath, (db) =>
          db.prepare("SELECT path, updated_at FROM memory_index_chunks ORDER BY path").all(),
        );
        expect(recovered.map((row) => row.path)).toEqual([
          "media/diagram.png",
          "media/meeting.wav",
          note,
        ]);
        expect(recovered.at(-1)?.updated_at).toBe(17);
        const disabled = await fixture.getFreshManager(config(false), "default");
        await disabled.sync({ reason: "cli" });
        await closeManager(disabled);
        expect(
          withDatabase(dbPath, (db) => db.prepare("SELECT path FROM memory_index_chunks").all()),
        ).toEqual([{ path: note }]);
        return;
      }
      if (folder) {
        // Search serves in-scope results while the new scope publishes in the background.
        expect(await manager.search("alpha")).toEqual(alphaResult);
        const expectedPaths = [
          ...(explicit ? [] : ["media/diagram.png", ...(imageOnly ? [] : ["media/meeting.wav"])]),
          note,
          ...(explicit ? ["new.md"] : []),
        ];
        await vi.waitFor(
          () => {
            expect(withDatabase(dbPath, readMeta).scopeHash).not.toBe(before.scopeHash);
            const paths = withDatabase(dbPath, (db) =>
              db
                .prepare(
                  "SELECT path FROM memory_index_chunks WHERE source = 'memory' ORDER BY path",
                )
                .all(),
            );
            expect(paths.map((row) => row.path)).toEqual(expectedPaths);
          },
          { timeout: 30_000, interval: 50 },
        );
        expect(await manager.search("alpha")).toEqual(alphaResult);
        expect((await manager.statusAsync()).custom?.indexIdentity).toEqual({ status: "valid" });
        await closeManager(manager);
        const rows = withDatabase(dbPath, (db) =>
          db
            .prepare("SELECT path, source, updated_at FROM memory_index_chunks ORDER BY path")
            .all(),
        );
        expect(rows.filter((row) => row.source === "memory").map((row) => row.path)).toEqual(
          expectedPaths,
        );
        if (rebuild) {
          expect(rows.find((row) => row.path === note)?.updated_at).toBeGreaterThan(17);
          expect(rows.find((row) => row.source === "sessions")?.updated_at).toBeGreaterThan(23);
          return;
        }
        expect(
          rows.filter((row) => row.source === "sessions").map((row) => row.updated_at),
        ).toEqual([23]);
        expect(rows.find((row) => row.path === note)?.updated_at).toBe(17);
        expect(provider.embedBatchCalls).toBe(textCalls);
        return;
      }
      await manager.sync({ reason: "cli", force: mode === "force" });
      await closeManager(manager);
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ mediaModalities: ["image", "audio"] }),
      );
      const after = withDatabase(dbPath, (db) => ({
        meta: readMeta(db),
        rows: db.prepare("SELECT path, updated_at FROM memory_index_chunks ORDER BY path").all(),
      }));
      expect(after.rows.map((row) => row.path)).toEqual([
        "media/diagram.png",
        "media/meeting.wav",
        note,
      ]);
      expect(after.rows.at(-1)?.updated_at === 17).toBe(mode === "enable");
      expect(after.meta.scopeHash).not.toBe(before.scopeHash);
      expect(after.meta.providerKey).toBe(before.providerKey);
      if (mode === "enable") {
        expect(provider.embedBatchCalls).toBe(textCalls);
        const host = { runInBackgroundContext: runInMemoryTestBackgroundContext };
        using log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
        using report = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
        for (const deep of [false, true]) {
          spy.mockClear();
          await runMemoryStatus({ agent: "main", json: true, deep }, host);
          expect(report).toHaveBeenLastCalledWith([
            expect.objectContaining({
              status: expect.objectContaining({ files: 3, dirty: false }),
              scan: expect.objectContaining({
                totalFiles: deep ? 3 : null,
                issues: deep
                  ? ["Skipped media/unsupported.webp (unsupported media format: image/webp)."]
                  : [expect.stringContaining("--deep")],
              }),
            }),
          ]);
          if (!deep) {
            expect(spy).not.toHaveBeenCalled();
          }
        }
        await runMemoryIndex({ agent: "main" }, host);
        expect(log).toHaveBeenCalledWith(expect.stringContaining("3 files indexed."));
        expect(log).toHaveBeenCalledWith(expect.stringContaining("media/unsupported.webp"));
        expect(log).toHaveBeenCalledWith(expect.stringContaining("image/webp"));
        const reopened = await fixture.getFreshManager(cfg, "default");
        expect(await reopened.search("alpha")).toEqual(alphaResult);
        await closeManager(reopened);
        expect(provider.embedBatchCalls).toBe(textCalls);
      }
    } finally {
      spy.mockRestore();
    }
  },
);

it("retains a partial-mode text index when a local runtime declines media", async () => {
  const { createEmbeddingProvider } = await vi.importActual<typeof embeddings>("./embeddings.js");
  const createText = embeddings.createEmbeddingProvider;
  let upgraded = false;
  registerEmbeddingProvider({
    id: "local",
    transport: "local",
    mediaModalities: () => (upgraded ? ["image", "audio"] : []),
    create: async (options) => {
      if (options.mediaModalities?.length) {
        throw Object.assign(new Error("unsupported build"), {
          code: "UNSUPPORTED_EMBEDDING_MEDIA",
        });
      }
      return createText({ ...options, provider: "local", fallback: "none" });
    },
  });
  using factory = vi
    .spyOn(embeddings, "createEmbeddingProvider")
    .mockImplementation(createEmbeddingProvider);
  const media = path.join(fixture.paths.workspace, "media");
  await fs.mkdir(media);
  await fs.writeFile(path.join(media, "diagram.jpg"), "jpg");
  const cfg = fixture.createConfig({
    provider: "local",
    model: "local-embed",
    fallback: "none",
    cacheEnabled: false,
    extraPaths: [{ path: media, pattern: "**/*.jpg" }],
    multimodal: { enabled: true, allowPartial: true },
  });
  const dbPath = await publishIndex(cfg);
  const before = withDatabase(dbPath, readMeta);
  const batches = provider.embedBatchCalls;
  upgraded = true;
  const manager = await fixture.getFreshManager(cfg, "cli");
  expect(await manager.search("alpha")).toEqual(alphaResult);
  expect(factory).toHaveBeenLastCalledWith(
    expect.objectContaining({ mediaModalities: ["image", "audio"] }),
  );
  expect(provider.embeddedQueryTexts).toContain("alpha");
  expect((await manager.statusAsync()).custom?.indexIdentity).toEqual({ status: "valid" });
  await closeManager(manager);
  expect(provider.embedBatchCalls).toBe(batches);
  expect(withDatabase(dbPath, readMeta)).toEqual(before);
  using report = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  await runMemoryStatus(
    { agent: "main", json: true, deep: true },
    { runInBackgroundContext: runInMemoryTestBackgroundContext },
  );
  expect(report).toHaveBeenLastCalledWith([
    expect.objectContaining({
      skippedMultimodalModalities: ["image", "audio"],
      embeddingProbe: expect.objectContaining({ ok: true }),
      status: expect.objectContaining({ files: 1, dirty: false }),
      scan: expect.objectContaining({ totalFiles: 1 }),
    }),
  ]);
});

it("retries configured media after a text-only generation and clears only runtime skips", async () => {
  const { createEmbeddingProvider } = await vi.importActual<typeof embeddings>("./embeddings.js");
  const create = embeddings.createEmbeddingProvider;
  let changed = new AbortController();
  let acceptsMedia = false;
  const attempts: (readonly string[] | undefined)[] = [];
  registerEmbeddingProvider({
    id: "local",
    transport: "local",
    mediaModalities: () => ["image"],
    create: async (options) => {
      attempts.push(options.mediaModalities);
      if (options.mediaModalities?.length && !acceptsMedia) {
        throw Object.assign(new Error("unsupported build"), {
          code: "UNSUPPORTED_EMBEDDING_MEDIA",
        });
      }
      return create({ ...options, provider: "local", fallback: "none" });
    },
  });
  using factory = vi
    .spyOn(embeddings, "createEmbeddingProvider")
    .mockImplementation(createEmbeddingProvider);
  const photo = path.join(fixture.paths.workspace, "photo.jpg");
  await fs.writeFile(photo, Buffer.from("ffd8ffe000104a4649460001", "hex"));
  const cfg = fixture.createConfig({
    provider: "local",
    model: "local-embed",
    fallback: "none",
    extraPaths: [photo],
    multimodal: { enabled: true, allowPartial: true, modalities: ["all"] },
    vectorEnabled: false,
  });
  const manager = await fixture.getFreshManager(cfg, "cli");
  for (const supported of [false, false, true]) {
    acceptsMedia = supported;
    changed.abort();
    changed = new AbortController();
    provider.localWeightsChanged = changed.signal;
    await manager.sync({ reason: "cli" });
    expect(await manager.statusAsync()).toMatchObject({
      files: supported ? 2 : 1,
      custom: { skippedMultimodalModalities: supported ? ["audio"] : ["audio", "image"] },
    });
  }
  expect(factory).toHaveBeenCalledTimes(3);
  expect(attempts).toEqual([["image"], undefined, ["image"], undefined, ["image"]]);
});

it("keeps an existing media index until partial indexing is explicitly enabled", async () => {
  const media = path.join(fixture.paths.workspace, "media");
  await fs.mkdir(media);
  await fs.writeFile(path.join(media, "diagram.png"), "png");
  await fs.writeFile(path.join(media, "meeting.wav"), "wav");
  registerEmbeddingProvider({
    id: "gemini",
    mediaModalities: ({ model }) =>
      model === "both" ? ["image", "audio"] : model === "image-only" ? ["image"] : [],
    create: async () => ({ provider: null }),
  });
  const config = (model: string, allowPartial?: boolean) =>
    fixture.createConfig({
      provider: "gemini",
      model,
      extraPaths: [media],
      fallback: "none",
      multimodal: { enabled: true, allowPartial, modalities: ["all"] },
    });
  const dbPath = await publishIndex(config("both"));
  const rows = () =>
    withDatabase(dbPath, (db) =>
      db
        .prepare("SELECT DISTINCT path FROM memory_index_chunks ORDER BY path")
        .all()
        .map((row) => row.path),
    );
  const note = "memory/2026-01-12.md";
  expect(rows()).toEqual(["media/diagram.png", "media/meeting.wav", note]);
  const host = { runInBackgroundContext: runInMemoryTestBackgroundContext };
  const report = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  const exitCode = process.exitCode;
  try {
    config("image-only");
    await runMemoryStatus({ agent: "main", json: true }, host);
    expect(error).toHaveBeenLastCalledWith(
      expect.stringContaining("Unsupported modalities: audio"),
    );
    expect(report).toHaveBeenLastCalledWith([]);
    expect(process.exitCode).toBe(1);
    process.exitCode = exitCode;
    await runMemoryIndex({ agent: "main", force: true }, host);
    expect(error).toHaveBeenLastCalledWith(
      expect.stringContaining("Unsupported modalities: audio"),
    );
    expect(process.exitCode).toBe(1);
    expect(rows()).toEqual(["media/diagram.png", "media/meeting.wav", note]);
    expect(withDatabase(dbPath, readMeta).model).toBe("both");
    process.exitCode = exitCode;

    for (const [model, skipped, expectedPaths] of [
      ["image-only", ["audio"], ["media/diagram.png", note]],
      ["text-only", ["image", "audio"], [note]],
    ] as const) {
      const cfg = config(model, true);
      const before = rows();
      await runMemoryStatus({ agent: "main", json: true }, host);
      expect(report).toHaveBeenLastCalledWith([
        expect.objectContaining({
          skippedMultimodalModalities: skipped,
          status: expect.objectContaining({
            custom: expect.objectContaining({
              indexIdentity: expect.objectContaining({ status: "mismatched", code: "model" }),
            }),
          }),
        }),
      ]);
      expect(rows()).toEqual(before);
      await runMemoryIndex({ agent: "main", force: true }, host);
      expect(rows()).toEqual(expectedPaths);
      expect(withDatabase(dbPath, readMeta).model).toBe(model);
      const reopened = await fixture.getFreshManager(cfg, "default");
      expect(reopened.status().custom?.indexIdentity).toEqual({ status: "valid" });
      expect(await reopened.search("alpha")).toEqual(alphaResult);
      await closeManager(reopened);
    }
  } finally {
    process.exitCode = exitCode;
    error.mockRestore();
    report.mockRestore();
  }
});

it("serves only in-scope notes while a changed folder scope rebuilds", async () => {
  const folder = (name: string) => path.join(fixture.paths.workspace, "notes", name);
  const write = async (dir: string, text: string) => {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "entry.md"), text);
  };
  await write(folder("kept"), "Alpha kept note.");
  await write(folder("removed"), "Alpha removed note.");
  await write(folder("added"), "Alpha added note.");
  await write(path.join(fixture.paths.memory, "private"), "Alpha excluded note.");
  await fs.writeFile(
    path.join(fixture.paths.workspace, "USER.md"),
    "- Alpha excluded profile. <!-- trigger: alpha profile -->\n",
  );
  const settings = { multimodal: stableMultimodal, vectorEnabled: false };
  const dbPath = await publishIndex(
    fixture.createConfig({ ...settings, extraPaths: [folder("kept"), folder("removed")] }),
  );
  const publishedScope = withDatabase(dbPath, readMeta).scopeHash;
  const extraPaths = [folder("kept"), folder("added")];
  const excludePaths = ["memory/private/**", "USER.md"];
  const started = createDeferred<void>();
  const release = createDeferred<void>();
  provider.beforeEmbedBatch = () => {
    started.resolve();
    return release.promise;
  };
  try {
    const manager = await fixture.getFreshManager(
      fixture.createConfig({ ...settings, extraPaths, excludePaths }),
      "default",
    );
    const paths = async () =>
      (await manager.search("alpha")).map((result) => result.path).toSorted();
    const stillInScope = ["memory/2026-01-12.md", "notes/kept/entry.md"];
    expect(await paths()).toEqual(stillInScope);
    await started.promise;
    expect(await paths()).toEqual(stillInScope);
    expect(await manager.listTriggerCandidates()).toEqual([]);
    expect(withDatabase(dbPath, readMeta).scopeHash).toBe(publishedScope);
    release.resolve();
    await vi.waitFor(
      async () =>
        expect(await paths()).toEqual([
          "memory/2026-01-12.md",
          "notes/added/entry.md",
          "notes/kept/entry.md",
        ]),
      { timeout: 30_000, interval: 50 },
    );
    expect(manager.status().custom?.indexIdentity).toEqual({ status: "valid" });
    expect(withDatabase(dbPath, readMeta).scopeHash).toBe(
      resolveConfiguredScopeHash({
        workspaceDir: fixture.paths.workspace,
        extraPaths,
        excludePaths,
        multimodal: stableMultimodal,
      }),
    );
    await closeManager(manager);
  } finally {
    release.resolve();
    provider.beforeEmbedBatch = null;
  }
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "serves indexed notes when an added folder has an unreadable subfolder",
  async () => {
    const settings = { multimodal: stableMultimodal, vectorEnabled: false };
    await publishIndex(fixture.createConfig(settings));
    const shared = path.join(fixture.paths.workspace, "shared");
    const locked = path.join(shared, "locked");
    await fs.mkdir(locked, { recursive: true });
    await fs.writeFile(path.join(shared, "entry.md"), "Alpha shared note.");
    await fs.chmod(locked, 0o000);
    try {
      const manager = await fixture.getFreshManager(
        fixture.createConfig({ ...settings, extraPaths: [shared] }),
        "default",
      );
      try {
        expect((await manager.search("alpha")).map((result) => result.path)).toEqual([
          "memory/2026-01-12.md",
        ]);
      } finally {
        await closeManager(manager);
      }
    } finally {
      await fs.chmod(locked, 0o755);
    }
  },
);

it.each(
  versionKeys.flatMap((versionKey) =>
    (["default", "cli"] as const).map((purpose) => ({ versionKey, purpose })),
  ),
)(
  "preserves newer $versionKey indexes during $purpose search until explicit reindex",
  async ({ versionKey, purpose }) => {
    const cfg = createConfig();
    const dbPath = await publishIndex(cfg, versionKey, 1);
    const manager = await fixture.getFreshManager(cfg, purpose);
    const embedded = provider.embedBatchCalls;
    await manager.sync({ reason: "search", force: true });
    expect(await manager.search("alpha", { lexicalOnly: true })).toEqual([]);
    expect(withDatabase(dbPath, readMeta)[versionKey]).toBe(versions[versionKey] + 1);
    expect(provider.embedBatchCalls).toBe(embedded);
    await manager.sync({ reason: "cli", force: true });
    expect(await manager.search("alpha", { lexicalOnly: true })).not.toEqual([]);
    expect(withDatabase(dbPath, readMeta)[versionKey]).toBe(versions[versionKey]);
  },
);

it.each(versionKeys)("serves compatible rows after failed %s rebuild", async (versionKey) => {
  const cfg = createConfig();
  const dbPath = await publishIndex(cfg, versionKey);
  await fs.writeFile(
    path.join(fixture.paths.memory, "2026-01-12.md"),
    "# Log\nAlpha memory line changed after the prior publication.",
  );
  provider.embedBatchPermanentFailure = new Error("embedding migration unavailable");
  const manager = await fixture.getFreshManager(cfg);
  const results = await manager.search("alpha", { lexicalOnly: true });
  expect(results).toEqual(versionKey === "chunkingVersion" ? alphaResult : []);
  expect(withDatabase(dbPath, readMeta)[versionKey]).toBe(versions[versionKey] - 1);
});
it.each([
  {
    model: "embeddinggemma",
    document: /^title: none \| text: /,
    query: "task: search result | query: alpha",
  },
  { model: "nvidia/Nemotron-3-Embed-8B-BF16", document: /^passage: /, query: "query: alpha" },
])(
  "re-embeds unchanged legacy $model cache rows once on ordinary search",
  async ({ model, document, query }) => {
    keepPublishedCacheDuplicates();
    const cfg = fixture.createConfig({
      model,
      cacheEnabled: true,
      vectorEnabled: false,
    });
    const dbPath = await publishIndex(cfg);
    const legacyProviderKey = withDatabase(dbPath, (db) => {
      const meta = readMeta(db);
      const providerKey = hashText(JSON.stringify({ provider: meta.provider, model: meta.model }));
      delete meta.embeddingInputFormatVersion;
      updateMeta(db, { ...meta, providerKey });
      db.prepare("UPDATE memory_embedding_cache SET provider_key = ?").run(providerKey);
      expect(
        db.prepare("SELECT count(*) AS count FROM memory_embedding_cache").get()?.count,
      ).toBeGreaterThan(0);
      return providerKey;
    });
    provider.embeddedBatchTexts.length = 0;
    provider.embeddedQueryTexts.length = 0;
    const previousBatches = provider.embedBatchCalls;
    const manager = await fixture.getFreshManager(cfg);
    expect(await manager.search("alpha")).toEqual(alphaResult);
    expect(manager.status().custom?.indexIdentity).toEqual({ status: "valid" });
    expect(provider.embedBatchCalls).toBeGreaterThan(previousBatches);
    expect(provider).toMatchObject({
      embeddedBatchTexts: [expect.stringMatching(document)],
      embeddedQueryTexts: [query],
    });
    await closeManager(manager);
    const upgraded = withDatabase(dbPath, readMeta);
    expect(upgraded.embeddingInputFormatVersion).toBe(1);
    expect(upgraded.providerKey).not.toBe(legacyProviderKey);
    const rebuiltBatches = provider.embedBatchCalls;
    const reopened = await fixture.getFreshManager(cfg);
    await reopened.sync({ reason: "watch" });
    expect(await reopened.search("alpha")).not.toEqual([]);
    expect(provider.embedBatchCalls).toBe(rebuiltBatches);
    expect(reopened.status().custom?.indexIdentity).toEqual({ status: "valid" });
    await closeManager(reopened);
    expect(withDatabase(dbPath, readMeta)).toEqual(upgraded);
  },
);

it("re-embeds cached documents after an alias format change but reuses them for query changes", async () => {
  const cfg = fixture.createConfig({ model: "alias", cacheEnabled: true, vectorEnabled: false });
  const search = cfg.memory?.search;
  if (!search) {
    throw new Error("fixture memory search configuration is missing");
  }
  search.inputFormat = { query: "query: ", document: "passage: " };
  await publishIndex(cfg);
  const previousBatches = provider.embedBatchCalls;
  search.inputFormat = { query: "custom: ", document: "passage: " };
  let manager = await fixture.getFreshManager(cfg);
  await manager.sync({ reason: "cli", force: true });
  expect(provider.embedBatchCalls).toBe(previousBatches);
  await closeManager(manager);
  search.inputFormat.document = "document: ";
  provider.embeddedBatchTexts.length = 0;
  manager = await fixture.getFreshManager(cfg);
  await manager.sync({ reason: "cli", force: true });
  expect(provider.embedBatchCalls).toBeGreaterThan(previousBatches);
  expect(provider.embeddedBatchTexts).toEqual([expect.stringMatching(/^document: /)]);
  expect(manager.status().custom?.indexIdentity).toEqual({ status: "valid" });
});

it("re-embeds when explicit raw documents replace provider-owned formatting", async () => {
  const cfg = fixture.createConfig({
    model: "gemini-embedding-2",
    cacheEnabled: true,
    vectorEnabled: false,
  });
  const dbPath = await publishIndex(cfg);
  const previousKey = withDatabase(dbPath, readMeta).providerKey;
  const previousBatches = provider.embedBatchCalls;
  const search = cfg.memory?.search;
  if (!search) {
    throw new Error("fixture memory search configuration is missing");
  }
  search.inputFormat = { query: "", document: "" };
  const manager = await fixture.getFreshManager(cfg);
  await manager.sync({ reason: "cli", force: true });
  expect(provider.embedBatchCalls).toBeGreaterThan(previousBatches);
  expect(manager.status().custom?.indexIdentity).toEqual({ status: "valid" });
  await closeManager(manager);
  expect(withDatabase(dbPath, readMeta).providerKey).not.toBe(previousKey);
});

it.each(["chunking upgrade", "content change", "orphan cache"] as const)(
  "binds legacy embeddings once across %s without reusing them after a digest change",
  async (mode) => {
    const cfg = fixture.createConfig({ cacheEnabled: true, vectorEnabled: false });
    const legacy = { provider: "mock", model: "mock-embed" };
    const legacyKey = hashText(JSON.stringify(legacy));
    let digest = "A";
    const createProvider = embeddings.createEmbeddingProvider;
    const factory = vi
      .spyOn(embeddings, "createEmbeddingProvider")
      .mockImplementation(async (...args) => {
        const result = await createProvider(...args);
        const backend = result.provider;
        if (!backend) {
          return result;
        }
        const modelDigest = digest;
        return {
          ...result,
          provider: {
            ...backend,
            embedBatch: async (...input) => {
              const vectors = await backend.embedBatch(...input);
              return modelDigest === "B" ? vectors.map(() => [0, 0, 1, 0]) : vectors;
            },
          },
          runtime: {
            ...result.runtime,
            id: backend.id,
            cacheKeyData: { ...legacy, modelDigest },
            indexIdentityAliases: [{ model: legacy.model, cacheKeyData: legacy }],
          },
        };
      });
    try {
      let dbPath: string;
      if (mode === "orphan cache") {
        const empty = await fixture.getFreshManager(cfg, "cli");
        const candidate = empty.status().dbPath;
        if (!candidate) {
          throw new Error("fixture database path is missing");
        }
        dbPath = candidate;
        await closeManager(empty);
        const text = await fs.readFile(path.join(fixture.paths.memory, "2026-01-12.md"), "utf8");
        withDatabase(dbPath, (db) => {
          db.prepare(`INSERT INTO memory_embedding_cache
            (provider, model, provider_key, hash, embedding, dims, updated_at)
            VALUES (?, ?, ?, ?, ?, 4, 1)`).run(
            legacy.provider,
            legacy.model,
            legacyKey,
            hashText(text),
            encodeMemoryEmbedding([1, 0, 0, 0]),
          );
        });
      } else {
        dbPath = await publishIndex(cfg);
        withDatabase(dbPath, (db) => {
          const meta = readMeta(db);
          updateMeta(db, {
            ...meta,
            providerKey: legacyKey,
            ...(mode === "chunking upgrade"
              ? { chunkingVersion: MEMORY_CHUNKING_VERSION - 1 }
              : {}),
          });
          db.prepare("UPDATE memory_embedding_cache SET provider_key = ?").run(legacyKey);
        });
        if (mode === "content change") {
          const search = cfg.memory?.search;
          if (!search) {
            throw new Error("fixture memory configuration is missing");
          }
          search.extraPaths = [fixture.paths.memory];
        }
      }
      const chunks = () =>
        withDatabase(dbPath, (db) =>
          db.prepare("SELECT text, embedding FROM memory_index_chunks ORDER BY id").all(),
        );
      const previousChunks = chunks();
      const previousCalls = provider.embedBatchCalls;
      const adopted = await fixture.getFreshManager(cfg, "cli");
      await adopted.sync({ reason: "cli" });
      await closeManager(adopted);
      if (mode === "orphan cache") {
        expect(provider.embedBatchCalls).toBeGreaterThan(previousCalls);
      } else {
        expect(provider.embedBatchCalls).toBe(previousCalls);
        expect(chunks()).toEqual(previousChunks);
      }
      const firstKey = withDatabase(dbPath, readMeta).providerKey;
      expect(firstKey).not.toBe(legacyKey);
      if (mode === "chunking upgrade") {
        expect(
          withDatabase(
            dbPath,
            (db) =>
              db
                .prepare(
                  "SELECT count(*) AS count FROM memory_embedding_cache WHERE provider_key = ?",
                )
                .get(legacyKey)?.count,
          ),
        ).toBe(0);
      }
      digest = "B";
      const adoptedCalls = provider.embedBatchCalls;
      const changed = await fixture.getFreshManager(cfg, "cli");
      await changed.sync({ reason: "cli", force: true });
      await closeManager(changed);
      expect(provider.embedBatchCalls).toBeGreaterThan(adoptedCalls);
      expect(withDatabase(dbPath, readMeta).providerKey).not.toBe(firstKey);
      expect(
        chunks().map((chunk) => {
          if (!(chunk.embedding instanceof Uint8Array)) {
            throw new Error("fixture vector is not binary");
          }
          return decodeMemoryEmbedding(chunk.embedding);
        }),
      ).toEqual([[0, 0, 1, 0]]);
    } finally {
      factory.mockRestore();
    }
  },
);

it("keeps local semantic recall after rejecting an oversized audio file during strict sync", async () => {
  registerEmbeddingProvider({
    id: "local",
    transport: "local",
    mediaModalities: () => ["audio"],
    create: async () => ({ provider: null }),
  });
  const media = path.join(fixture.paths.workspace, "media");
  await fs.mkdir(media);
  const cfg = fixture.createConfig({
    provider: "local",
    model: "local-embed",
    fallback: "none",
    cacheEnabled: false,
    extraPaths: [media],
    multimodal: { enabled: true, modalities: ["audio"], allowPartial: false },
  });
  const manager = await fixture.getFreshManager(cfg, "default");
  await manager.sync({ reason: "cli" });
  const closes = provider.providerCloseCalls;
  // Windows forbids C0 controls in file names. Both cases exercise bidi sanitization.
  const clip = process.platform === "win32" ? "clip\u202elong.wav" : "clip\n\x1b[31mlong\u202e.wav";
  await fs.writeFile(path.join(media, clip), "wav");
  const reject = vi.fn(async () => {
    throw Object.assign(
      new Error(
        "HTTP 500: input (3262 tokens) is too large to process. current batch size: 2048. Shorten or split the audio clip.",
      ),
      { code: "EMBEDDING_INPUT_TOO_LARGE", status: 500 },
    );
  });
  provider.beforeEmbedBatch = reject;
  try {
    await manager.sync({ reason: "cli" });
    expect((await manager.statusAsync()).custom?.skippedMediaFiles).toEqual([
      expect.stringMatching(
        process.platform === "win32"
          ? /Skipped media\/cliplong\.wav: HTTP 500.*3262 tokens.*2048.*Shorten or split/
          : /Skipped media\/clip\\nlong\.wav: HTTP 500.*3262 tokens.*2048.*Shorten or split/,
      ),
    ]);
  } finally {
    provider.beforeEmbedBatch = null;
  }
  expect(reject).toHaveBeenCalledTimes(1);
  expect(provider.providerCloseCalls).toBe(closes);
  const queries = provider.embedQueryCalls;
  const hits = await manager.search("alpha");
  expect(hits).toEqual(alphaResult);
  expect(hits.find((hit) => hit.path === "memory/2026-01-12.md")?.vectorScore).toBeGreaterThan(0);
  expect(provider.embedQueryCalls).toBeGreaterThan(queries);
  expect((await manager.statusAsync()).provider).toBe("local");
});

it("publishes keyword-only notes when media settings remain enabled with provider none", async () => {
  provider.forceNoProvider = true;
  const cfg = fixture.createConfig({
    provider: "none",
    multimodal: { enabled: true, modalities: ["image"], allowPartial: false },
  });
  const manager = await fixture.getFreshManager(cfg, "cli");
  await manager.sync({ reason: "cli" });
  await closeManager(manager);
  const reopened = await fixture.getFreshManager(cfg);
  expect(await reopened.search("alpha")).toEqual(alphaResult);
  expect(provider.embedBatchCalls).toBe(0);
});

it("fails strict media indexing on an empty index when local preparation refuses", async () => {
  registerEmbeddingProvider({
    id: "local",
    transport: "local",
    mediaModalities: () => ["image", "audio"],
    create: async () => {
      throw new Error("Add the local address to NO_PROXY");
    },
  });
  const { createEmbeddingProvider } = await vi.importActual<typeof embeddings>("./embeddings.js");
  using factory = vi
    .spyOn(embeddings, "createEmbeddingProvider")
    .mockImplementation(createEmbeddingProvider);
  fixture.createConfig({
    provider: "local",
    model: "local-embed",
    fallback: "none",
    multimodal: { enabled: true },
  });
  const exitCode = process.exitCode;
  using error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  using log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
  try {
    await runMemoryIndex(
      { agent: "main" },
      { runInBackgroundContext: runInMemoryTestBackgroundContext },
    );
    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({ mediaModalities: ["image", "audio"] }),
    );
    expect(error).toHaveBeenCalledWith(expect.stringContaining("NO_PROXY"));
    expect(process.exitCode).toBe(1);
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining("Memory index updated"));
  } finally {
    process.exitCode = exitCode;
  }
});

it("forwards deep status cancellation to cold embedding provider preparation", async () => {
  fixture.createConfig({ provider: "local", fallback: "none" });
  const controller = new AbortController();
  let interruptedBy: unknown;
  using create = vi
    .spyOn(embeddings, "createEmbeddingProvider")
    .mockImplementationOnce(async ({ signal }) => {
      controller.abort(new Error("status interrupted"));
      interruptedBy = signal?.reason;
      throw controller.signal.reason;
    });
  await runMemoryStatus(
    { agent: "main", deep: true },
    { runInBackgroundContext: runInMemoryTestBackgroundContext },
    controller.signal,
  );
  expect(create).toHaveBeenCalledTimes(1);
  expect(interruptedBy).toBe(controller.signal.reason);
});
