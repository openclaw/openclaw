import assert from "node:assert/strict";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { makeUserMessage } from "../../test/helpers/user-message.js";
import {
  deleteSessionEntryLifecycle,
  resetSessionEntryLifecycle,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { capturePreparedTranscriptModelPromptProjection } from "../config/sessions/session-message-rewrite.js";
import { readActiveTranscriptEntryAnchorAsync } from "../config/sessions/session-transcript-anchor-read.js";
import { withPreparedTranscriptCorrection } from "../config/sessions/session-transcript-correction.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../state/openclaw-agent-db.js";
import * as codeModeJson from "./code-mode-json.js";
import { CODE_MODE_STORE_CUSTOM_TYPE } from "./code-mode-session-store-replay.js";
import {
  bindCodeModeSessionStore,
  createCodeModeSessionStoreAccess,
} from "./code-mode-session-store.js";
import { createParticipationTestAuthority } from "./participation-ceiling.test-support.js";
import {
  sessionScope,
  withSessionState,
} from "./sessions/session-manager-fixtures.test-support.js";
import { withSelectedTranscriptReader } from "./sessions/session-manager-reader.test-support.js";
import { SessionManager } from "./sessions/session-manager.js";
import { fakeTool } from "./test-helpers/fake-tool.js";
import { clearToolSearchCatalog, restrictToolSearchCatalog } from "./tool-search-catalog.js";
import type { ToolSearchCatalogRef } from "./tool-search-types.js";

const owners: ToolSearchCatalogRef[] = [];

afterEach(() => {
  for (const owner of owners.splice(0)) {
    clearToolSearchCatalog({ catalogRef: owner });
  }
  vi.restoreAllMocks();
});

function run(manager = SessionManager.inMemory()) {
  const catalogRef: ToolSearchCatalogRef = {
    current: { entries: [], counterScope: "store", searchCount: 0, describeCount: 0, callCount: 0 },
  };
  owners.push(catalogRef);
  const runId = `run-${owners.length}`;
  const ctx = { catalogRef, sessionId: manager.getSessionId(), runId };
  bindCodeModeSessionStore(catalogRef, manager);
  return {
    manager,
    catalogRef,
    cell: () => createCodeModeSessionStoreAccess(ctx, new AbortController().signal),
    close: () => clearToolSearchCatalog({ catalogRef }),
  };
}

async function saveCell(owner: Pick<ReturnType<typeof run>, "cell">, key: string, value: unknown) {
  const cell = owner.cell();
  await cell.save(key, value, false);
  await cell.commit();
}

async function loadDurableStore(scope: Parameters<typeof withSelectedTranscriptReader>[0]) {
  return withSelectedTranscriptReader(
    scope,
    async () => {
      const owner = run(await SessionManager.openAsync(scope));
      try {
        return await owner.cell().load("key");
      } finally {
        owner.close();
      }
    },
    true,
  );
}

it("reuses committed encodings across admitted turns while isolating loads and branch changes", () =>
  withSessionState("store-replay-turns", async ({ scope }) => {
    const admitted = <T>(operation: () => Promise<T>) =>
      withSelectedTranscriptReader(scope, operation, true);
    const originalLeaf = await admitted(async () => {
      const source = await SessionManager.openAsync(scope);
      const seed = run(source);
      await saveCell(seed, "key", { z: "🦞\n", a: [1, null] });
      seed.close();
      return source.getLeafId()!;
    });

    const stringify = vi.spyOn(codeModeJson, "stringifyCodeModeJsonSafe");
    const first = await loadDurableStore(scope);
    expect(stringify).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(first.value)).toBe('{"z":"🦞\\n","a":[1,null]}');
    assert(isRecord(first.value));
    first.value.z = "caller mutation";

    await admitted(async () => {
      const source = await SessionManager.openAsync(scope);
      await source.appendMessageAsync(makeUserMessage("Another turn", 1));
    });
    stringify.mockClear();
    const second = await loadDurableStore(scope);
    expect(stringify).not.toHaveBeenCalled();
    expect(second).toEqual({ value: { z: "🦞\n", a: [1, null] }, networkContent: false });
    expect(second.value).not.toBe(first.value);

    await admitted(async () => {
      const source = await SessionManager.openAsync(scope);
      const entryId = await source.appendMessageAsync(makeUserMessage("Later prompt", 2));
      assert(entryId);
      const anchor = await readActiveTranscriptEntryAnchorAsync({ ...scope, entryId });
      assert(anchor);
      const result = await capturePreparedTranscriptModelPromptProjection(
        anchor,
        "Recorded prompt",
        () => {},
      );
      assert(result);
      expect(result.generation).not.toBe(anchor.generation);
    });
    stringify.mockClear();
    await expect(loadDurableStore(scope)).resolves.toEqual(second);
    expect(stringify).not.toHaveBeenCalled();

    await closeOpenClawAgentDatabaseByPathAsync(scope.storePath, scope.agentId);
    stringify.mockClear();
    await expect(loadDurableStore(scope)).resolves.toEqual(second);
    expect(stringify).toHaveBeenCalledTimes(1);

    await admitted(async () => {
      const changed = run(await SessionManager.openAsync(scope));
      await saveCell(changed, "key", "appended value");
      changed.close();
    });
    stringify.mockClear();
    await expect(loadDurableStore(scope)).resolves.toEqual({
      value: "appended value",
      networkContent: false,
    });
    expect(stringify).toHaveBeenCalledTimes(1);
    await admitted(async () => {
      const source = await SessionManager.openAsync(scope);
      await source.branchAsync(originalLeaf);
      const branch = run(source);
      try {
        await expect(branch.cell().load("key")).resolves.toEqual({
          value: { z: "🦞\n", a: [1, null] },
          networkContent: false,
        });
      } finally {
        branch.close();
      }
    });
  }));

async function writeStore(
  scope: ReturnType<typeof sessionScope>,
  set: Record<string, unknown>,
  turns = 0,
) {
  await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
  await withSelectedTranscriptReader(
    scope,
    async () => {
      const manager = await SessionManager.openAsync(scope);
      await manager.appendCustomEntryAsync(CODE_MODE_STORE_CUSTOM_TYPE, {
        set,
        delete: [],
        networkContent: Object.fromEntries(Object.keys(set).map((key) => [key, false])),
      });
      for (let index = 0; index < turns; index++) {
        await manager.appendMessageAsync(makeUserMessage(`Scheduled turn ${index}`, index));
      }
    },
    true,
  );
}

it("keeps a longer chat's replay while shorter chats replay, until it ages out", () =>
  withSessionState("store-replay-retention", async ({ scope }) => {
    const admitted = <T>(target: typeof scope, operation: () => Promise<T>) =>
      withSelectedTranscriptReader(target, operation, true);
    await admitted(scope, async () => {
      const manager = await SessionManager.openAsync(scope);
      await saveCell(run(manager), "key", "long chat value");
      await manager.appendMessageAsync(makeUserMessage("Scheduled turn", 1));
      await manager.appendMessageAsync(makeUserMessage("Next scheduled turn", 2));
    });
    let shortChats = 0;
    const replayShortChats = async (count: number) => {
      for (const end = shortChats + count; shortChats < end; shortChats++) {
        const short = sessionScope(scope.storePath, `short-${shortChats}`);
        await writeStore(short, { key: shortChats });
        await loadDurableStore(short);
      }
    };
    const stringify = vi.spyOn(codeModeJson, "stringifyCodeModeJsonSafe");
    const replayLongChat = async () => {
      stringify.mockClear();
      await expect(loadDurableStore(scope)).resolves.toEqual({
        value: "long chat value",
        networkContent: false,
      });
      return stringify.mock.calls.length;
    };
    await replayLongChat();
    await replayShortChats(16);
    expect(await replayLongChat()).toBe(0);
    await replayShortChats(48);
    expect(await replayLongChat()).toBe(1);
  }));

it("keeps cached replays when a larger replay cannot fit beside them, and lets it in later", () =>
  withSessionState("store-replay-fit", async ({ scope }) => {
    const value = "x".repeat(256 * 1024 - 2);
    const large = { a: value, b: value, c: value, d: value };
    const chat = (name: string) => sessionScope(scope.storePath, name);
    await writeStore(chat("small"), { key: "small chat value" });
    await writeStore(chat("low"), { a: value });
    for (const name of ["large-0", "large-1", "large-2"]) {
      await writeStore(chat(name), large, 8);
      await loadDurableStore(chat(name));
    }
    await loadDurableStore(chat("small"));
    await loadDurableStore(chat("low"));
    await writeStore(chat("candidate"), large, 5);
    await loadDurableStore(chat("candidate"));

    const stringify = vi.spyOn(codeModeJson, "stringifyCodeModeJsonSafe");
    await expect(loadDurableStore(chat("small"))).resolves.toEqual({
      value: "small chat value",
      networkContent: false,
    });
    await loadDurableStore(chat("large-0"));
    expect(stringify).not.toHaveBeenCalled();

    await writeStore(chat("medium"), { a: value, b: value, c: value });
    await loadDurableStore(chat("medium"));
    await loadDurableStore(chat("candidate"));
    stringify.mockClear();
    await loadDurableStore(chat("candidate"));
    expect(stringify).not.toHaveBeenCalled();
  }));

it("invalidates cached encodings when a transcript rewrite preserves custom entry IDs", () =>
  withSessionState("store-replay-rewrite", async ({ scope }) => {
    const admitted = <T>(operation: () => Promise<T>) =>
      withSelectedTranscriptReader(scope, operation, true);
    const entryId = await admitted(async () => {
      const source = await SessionManager.openAsync(scope);
      const seed = run(source);
      await saveCell(seed, "key", { before: 1, after: 2 });
      seed.close();
      return source.getLeafId();
    });
    await expect(loadDurableStore(scope)).resolves.toEqual({
      value: { before: 1, after: 2 },
      networkContent: false,
    });

    await admitted(() =>
      withPreparedTranscriptCorrection(scope, async (correction) => {
        const entries = await correction.readEvents();
        const index = entries.findIndex((entry) => isRecord(entry) && entry.id === entryId);
        const original = entries[index];
        assert(isRecord(original));
        const replacement = entries.slice();
        replacement[index] = {
          ...original,
          data: {
            set: { key: { after: 2, before: 1 } },
            delete: [],
            networkContent: { key: true },
          },
        };
        await correction.replaceEvents(replacement);
      }),
    );
    const loaded = await loadDurableStore(scope);
    expect(JSON.stringify(loaded.value)).toBe('{"after":2,"before":1}');
    expect(loaded.networkContent).toBe(true);
  }));

it("matches full replay through randomized appends, branch switches, and generation changes", () =>
  withSessionState("store-replay-differential", async ({ scope }) => {
    const admitted = <T>(operation: () => Promise<T>) =>
      withSelectedTranscriptReader(scope, operation, true);
    const keys = Array.from({ length: 6 }, (_, index) => `key-${index}`);
    const branches: string[] = [];
    let random = 695;
    const next = () => (random = (Math.imul(random, 1664525) + 1013904223) >>> 0);
    for (let step = 0; step < 36; step++) {
      await admitted(async () => {
        const manager = await SessionManager.openAsync(scope);
        if (step === 12 || step === 24) {
          const leaf = branches[step === 12 ? 3 : 8];
          assert(leaf);
          await manager.branchAsync(leaf);
        }
        const prior = run(manager);
        const priorCell = prior.cell();
        const before = await Promise.all(keys.map((key) => priorCell.load(key)));
        const set: Record<string, unknown> = {};
        const networkContent: Record<string, boolean> = {};
        const deleted: string[] = [];
        for (let index = 0; index < 3; index++) {
          const key = keys[next() % keys.length]!;
          set[key] = { step, payload: "🦞".repeat(next() % 256), nested: [null, next()] };
          networkContent[key] = next() % 2 === 0;
          if (next() % 3 === 0) {
            deleted.push(keys[next() % keys.length]!);
          }
        }
        await manager.appendCustomEntryAsync("openclaw.code-mode-store", {
          set,
          delete: deleted,
          networkContent,
        });
        branches.push(manager.getLeafId()!);
        const full = SessionManager.inMemory();
        for (const entry of manager.getBranch()) {
          if (entry.type === "custom") {
            await full.appendCustomEntryAsync(entry.customType, entry.data);
          }
        }
        const incremental = run(manager);
        const reference = run(full);
        const incrementalCell = incremental.cell();
        const referenceCell = reference.cell();
        expect(await Promise.all(keys.map((key) => incrementalCell.load(key)))).toEqual(
          await Promise.all(keys.map((key) => referenceCell.load(key))),
        );
        expect(await Promise.all(keys.map((key) => priorCell.load(key)))).toEqual(before);
        prior.close();
        incremental.close();
        reference.close();
      });
      if (step === 18) {
        await admitted(() =>
          withPreparedTranscriptCorrection(scope, async (correction) => {
            const entries = await correction.readEvents();
            const replacement = entries.slice();
            for (const [index, entry] of entries.entries()) {
              if (isRecord(entry) && entry.type === "custom") {
                replacement[index] = {
                  ...entry,
                  data: {
                    set: { "key-0": "rewritten" },
                    delete: [],
                    networkContent: { "key-0": true },
                  },
                };
              }
            }
            await correction.replaceEvents(replacement);
          }),
        );
        await admitted(async () => {
          const rewritten = run(await SessionManager.openAsync(scope));
          await expect(rewritten.cell().load("key-0")).resolves.toEqual({
            value: "rewritten",
            networkContent: true,
          });
          rewritten.close();
        });
      }
    }
  }));

it("matches full replay errors after a cached prefix, including later deletes of invalid history", () =>
  withSessionState("store-replay-errors", async ({ scope }) => {
    const value = "x".repeat(256 * 1024 - 2);
    const cases = [
      { set: {}, delete: [], networkContent: null },
      { set: { e: 1 }, delete: [], networkContent: {} },
      { set: { "": 1 }, delete: [], networkContent: { "": false } },
      { set: {}, delete: [1], networkContent: {} },
    ];
    await withSelectedTranscriptReader(
      scope,
      async () => {
        const manager = await SessionManager.openAsync(scope);
        await manager.appendCustomEntryAsync("openclaw.code-mode-store", {
          set: { a: value, b: value, c: value, d: value },
          delete: [],
          networkContent: { a: false, b: false, c: false, d: false },
        });
        const prefix = manager.getLeafId()!;
        const outcome = async (source: SessionManager) => {
          const owner = run(source);
          try {
            return await owner.cell().load("a");
          } catch (error) {
            assert(error instanceof Error);
            return {
              name: error.name,
              message: error.message,
              cause: error.cause instanceof Error ? [error.cause.name, error.cause.message] : null,
            };
          } finally {
            owner.close();
          }
        };
        for (const data of cases) {
          await manager.branchAsync(prefix);
          expect(await outcome(manager)).toEqual({ value, networkContent: false });
          await manager.appendCustomEntryAsync("openclaw.code-mode-store", data);
          await manager.appendCustomEntryAsync("openclaw.code-mode-store", {
            set: {},
            delete: ["a", "b", "c", "d", "e"],
            networkContent: {},
          });
          const full = SessionManager.inMemory();
          for (const entry of manager.getBranch()) {
            if (entry.type === "custom") {
              await full.appendCustomEntryAsync(entry.customType, entry.data);
            }
          }
          const expected = await outcome(full);
          expect(expected).toHaveProperty("message");
          expect(await outcome(manager)).toEqual(expected);
          expect(await outcome(manager)).toEqual(expected);
        }
      },
      true,
    );
  }));

it("keeps the projection unchanged after failed persistence and admits a later cell", async () => {
  const { manager, ...owner } = run();
  await saveCell(owner, "key", "original");
  const failed = owner.cell();
  await failed.save("key", "lost", true);
  vi.spyOn(manager, "appendCustomEntryAsync").mockRejectedValueOnce(new Error("disk unavailable"));
  await expect(failed.commit()).rejects.toThrow("disk unavailable");
  const next = owner.cell();
  await expect(next.load("key")).resolves.toEqual({ value: "original", networkContent: false });
  await next.save("key", "recovered", false);
  await next.commit();
  owner.close();
  await expect(run(manager).cell().load("key")).resolves.toMatchObject({ value: "recovered" });
  expect(manager.getEntries()).toHaveLength(2);
});

it("rechecks total capacity in commit order when cells buffered against the same projection", async () => {
  const { manager, ...owner } = run();
  const value = "x".repeat(256 * 1024 - 2);
  const seed = owner.cell();
  for (const key of ["a", "b", "c"]) {
    await seed.save(key, value, false);
  }
  await seed.commit();
  expect(manager.buildSessionContext().messages).toEqual([]);
  const first = owner.cell();
  const second = owner.cell();
  await first.save("d", value, false);
  await second.save("e", value, false);
  const commits = await Promise.allSettled([first.commit(), second.commit()]);
  expect(commits[0]?.status).toBe("fulfilled");
  expect(commits[1]).toMatchObject({ status: "rejected", reason: expect.any(RangeError) });
  owner.close();
  const reloaded = run(manager).cell();
  await expect(reloaded.load("d")).resolves.toMatchObject({ value });
  await expect(reloaded.load("e")).resolves.toEqual({ networkContent: false });
  expect(manager.getEntries()).toHaveLength(2);
});

it("names the largest stored keys when the store is full so a later cell can free space", async () => {
  const { manager, ...owner } = run();
  const turns = [
    ["quote-sheet", 240 * 1024],
    ["supplier-prices", 230 * 1024],
    ["order-draft", 200 * 1024],
    ["route-plan", 180 * 1024],
    ["notes", 150 * 1024],
    ["tiny", 10],
  ] as const;
  for (const [key, size] of turns) {
    await saveCell(owner, key, "x".repeat(size));
  }

  const blocked = owner.cell();
  const error = await blocked
    .save("latest", "y".repeat(64 * 1024), false)
    .catch((rejection: unknown) => rejection);
  expect(error).toBeInstanceOf(RangeError);
  const message = (error as RangeError).message;
  expect(message).toContain(
    'Stored keys, largest first: "quote-sheet" (241 KiB), "supplier-prices"',
  );
  expect(message).toContain('"tiny" (1 KiB)');
  expect(message).toContain("store(key, undefined)");

  const recovery = owner.cell();
  const [, largest] = /Stored keys, largest first: "([^"]+)"/.exec(message) ?? [];
  await recovery.delete(largest);
  await recovery.save("latest", "y".repeat(64 * 1024), false);
  await recovery.commit();
  owner.close();
  const reloaded = run(manager).cell();
  await expect(reloaded.load("latest")).resolves.toMatchObject({ value: "y".repeat(64 * 1024) });
  await expect(reloaded.load("quote-sheet")).resolves.toEqual({ networkContent: false });
});

it.each(["empty", "previously saved"])(
  "shows the keys still available to delete in a cell (initial store %s)",
  async (initial) => {
    const owner = run();
    const value = "x".repeat(256 * 1024 - 2);
    if (initial === "previously saved") {
      await saveCell(owner, "removed", value);
    }
    const cell = owner.cell();
    if (initial === "previously saved") {
      await cell.delete("removed");
    }
    for (const key of ["a", "b", "c", "d"]) {
      await cell.save(key, value, false);
    }

    const error = await cell.save("extra", true, false).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(RangeError);
    const message = (error as RangeError).message;
    expect(message).toContain('"d" (256 KiB)');
    expect(message).not.toContain('"removed"');
    expect(message).not.toContain('"extra"');
    await cell.delete("d");
    await cell.save("extra", true, false);
    await cell.commit();
    await expect(owner.cell().load("extra")).resolves.toMatchObject({ value: true });
  },
);

it.each([
  { networkIndex: 39, listed: true },
  { networkIndex: 0, listed: false },
])(
  "preserves network provenance for listed keys only (listed=$listed)",
  async ({ networkIndex, listed }) => {
    const owner = run();
    const seed = owner.cell();
    for (let index = 0; index < 40; index += 1) {
      await seed.save(`key-${index}`, "x".repeat(25 * 1024 + index), index === networkIndex);
    }
    await seed.commit();
    const error = await owner
      .cell()
      .save("more", "y".repeat(64 * 1024), false)
      .catch((rejection: unknown) => rejection);
    expect(error).toBeInstanceOf(RangeError);
    const message = (error as RangeError).message;
    expect(error).toMatchObject({ networkContent: listed });
    expect(message.match(/"key-\d+"/g)).toHaveLength(10);
    expect(message).toContain('"key-39"');
    expect(message).toMatch(/, and 30 more\.$/);
    owner.close();
  },
);

it("discards a completed cell's buffer when ownership closes before queued write admission", async () => {
  const { manager, ...owner } = run();
  const entered = createDeferred();
  const release = createDeferred();
  bindCodeModeSessionStore(owner.catalogRef, manager, async (operation) => {
    entered.resolve();
    await release.promise;
    return operation();
  });
  const cell = owner.cell();
  await cell.save("never-committed", true, false);
  const pending = cell.commit();
  try {
    await awaitGateBeforeSettlement(entered.promise, pending, "commit missed write admission");
    cell.close();
  } finally {
    release.resolve();
  }
  await expect(pending).rejects.toThrow("after the cell closed");
  expect(manager.getEntries()).toEqual([]);
  await expect(owner.cell().load("never-committed")).resolves.toEqual({ networkContent: false });
});

it("retires old accesses on catalog restriction while keeping the session available to new cells", async () => {
  const owner = run();
  await saveCell(owner, "retained", true);
  const old = owner.cell();
  await old.save("discarded", true, false);
  owner.catalogRef.current!.entries.push({
    id: "fixture",
    name: "fixture",
    source: "openclaw",
    description: "Fixture tool",
    tool: fakeTool("fixture", "Fixture tool"),
  });
  restrictToolSearchCatalog({ catalogRef: owner.catalogRef, allowedToolNames: new Set() });
  await expect(old.load("retained")).rejects.toThrow("active session-bound run");
  await expect(old.commit()).rejects.toThrow("active session-bound run");
  const next = owner.cell();
  await expect(next.load("retained")).resolves.toMatchObject({ value: true });
  await expect(next.load("discarded")).resolves.toEqual({ networkContent: false });
  await next.save("new", true, false);
  await next.commit();
  owner.close();
  await expect(owner.cell().load("new")).rejects.toThrow("active session-bound run");
});

it("encodes only the surviving value when replaying repeated writes to one key", async () => {
  const manager = SessionManager.inMemory();
  for (let index = 0; index < 100; index++) {
    await manager.appendCustomEntryAsync("openclaw.code-mode-store", {
      set: { key: { index } },
      delete: [],
      networkContent: { key: index % 2 === 0 },
    });
  }
  const stringify = vi.spyOn(codeModeJson, "stringifyCodeModeJsonSafe");
  await expect(run(manager).cell().load("key")).resolves.toEqual({
    value: { index: 99 },
    networkContent: false,
  });
  expect(stringify).toHaveBeenCalledTimes(1);
});

it.each(["value", "total"] as const)(
  "rejects final %s overflow but allows replay after its deletion",
  async (kind) => {
    const manager = SessionManager.inMemory();
    const set =
      kind === "value"
        ? { a: "x".repeat(256 * 1024) }
        : Object.fromEntries(
            ["a", "b", "c", "d", "e"].map((key) => [key, "x".repeat(256 * 1024 - 2)]),
          );
    await manager.appendCustomEntryAsync("openclaw.code-mode-store", {
      set,
      delete: [],
      networkContent: Object.fromEntries(Object.keys(set).map((key) => [key, false])),
    });
    await expect(run(manager).cell().load("a")).rejects.toMatchObject({
      message: "Code Mode session store replay failed; repair the session before using store/load.",
      cause: expect.any(RangeError),
    });
    await manager.appendCustomEntryAsync("openclaw.code-mode-store", {
      set: {},
      delete: Object.keys(set),
      networkContent: {},
    });
    await expect(run(manager).cell().load("a")).resolves.toEqual({ networkContent: false });
  },
);

it("checks total replay capacity after the whole entry, including deletions", async () => {
  const manager = SessionManager.inMemory();
  const value = "x".repeat(256 * 1024 - 2);
  await manager.appendCustomEntryAsync("openclaw.code-mode-store", {
    set: { a: value, b: value, c: value, d: value },
    delete: [],
    networkContent: { a: false, b: false, c: false, d: false },
  });
  await manager.appendCustomEntryAsync("openclaw.code-mode-store", {
    set: { e: value, a: value },
    delete: ["a", "a", "missing"],
    networkContent: { e: true, a: false },
  });
  const cell = run(manager).cell();
  await expect(cell.load("e")).resolves.toEqual({ value, networkContent: true });
  await expect(cell.load("a")).resolves.toEqual({ networkContent: false });
});

function turn(manager: SessionManager, participant?: string) {
  const catalogRef: ToolSearchCatalogRef = {
    current: { entries: [], counterScope: "store", searchCount: 0, describeCount: 0, callCount: 0 },
  };
  owners.push(catalogRef);
  bindCodeModeSessionStore(catalogRef, manager);
  const ctx = {
    catalogRef,
    sessionId: manager.getSessionId(),
    runId: `run-${owners.length}`,
    ...(participant && {
      pluginExecutionAuthority: createParticipationTestAuthority({
        kind: "send",
        profileId: participant,
        sessionKey: "agent:main:shared",
      }),
    }),
  };
  const cell = () => createCodeModeSessionStoreAccess(ctx, new AbortController().signal);
  return {
    cell,
    async save(key: string, value: unknown) {
      const access = cell();
      await access.save(key, value, false);
      await access.commit();
    },
    async load(key: string) {
      return (await cell().load(key)).value;
    },
  };
}

function storeEntries(manager: SessionManager) {
  return manager
    .getBranch()
    .flatMap((entry) =>
      entry.type === "custom" && entry.customType === CODE_MODE_STORE_CUSTOM_TYPE
        ? [entry.data]
        : [],
    );
}

it("gives the owner and each participant a separate namespace for the same keys", async () => {
  const manager = SessionManager.inMemory();
  await turn(manager).save("plan", "owner plan");
  await turn(manager, "alice").save("plan", "alice plan");
  await turn(manager, "bob").save("plan", "bob plan");
  await turn(manager, "alice").save("note", "alice only");

  await expect(turn(manager).load("plan")).resolves.toBe("owner plan");
  await expect(turn(manager, "alice").load("plan")).resolves.toBe("alice plan");
  await expect(turn(manager, "bob").load("plan")).resolves.toBe("bob plan");
  await expect(turn(manager).load("note")).resolves.toBeUndefined();
  await expect(turn(manager, "bob").load("note")).resolves.toBeUndefined();

  const alice = turn(manager, "alice").cell();
  await alice.delete("plan");
  await alice.commit();
  await expect(turn(manager).load("plan")).resolves.toBe("owner plan");
  await expect(turn(manager, "bob").load("plan")).resolves.toBe("bob plan");
  await expect(turn(manager, "alice").load("plan")).resolves.toBeUndefined();

  expect(storeEntries(manager)).toEqual([
    { set: { plan: "owner plan" }, delete: [], networkContent: { plan: false } },
    {
      set: { plan: "alice plan" },
      delete: [],
      networkContent: { plan: false },
      participantProfileId: "alice",
    },
    {
      set: { plan: "bob plan" },
      delete: [],
      networkContent: { plan: false },
      participantProfileId: "bob",
    },
    {
      set: { note: "alice only" },
      delete: [],
      networkContent: { note: false },
      participantProfileId: "alice",
    },
    { set: {}, delete: ["plan"], networkContent: {}, participantProfileId: "alice" },
  ]);
});

it("charges the total capacity to each person separately", async () => {
  const manager = SessionManager.inMemory();
  const quarter = "x".repeat(250 * 1024);
  const alice = turn(manager, "alice").cell();
  for (const key of ["a", "b", "c", "d"]) {
    await alice.save(key, quarter, false);
  }
  await alice.commit();
  await expect(turn(manager, "alice").save("e", quarter)).rejects.toThrow(RangeError);

  await turn(manager).save("owner", quarter);
  await expect(turn(manager).load("owner")).resolves.toBe(quarter);
});

it("loads owner values saved before namespaces existed and keeps them from participants", () =>
  withSessionState("store-participant-legacy", async ({ scope }) => {
    const admitted = <T>(operation: () => Promise<T>) =>
      withSelectedTranscriptReader(scope, operation, true);
    await admitted(async () => {
      const manager = await SessionManager.openAsync(scope);
      await manager.appendCustomEntryAsync(CODE_MODE_STORE_CUSTOM_TYPE, {
        set: { saved: { before: true } },
        delete: [],
        networkContent: { saved: true },
      });
    });

    await admitted(async () => {
      const manager = await SessionManager.openAsync(scope);
      await expect(turn(manager).cell().load("saved")).resolves.toEqual({
        value: { before: true },
        networkContent: true,
      });
      await expect(turn(manager, "alice").load("saved")).resolves.toBeUndefined();
      await turn(manager, "alice").save("saved", "alice value");
    });

    await admitted(async () => {
      const manager = await SessionManager.openAsync(scope);
      await expect(turn(manager).load("saved")).resolves.toEqual({ before: true });
      await expect(turn(manager, "alice").load("saved")).resolves.toBe("alice value");
    });
  }));

it.each(["reset", "delete"])(
  "clears every namespace when %s replaces the session transcript",
  (lifecycle) =>
    withSessionState(`store-participant-${lifecycle}`, async ({ scope }) => {
      const admitted = <T>(target: typeof scope, operation: () => Promise<T>) =>
        withSelectedTranscriptReader(target, operation, true);
      await admitted(scope, async () => {
        const manager = await SessionManager.openAsync(scope);
        await turn(manager).save("key", "owner");
        await turn(manager, "alice").save("key", "alice");
      });

      const target = { canonicalKey: scope.sessionKey, storeKeys: [scope.sessionKey] };
      let next = scope;
      if (lifecycle === "reset") {
        next = { ...scope, sessionId: "store-participant-reset-next" };
        await resetSessionEntryLifecycle({
          agentId: scope.agentId,
          storePath: scope.storePath,
          target,
          buildNextEntry: () => ({ sessionId: next.sessionId, updatedAt: 2 }),
        });
      } else {
        await deleteSessionEntryLifecycle({
          agentId: scope.agentId,
          storePath: scope.storePath,
          target,
          archiveTranscript: false,
          deleteTranscriptWithoutArchive: true,
        });
        await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 2 });
      }

      await admitted(next, async () => {
        const manager = await SessionManager.openAsync(next);
        await expect(turn(manager).load("key")).resolves.toBeUndefined();
        await expect(turn(manager, "alice").load("key")).resolves.toBeUndefined();
      });
    }),
);
