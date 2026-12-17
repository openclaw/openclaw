import "openclaw/plugin-sdk/compiled-subprocess-testing";
import fs from "node:fs/promises";
import path from "node:path";
import {
  createWorkspaceMemoryFileClient,
  registerAgentWorkspaceAccess,
} from "openclaw/plugin-sdk/agent-workspace-runtime";
import { collectErrorGraphCandidates } from "openclaw/plugin-sdk/error-runtime";
import * as sessionCorpus from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  SHORT_TERM_LOCK_MAX_ENTRIES,
  SHORT_TERM_LOCK_NAMESPACE,
  memoryCoreWorkspaceStateKey,
  SESSION_BACKFILL_FILES_NAMESPACE,
  openMemoryCoreStateStore,
  readMemoryCoreWorkspaceEntries,
  writeMemoryCoreWorkspaceEntry,
} from "./dreaming-state.js";
import { listMemoryEntryOrigins, recordMemoryEntryOrigins } from "./memory-entry-origins.js";
import { memoryOrigin } from "./memory-forget.suite.test-support.js";
import { createMemoryForgetFixture } from "./memory-forget.test-helpers.js";
import { withMemoryMutationAuthority } from "./memory-mutation-authority.js";
import { executeSessionBackfillBatch } from "./session-backfill.js";
import { seedCanonicalTranscript } from "./session-ingestion.test-support.js";
import { commitMemoryContent } from "./short-term-promotion-memory-write.js";
import { resetMemoryCoreStateForTests } from "./test-helpers.js";

let fixture: Awaited<ReturnType<typeof createMemoryForgetFixture>>;
let workspace: string;
const namespace = SESSION_BACKFILL_FILES_NAMESPACE;
const read = (file: string) => fs.readFile(file, "utf8");
const active = () => {};
function revocableOwner() {
  let current = true;
  return {
    setCurrent(value: boolean) {
      current = value;
    },
    assertCurrent: () => {
      if (!current) {
        throw new Error("fixture owner revoked");
      }
    },
  };
}
const origin = (entryKey: string) => memoryOrigin(entryKey, "synthetic-session");

beforeAll(async () => {
  fixture = await createMemoryForgetFixture("openclaw-memory-mutation-authority-");
  workspace = fixture.workspaceDir;
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  resetMemoryCoreStateForTests();
  await fixture.cleanup();
});

describe("memory mutation authority at durable effects", () => {
  it("carries the captured memory write authority to remote dispatch", async () => {
    let captured: (() => void) | undefined;
    const memoryFiles = createWorkspaceMemoryFileClient({
      workspaceDir: workspace,
      remoteWorkspaceDir: "/node",
      signal: new AbortController().signal,
      request: async (_request, _signal, assertCurrent) => {
        captured = assertCurrent;
        return JSON.stringify({ result: 0 });
      },
      subscribe: async () => {},
    });
    const unexpected = async (): Promise<never> => {
      throw new Error("unexpected bridge call");
    };
    const unregister = registerAgentWorkspaceAccess(workspace, {
      memoryFiles,
      bridge: { readFile: unexpected, writeFile: unexpected, stat: unexpected },
    });
    try {
      await withMemoryMutationAuthority(active, async () => {
        await commitMemoryContent({
          workspaceDir: workspace,
          filePath: path.join(workspace, "MEMORY.md"),
          content: "entry\n",
          tempPrefix: "memory",
        });
        expect(captured).toBeTypeOf("function");
        expect(() => captured!()).not.toThrow();
      });
      expect(() => captured!()).toThrow("Memory mutation authority is closed");
    } finally {
      unregister();
    }
  });

  it("keeps a captured SQLite store bound to the invocation that opened it", async () => {
    const openStore = () =>
      openMemoryCoreStateStore<string>({
        namespace: "mutation-authority-fixture",
        maxEntries: 100,
      });
    const store = await withMemoryMutationAuthority(active, async () => {
      const current = openStore();
      await current.register("retained-store", "accepted");
      return current;
    });
    await expect(store.register("retained-store", "escaped callback")).rejects.toThrow(
      "Memory mutation authority is closed",
    );
    expect(await openStore().lookup("retained-store")).toBe("accepted");
  });

  it.each(["state", "memory", "origin"] as const)(
    "rechecks authority after preparation before writing %s",
    async (kind) => {
      const file = path.join(workspace, `${kind}.txt`);
      const state = { namespace, workspaceDir: workspace, key: kind };
      if (kind === "state") {
        await writeMemoryCoreWorkspaceEntry({ ...state, value: "accepted" });
      } else if (kind === "origin") {
        await recordMemoryEntryOrigins({ agentId: "main", origins: [origin("accepted")] });
      } else {
        await fs.writeFile(file, "accepted\n");
      }
      const owner = revocableOwner();
      const failure = await withMemoryMutationAuthority(owner.assertCurrent, async () => {
        const writing =
          kind === "state"
            ? writeMemoryCoreWorkspaceEntry({ ...state, value: "revoked" })
            : kind === "memory"
              ? commitMemoryContent({ filePath: file, content: "revoked\n", tempPrefix: "memory" })
              : recordMemoryEntryOrigins({ agentId: "main", origins: [origin("revoked")] });
        owner.setCurrent(false);
        await writing;
      }).catch((error: unknown) => error);
      expect(collectErrorGraphCandidates(failure, (record) => [record.cause])).toContainEqual(
        expect.objectContaining({ message: "fixture owner revoked" }),
      );
      if (kind === "state") {
        expect(await readMemoryCoreWorkspaceEntries(state)).toEqual([
          { key: kind, value: "accepted" },
        ]);
      } else if (kind === "origin") {
        expect(
          await listMemoryEntryOrigins({ agentId: "main", entryKeys: ["accepted", "revoked"] }),
        ).toEqual([origin("accepted")]);
      } else {
        expect(await read(file)).toBe("accepted\n");
      }
    },
  );

  it("settles a revoked backfill and releases its workspace for the next owner", async () => {
    const backfillWorkspace = path.join(workspace, "backfill");
    await fs.mkdir(backfillWorkspace);
    await seedCanonicalTranscript("backfill-source", [
      {
        role: "user",
        content: "Always use green tea for the weekly review.",
        timestamp: "2026-01-02T12:00:00.000Z",
        owner: true,
      },
    ]);
    const list = sessionCorpus.listSessionTranscriptCorpusEntriesForAgent;
    const owner = revocableOwner();
    const discovery = vi
      .spyOn(sessionCorpus, "listSessionTranscriptCorpusEntriesForAgent")
      .mockImplementationOnce(async (...args) => {
        const entries = await list(...args);
        owner.setCurrent(false);
        return entries;
      });
    const params = {
      agentId: "main",
      workspaceDir: backfillWorkspace,
      apply: true,
      timezone: "UTC",
      assertCurrent: owner.assertCurrent,
    };
    await expect(executeSessionBackfillBatch(params)).rejects.toThrow("fixture owner revoked");
    discovery.mockRestore();
    const locks = openMemoryCoreStateStore({
      namespace: SHORT_TERM_LOCK_NAMESPACE,
      maxEntries: SHORT_TERM_LOCK_MAX_ENTRIES,
    });
    expect(await locks.lookup(memoryCoreWorkspaceStateKey(backfillWorkspace))).toBeUndefined();
    const excerpts = path.join(backfillWorkspace, "memory/session-backfill/main/2026-01-02.md");
    await expect(read(excerpts)).rejects.toMatchObject({ code: "ENOENT" });
    owner.setCurrent(true);
    const next = await executeSessionBackfillBatch(params);
    expect(next.result).toMatchObject({
      candidateCount: 1,
      stagedEntries: 1,
    });
    expect(await read(excerpts)).toContain("Always use green tea for the weekly review.");
    expect(await locks.lookup(memoryCoreWorkspaceStateKey(backfillWorkspace))).toBeUndefined();
  });
});
