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
import { searchMemoryForCli } from "../memory-search-operation.js";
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
async function waitForBackgroundRebuild(
  manager: Awaited<ReturnType<typeof fixture.getFreshManager>>,
) {
  await vi.waitFor(
    async () => {
      await manager.search("alpha", { lexicalOnly: true });
      expect(manager.status().custom?.indexIdentity).toEqual({ status: "valid" });
    },
    { timeout: 30_000, interval: 50 },
  );
}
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
it.each(["unchanged", "paused-chats", "endpoint", "sources", "scope"])(
  "rebuilds only an exact predecessor on ordinary search (settings %s)",
  async (change) => {
    const requested = "embedding@desk";
    const settings = {
      model: requested,
      cacheEnabled: true,
      vectorEnabled: false,
      ...(change === "paused-chats" ? { rememberAcrossConversations: true } : {}),
    };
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
      if (change !== "unchanged" && change !== "paused-chats") {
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

it.each([
  { width: 256, rememberAcrossConversations: true },
  { width: 384, rememberAcrossConversations: false },
])(
  "rebuilds a previously ignored $width-wide setting before the first query (recall: $rememberAcrossConversations)",
  async ({ width, rememberAcrossConversations }) => {
    const cfg = fixture.createConfig({
      outputDimensionality: width,
      cacheEnabled: true,
      vectorEnabled: false,
      rememberAcrossConversations,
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
  await waitForBackgroundRebuild(manager);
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

it.each([false, true])(
  "hides out-of-scope notes when folders change with an older index format (rebuildFails=%s)",
  async (rebuildFails) => {
    const folder = (name: string) => path.join(fixture.paths.workspace, "notes", name);
    for (const name of ["kept", "removed", "excluded"]) {
      await fs.mkdir(folder(name), { recursive: true });
      await fs.writeFile(path.join(folder(name), "entry.md"), `Alpha ${name} note.`);
    }
    const settings = { multimodal: stableMultimodal, vectorEnabled: false };
    await publishIndex(
      fixture.createConfig({
        ...settings,
        extraPaths: [folder("kept"), folder("removed"), folder("excluded")],
      }),
      "chunkingVersion",
    );
    await fs.writeFile(path.join(folder("kept"), "entry.md"), "Alpha kept note, revised.");
    const started = createDeferred<void>();
    const release = createDeferred<void>();
    provider.beforeEmbedBatch = () => {
      started.resolve();
      return release.promise;
    };
    provider.embedBatchPermanentFailure = rebuildFails ? new Error("rebuild unavailable") : null;
    try {
      const manager = await fixture.getFreshManager(
        fixture.createConfig({
          ...settings,
          extraPaths: [folder("kept"), folder("excluded")],
          excludePaths: ["notes/excluded/**"],
        }),
        "default",
      );
      let settled = false;
      const search = manager.search("alpha").finally(() => {
        settled = true;
      });
      await Promise.race([started.promise, search]);
      expect(settled).toBe(false);
      release.resolve();
      expect((await search).map((result) => result.path).toSorted()).toEqual(
        rebuildFails ? [] : ["memory/2026-01-12.md", "notes/kept/entry.md"],
      );
      await closeManager(manager);
    } finally {
      release.resolve();
      provider.beforeEmbedBatch = null;
      provider.embedBatchPermanentFailure = null;
    }
  },
);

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

it
  .skipIf(process.platform === "win32" || process.getuid?.() === 0)
  .each(["folder", "file"] as const)(
  "indexes the readable notes of an added folder with an unreadable %s",
  async (kind) => {
    const settings = { multimodal: stableMultimodal, vectorEnabled: false };
    await publishIndex(fixture.createConfig(settings));
    const shared = path.join(fixture.paths.workspace, "shared");
    const locked = path.join(shared, kind === "folder" ? "locked" : "locked.md");
    await fs.mkdir(shared, { recursive: true });
    if (kind === "folder") {
      await fs.mkdir(locked);
    } else {
      await fs.writeFile(locked, "Alpha locked note.");
    }
    await fs.writeFile(path.join(shared, "entry.md"), "Alpha shared note.");
    await fs.chmod(locked, 0o000);
    try {
      const manager = await fixture.getFreshManager(
        fixture.createConfig({ ...settings, extraPaths: [shared] }),
        "cli",
      );
      try {
        await manager.sync({ reason: "cli" });
        const dbPath = manager.status().dbPath;
        if (!dbPath) {
          throw new Error("fixture database path is missing");
        }
        expect(
          withDatabase(dbPath, (db) =>
            db
              .prepare(
                "SELECT path FROM memory_index_sources WHERE source = 'memory' ORDER BY path",
              )
              .all()
              .map((row) => row.path),
          ),
        ).toEqual(["memory/2026-01-12.md", "shared/entry.md"]);
        expect((await manager.search("alpha")).map((result) => result.path).toSorted()).toEqual([
          "memory/2026-01-12.md",
          "shared/entry.md",
        ]);
      } finally {
        await closeManager(manager);
      }
    } finally {
      await fs.chmod(locked, 0o755);
    }
  },
);

it
  .skipIf(process.platform === "win32" || process.getuid?.() === 0)
  .each(["folder", "file", "parent"] as const)(
  "keeps indexed notes of an unreadable %s while indexing its readable siblings",
  async (kind) => {
    const shared = path.join(fixture.paths.workspace, "shared");
    const locked = path.join(shared, "locked");
    await fs.mkdir(locked, { recursive: true });
    await fs.writeFile(path.join(locked, "entry.md"), "Alpha locked note.");
    const cfg = fixture.createConfig({
      multimodal: stableMultimodal,
      vectorEnabled: false,
      extraPaths: [kind === "parent" ? locked : shared],
    });
    await publishIndex(cfg);
    const unreadable =
      kind === "parent" ? shared : kind === "folder" ? locked : path.join(locked, "entry.md");
    const relative = kind === "file" ? "shared/locked/entry.md" : "shared/locked";
    const sourceKind = kind === "file" ? "file" : "folder";
    const readable = kind === "parent" ? "memory/new.md" : "shared/entry.md";
    await fs.chmod(unreadable, 0o000);
    try {
      await fs.writeFile(path.join(fixture.paths.workspace, readable), "Alpha readable note.");
      const manager = await fixture.getFreshManager(cfg, "cli");
      try {
        await manager.sync({ reason: "cli" });
        expect(
          (await searchMemoryForCli({ cfg, manager, agentId: "main", query: "alpha" })).warning,
        ).toContain(`memory ${sourceKind} "${relative}" (EACCES) cannot be read`);
        expect((await manager.search("alpha")).map((result) => result.path).toSorted()).toEqual([
          "memory/2026-01-12.md",
          readable,
          "shared/locked/entry.md",
        ]);
        await expect(manager.sync({ reason: "cli", force: true })).rejects.toThrow(
          `memory ${sourceKind} "${relative}" cannot be read (EACCES) and has indexed notes${sourceKind === "folder" ? " such as shared/locked/entry.md" : ""}`,
        );
        expect((await manager.search("alpha")).map((result) => result.path).toSorted()).toEqual([
          "memory/2026-01-12.md",
          readable,
          "shared/locked/entry.md",
        ]);
      } finally {
        await closeManager(manager);
      }
    } finally {
      await fs.chmod(unreadable, 0o755);
    }
  },
);

it
  .skipIf(process.platform === "win32" || process.getuid?.() === 0)
  .each(["folder", "file"] as const)(
  "warns about an unreadable %s after a background version 6 upgrade",
  async (kind) => {
    const shared = path.join(fixture.paths.workspace, "shared");
    const locked = path.join(shared, kind === "folder" ? "locked" : "locked.md");
    await fs.mkdir(shared, { recursive: true });
    await fs.writeFile(path.join(shared, "entry.md"), "Alpha shared note.");
    const cfg = fixture.createConfig({
      multimodal: stableMultimodal,
      vectorEnabled: false,
      extraPaths: [shared],
    });
    await publishIndex(cfg, "chunkingVersion", 6 - MEMORY_CHUNKING_VERSION);
    if (kind === "folder") {
      await fs.mkdir(locked);
    } else {
      await fs.writeFile(locked, "Alpha locked note.");
    }
    await fs.chmod(locked, 0o000);
    try {
      const manager = await fixture.getFreshManager(cfg, "default");
      try {
        const search = () => searchMemoryForCli({ cfg, manager, agentId: "main", query: "alpha" });
        expect((await search()).results).not.toEqual([]);
        await waitForBackgroundRebuild(manager);
        await vi.waitFor(
          async () =>
            expect((await search()).warning).toContain(
              `memory ${kind} "${path.relative(fixture.paths.workspace, locked)}" (EACCES) cannot be read`,
            ),
          { timeout: 10_000, interval: 50 },
        );
      } finally {
        await closeManager(manager);
      }
    } finally {
      await fs.chmod(locked, 0o755);
    }
  },
);

it.each([
  { failures: 1, expected: { enabled: true, failures: 0 } },
  {
    failures: 1000,
    expected: { enabled: false, failures: 2, lastError: "provider runtime batch failed" },
  },
])(
  "keeps the batch state after a background version 6 upgrade ($failures failing calls)",
  async ({ failures, expected }) => {
    const cfg = fixture.createConfig({
      provider: "batch-test",
      batchEnabled: true,
      vectorEnabled: false,
    });
    await publishIndex(cfg, "chunkingVersion", 6 - MEMORY_CHUNKING_VERSION);
    for (const name of ["one", "two", "three"]) {
      await fs.writeFile(
        path.join(fixture.paths.workspace, "memory", `${name}.md`),
        `Alpha offline note ${name}.`,
      );
    }
    provider.providerRuntimeBatchCalls.length = 0;
    provider.providerRuntimeBatchFailuresRemaining = failures;
    const manager = await fixture.getFreshManager(cfg, "default");
    try {
      expect(await manager.search("alpha")).not.toEqual([]);
      await waitForBackgroundRebuild(manager);
      await vi.waitFor(
        () => {
          expect(provider.providerRuntimeBatchCalls.length).toBeGreaterThan(1);
          expect(manager.status().dirty).toBe(false);
          expect(manager.status().batch).toMatchObject(expected);
        },
        { timeout: 10_000, interval: 50 },
      );
    } finally {
      await closeManager(manager);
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
