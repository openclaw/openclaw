// Regression proof for openclaw/openclaw#211584: a provider that reports its model
// digest from a discovery endpoint (native Ollama /api/tags) must not look like a
// changed configuration when that endpoint stops answering.
import { DatabaseSync } from "node:sqlite";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { expect, it, vi } from "vitest";
import { createManagerIndexFixture } from "./manager-index.test-support.js";
import type { MemoryIndexMeta } from "./manager-reindex-state.js";

const { closeAllMemorySearchManagers, getMemorySearchManager } = await import("./index.js");
const embeddings = await import("./embeddings.js");
const fixture = createManagerIndexFixture({ getMemorySearchManager, closeAllMemorySearchManagers });
const alphaResult = expect.arrayContaining([
  expect.objectContaining({ path: "memory/2026-01-12.md" }),
]);

type DigestDiscovery =
  /** /api/tags answered and listed the model under test. */
  | { kind: "digest"; modelDigest: string }
  /** /api/tags is unreachable or errored, so the digest is unknown, not changed. */
  | { kind: "unavailable" };

function createConfig() {
  return fixture.createConfig({ model: "mock-embed", vectorEnabled: false });
}

async function closeManager(manager: Awaited<ReturnType<typeof fixture.getFreshManager>>) {
  await manager.close();
  await closeAllMemorySearchManagers();
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
}

function readMeta(dbPath: string): MemoryIndexMeta {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const value = db
      .prepare("SELECT value FROM memory_index_meta WHERE key = 'memory_index_meta_v1'")
      .get()?.value;
    if (typeof value !== "string") {
      throw new Error("fixture index metadata is missing");
    }
    return JSON.parse(value) as MemoryIndexMeta;
  } finally {
    db.close();
  }
}

/** Drive the fixture provider through the identity shapes the Ollama adapter emits. */
async function withDigestDiscovery<T>(
  discovery: () => DigestDiscovery,
  run: () => Promise<T>,
): Promise<T> {
  const createProvider = embeddings.createEmbeddingProvider;
  const spy = vi
    .spyOn(embeddings, "createEmbeddingProvider")
    .mockImplementation(async (...args) => {
      const result = await createProvider(...args);
      const backend = result.provider;
      if (!backend) {
        return result;
      }
      const current = discovery();
      const digestlessIdentity = { provider: backend.id, model: backend.model };
      return {
        ...result,
        runtime: {
          ...result.runtime,
          id: backend.id,
          cacheKeyData:
            current.kind === "digest"
              ? { ...digestlessIdentity, modelDigest: current.modelDigest }
              : digestlessIdentity,
          ...(current.kind === "digest"
            ? {
                indexIdentityAliases: [{ model: backend.model, cacheKeyData: digestlessIdentity }],
              }
            : { indexIdentityUnconfirmed: true }),
        },
      };
    });
  try {
    return await run();
  } finally {
    spy.mockRestore();
  }
}

async function publishDigestIndex(cfg: ReturnType<typeof createConfig>): Promise<string> {
  const manager = await fixture.getFreshManager(cfg);
  await manager.sync({ reason: "test", force: true });
  const dbPath = manager.status().dbPath;
  if (!dbPath) {
    throw new Error("fixture database path is missing");
  }
  await closeManager(manager);
  return dbPath;
}

it("keeps reading the published index when the model digest cannot be read", async () => {
  const cfg = createConfig();
  let discovery: DigestDiscovery = { kind: "digest", modelDigest: "digest-a" };
  const dbPath = await withDigestDiscovery(
    () => discovery,
    () => publishDigestIndex(cfg),
  );
  expect(readMeta(dbPath).providerKey).toBeTruthy();

  // Ollama answers embeddings but its /api/tags discovery now fails (HTTP 503 or a
  // closed socket); the adapter can only report an unconfirmed model digest.
  discovery = { kind: "unavailable" };
  await withDigestDiscovery(
    () => discovery,
    async () => {
      const manager = await fixture.getFreshManager(cfg);
      expect(await manager.search("alpha")).toEqual(alphaResult);
      expect(manager.status().custom?.indexIdentity).toEqual({ status: "valid" });
      await closeManager(manager);
    },
  );

  // Discovery returns, and the same digest keeps the published identity.
  discovery = { kind: "digest", modelDigest: "digest-a" };
  await withDigestDiscovery(
    () => discovery,
    async () => {
      const manager = await fixture.getFreshManager(cfg);
      expect(await manager.search("alpha")).toEqual(alphaResult);
      expect(manager.status().custom?.indexIdentity).toEqual({ status: "valid" });
      await closeManager(manager);
    },
  );
});

it("still reports a changed model digest as a configuration mismatch", async () => {
  const cfg = createConfig();
  let discovery: DigestDiscovery = { kind: "digest", modelDigest: "digest-a" };
  await withDigestDiscovery(
    () => discovery,
    async () => {
      await publishDigestIndex(cfg);
    },
  );

  discovery = { kind: "digest", modelDigest: "digest-b" };
  await withDigestDiscovery(
    () => discovery,
    async () => {
      const manager = await fixture.getFreshManager(cfg);
      expect(await manager.search("alpha")).toEqual([]);
      expect(manager.status().custom?.indexIdentity).toMatchObject({
        status: "mismatched",
        owner: "configuration",
        code: "provider_settings",
      });
      await closeManager(manager);
    },
  );
});
