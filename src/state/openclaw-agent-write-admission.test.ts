import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { isMainThread, threadId } from "node:worker_threads";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { runNodeScript } from "../../test/helpers/run-node-script.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { runWithSqliteDatabaseAdmissionTurn as nativeTurn } from "../infra/sqlite-database-admission-turn.js";
import { withSqliteDatabaseAdmissionExchange as withExchange } from "../infra/sqlite-database-admission.js";
import { withSqliteReaderOwner } from "../infra/sqlite-reader-lifecycle.js";
import { readDatabasePathIdentitySync } from "../infra/sqlite-worker-identity.js";
import { trackWorkerRequest } from "../infra/worker-request-diagnostics.js";
import * as logging from "../logging/logger.js";
import { runOutsideStoreWriterContext } from "../shared/store-writer-queue.js";
import { createNodeEvalArgs } from "../test-utils/node-process.js";
import { agentDatabaseWriteAdmissionState } from "./openclaw-agent-write-admission-state.js";
import {
  hasOpenClawAgentExclusiveWriteAdmission,
  runOpenClawAgentWorkerWrite as workerWrite,
  runOpenClawAgentBoardReadAdmission as boardRead,
  runOpenClawAgentPathWriteAdmission as pathWrite,
  runOpenClawAgentPreparedWriteAdmission as preparedWrite,
  runOpenClawAgentWriteAdmission as write,
  runOpenClawAgentWriteAdmissions as writeMany,
} from "./openclaw-agent-write-admission.js";

const slowMessage = "slow agent database reservation";
function warning(fields: Record<string, unknown>) {
  return [expect.objectContaining(fields), slowMessage];
}
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

function makeFixture(agentId = "usage", filename = "agent.sqlite") {
  const root = tempDirs.make("agent-admission-");
  const options = { agentId, path: path.join(root, filename) };
  const entered = createDeferred();
  const release = createDeferred();
  const order: string[] = [];
  const hold = () => {
    entered.resolve();
    return release.promise;
  };
  const record = (value: string) => async () => {
    order.push(value);
  };
  return { root, options, entered, release, order, hold, record };
}

it("reserves a cold worker write without synchronous filesystem calls", async () => {
  const { options } = makeFixture();
  const stat = vi.spyOn(fs, "statSync");
  const realpath = vi.spyOn(fs.realpathSync, "native");
  syncBuiltinESMExports();
  try {
    await workerWrite(options, async () => {});
    expect(stat.mock.calls.length + realpath.mock.calls.length).toBe(0);
  } finally {
    stat.mockRestore();
    realpath.mockRestore();
    syncBuiltinESMExports();
  }
});

it("refuses a replaced file when a captured worker reservation enters its queue", async () => {
  const { root, options, entered, release, hold } = makeFixture();
  fs.writeFileSync(options.path, "original");
  const held = workerWrite(options, hold);
  await entered.promise;
  const captured = createDeferred();
  const stat = fsPromises.stat;
  let observations = 0;
  const lookup = vi.spyOn(fsPromises, "stat").mockImplementation(async (...args) => {
    const result = await Reflect.apply(stat, fsPromises, args);
    if (args[0] === options.path && ++observations === 2) {
      captured.resolve();
    }
    return result;
  });
  syncBuiltinESMExports();
  const run = vi.fn(async () => {});
  const queued = workerWrite(options, run);
  const refused = expect(queued).rejects.toThrow("database target changed");
  try {
    await awaitGateBeforeSettlement(captured.promise, queued, "Identity was not captured");
    const replacement = path.join(root, "replacement.sqlite");
    fs.writeFileSync(replacement, "replacement");
    fs.renameSync(replacement, options.path);
    release.resolve();
    await Promise.all([held, refused]);
    expect(run).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await Promise.allSettled([held, queued]);
    lookup.mockRestore();
    syncBuiltinESMExports();
  }
});

it("preserves a worker callback's admitted completion after its path is replaced", async () => {
  const { root, options } = makeFixture();
  fs.writeFileSync(options.path, "original");
  await expect(
    workerWrite(options, async () => {
      await Promise.resolve();
      const replacement = path.join(root, "replacement.sqlite");
      fs.writeFileSync(replacement, "replacement");
      fs.renameSync(replacement, options.path);
      return "completed";
    }),
  ).resolves.toBe("completed");
});

it("orders unresolved aliases without holding unrelated writers behind their operation", async ({
  signal,
}) => {
  const { root, options, entered, release, order, hold, record } = makeFixture();
  const alias = path.join(root, "alias.sqlite");
  fs.writeFileSync(options.path, "original");
  fs.symlinkSync(options.path, alias);
  const independent = { ...options, path: path.join(root, "other", "agent.sqlite") };
  const lookupEntered = createDeferred();
  const releaseLookup = createDeferred();
  const stat = fsPromises.stat;
  let waiting = false;
  const lookup = vi.spyOn(fsPromises, "stat").mockImplementation(async (...args) => {
    if (!waiting && args[0] === alias) {
      waiting = true;
      lookupEntered.resolve();
      await releaseLookup.promise;
    }
    return Reflect.apply(stat, fsPromises, args);
  });
  syncBuiltinESMExports();
  const first = workerWrite({ ...options, path: alias }, async () => {
    order.push("first");
    await hold();
  });
  const second = workerWrite(options, record("second"));
  const other = workerWrite(independent, record("independent"));
  try {
    await awaitGateBeforeSettlement(lookupEntered.promise, first, "Lookup did not yield");
    expect(order).toEqual([]);
    releaseLookup.resolve();
    await withinTest(entered.promise, signal);
    await withinTest(other, signal);
    expect(order).toHaveLength(2);
    expect(order).toEqual(expect.arrayContaining(["first", "independent"]));
    release.resolve();
    await Promise.all([first, second]);
    expect(order.at(-1)).toBe("second");
  } finally {
    releaseLookup.resolve();
    release.resolve();
    await Promise.allSettled([first, second, other]);
    lookup.mockRestore();
    syncBuiltinESMExports();
  }
});

it("reserves selected physical writers in invocation order through selector discovery", async ({
  signal,
}) => {
  const { root, options, entered, release, order, hold, record } = makeFixture();
  const identity = readDatabasePathIdentitySync(options.path);
  const selected = { options, identity, selected: true };
  const stat = vi.spyOn(fs, "statSync");
  const realpath = vi.spyOn(fs.realpathSync, "native");
  syncBuiltinESMExports();
  const discovered = createDeferred();
  const first = preparedWrite(
    async () => {
      await discovered.promise;
      return selected;
    },
    async (source) => {
      expect(source).toBe(selected);
      order.push("first");
      await hold();
    },
  );
  const second = workerWrite(options, record("second"));
  const independent = workerWrite(
    { ...options, path: path.join(root, "independent.sqlite") },
    record("independent"),
  );
  try {
    await Promise.resolve();
    expect(order).toEqual([]);
    discovered.resolve();
    await withinTest(entered.promise, signal);
    await withinTest(independent, signal);
    expect(order).toEqual(expect.arrayContaining(["first", "independent"]));
    release.resolve();
    await Promise.all([first, second]);
    expect(order.at(-1)).toBe("second");
    expect(stat.mock.calls.length + realpath.mock.calls.length).toBe(0);
  } finally {
    discovered.resolve();
    release.resolve();
    await Promise.allSettled([first, second, independent]);
    stat.mockRestore();
    realpath.mockRestore();
    syncBuiltinESMExports();
  }
});

it.each(["failed", "cancelled"] as const)(
  "advances a %s discovery without letting its follower overtake the predecessor",
  async (outcome) => {
    const { options, order, record } = makeFixture();
    const entered = createDeferred();
    const release = createDeferred();
    const stat = fsPromises.stat;
    const failure = new Error("discovery refused");
    let waiting = false;
    const lookup = vi.spyOn(fsPromises, "stat").mockImplementation(async (...args) => {
      if (!waiting && args[0] === options.path) {
        waiting = true;
        entered.resolve();
        await release.promise;
        if (outcome === "failed") {
          throw failure;
        }
      }
      return Reflect.apply(stat, fsPromises, args);
    });
    syncBuiltinESMExports();
    const controller = new AbortController();
    const first = workerWrite(options, record("first"));
    const firstResult = first.catch((error: unknown) => error);
    const middle = workerWrite(options, record("middle"), undefined, controller.signal);
    const middleResult = middle.catch((error: unknown) => error);
    const last = workerWrite(options, record("last"));
    try {
      await awaitGateBeforeSettlement(entered.promise, first, "Lookup did not yield");
      if (outcome === "cancelled") {
        controller.abort(failure);
      }
      await Promise.resolve();
      expect(order).toEqual([]);
      release.resolve();
      expect(await firstResult).toBe(outcome === "failed" ? failure : undefined);
      expect(await middleResult).toBe(outcome === "cancelled" ? failure : undefined);
      await last;
      expect(order).toEqual(outcome === "failed" ? ["middle", "last"] : ["first", "last"]);
    } finally {
      release.resolve();
      await Promise.allSettled([first, middle, last]);
      lookup.mockRestore();
      syncBuiltinESMExports();
    }
  },
);

it("overlaps Board reads with transcript writes while retaining exclusive mutation order", async ({
  signal,
}) => {
  const { options, order, record } = makeFixture("main");
  const writerEntered = createDeferred();
  const releaseWriter = createDeferred();
  const readEntered = createDeferred();
  const releaseRead = createDeferred();
  const writer = workerWrite(
    options,
    async () => {
      writerEntered.resolve();
      await releaseWriter.promise;
      order.push("transcript");
    },
    undefined,
    undefined,
    undefined,
    undefined,
    "transcript-only",
  );
  await writerEntered.promise;
  const read = boardRead(options, async () => {
    readEntered.resolve();
    await releaseRead.promise;
    order.push("read");
  });
  const mutation = workerWrite(options, record("mutation settled"));
  const following = boardRead(options, record("following read"));
  try {
    await withinTest(readEntered.promise, signal);
    releaseWriter.resolve();
    await writer;
    expect(order).toEqual(["transcript"]);
    releaseRead.resolve();
    await Promise.all([read, mutation, following]);
    expect(order).toEqual(["transcript", "read", "mutation settled", "following read"]);
  } finally {
    releaseWriter.resolve();
    releaseRead.resolve();
    await Promise.allSettled([writer, read, mutation, following]);
  }
});

it("orders Board reads after a reserved terminal write without serializing independent writes or snapshots", async ({
  signal,
}) => {
  const { root, options, entered, release, order, record } = makeFixture();
  const terminal = (key: string, run: () => Promise<void>) =>
    workerWrite(options, run, undefined, signal, undefined, undefined, undefined, {
      kind: "terminal-cancellation",
      sessionId: key,
      sessionKey: `agent:main:${key}`,
      lane: { canUsePeer: true, index: undefined, acquire() {}, assertCurrent() {}, release() {} },
    });
  const first = terminal("first", async () => {
    entered.resolve();
    await release.promise;
    order.push("terminal");
  });
  let ordered: Promise<void> | undefined;
  try {
    await withinTest(
      awaitGateBeforeSettlement(entered.promise, first, "terminal write did not enter"),
      signal,
    );
    await withinTest(terminal("independent", record("peer")), signal);
    ordered = boardRead(options, record("ordered"));
    await withinTest(boardRead(options, record("snapshot"), true), signal);
    await withinTest(
      write({ ...options, path: path.join(root, "other.sqlite") }, async () => {}),
      signal,
    );
    expect(order).toEqual(["peer", "snapshot"]);
    release.resolve();
    await Promise.all([first, ordered]);
    expect(order).toEqual(["peer", "snapshot", "terminal", "ordered"]);
  } finally {
    release.resolve();
    await Promise.allSettled([first, ordered]);
  }
});

it.each(["single", "batch"] as const)(
  "lets a cold native task finish its background write before a %s foreground reservation",
  async (kind) =>
    withExchange(
      () => [],
      async () => {
        const { root, options, entered, order, record } = makeFixture("usage", "z/agent.sqlite");
        const earlier = { agentId: "earlier", path: path.join(root, "a", "agent.sqlite") };
        const requestPrune = createDeferred();
        const releaseTurn = createDeferred();
        let pruning: Promise<void> | undefined;
        const native = nativeTurn([options.path], async () => {
          entered.resolve();
          await requestPrune.promise;
          pruning = workerWrite(options, record("prune"), undefined, undefined, "background");
          await Promise.race([pruning, releaseTurn.promise]);
        });
        await entered.promise;
        let foregroundEntered = false;
        const prepare = () => {
          foregroundEntered = true;
          return nativeTurn([options.path], record("foreground"));
        };
        const foreground =
          kind === "single" ? write(options, prepare) : writeMany([earlier, options], prepare);
        try {
          await Promise.resolve();
          expect(foregroundEntered).toBe(false);
          requestPrune.resolve();
          await Promise.all([native, foreground]);
          expect(order).toEqual(["prune", "foreground"]);
        } finally {
          releaseTurn.resolve();
          requestPrune.resolve();
          await Promise.allSettled([native, foreground]);
          await pruning;
        }
      },
    ),
);

it.each([false, true])(
  "defers background writes behind later foreground work (abort=%s)",
  async (abort) => {
    const { options, entered, release, order, hold, record } = makeFixture();
    const controller = new AbortController();
    const reason = new Error("closed");
    const held = workerWrite(options, async () => {
      order.push("held");
      await hold();
    });
    await entered.promise;
    const background = workerWrite(
      options,
      record("background"),
      undefined,
      controller.signal,
      "background",
    );
    const foreground = workerWrite(options, record("foreground"));
    const outcome = abort ? expect(background).rejects.toBe(reason) : background;
    try {
      if (abort) {
        controller.abort(reason);
      }
      release.resolve();
      await Promise.all([held, foreground, outcome]);
      expect(order).toEqual(abort ? ["held", "foreground"] : ["held", "foreground", "background"]);
    } finally {
      release.resolve();
      await Promise.allSettled([held, foreground, background]);
    }
  },
);

it("gives aged background writes and their remaining cleanup a FIFO place before the queue empties", async () => {
  const { options, entered, release, order, hold, record } = makeFixture();
  const held = workerWrite(options, hold);
  await entered.promise;
  const budget = { deferredMs: 0 };
  const backgroundTiming = {};
  const cleanupTiming = {};
  const background = workerWrite(
    options,
    record("background"),
    backgroundTiming,
    undefined,
    budget,
  );
  const early = workerWrite(options, record("early"));
  try {
    await delay(5_500);
    const cleanup = workerWrite(options, record("cleanup"), cleanupTiming, undefined, budget);
    const late = workerWrite(options, record("late"));
    release.resolve();
    await Promise.all([held, early, background, cleanup, late]);
    expect(order).toEqual(["early", "background", "cleanup", "late"]);
    expect(backgroundTiming).toHaveProperty("backgroundDeferralMs", budget.deferredMs);
    expect(cleanupTiming).not.toHaveProperty("backgroundDeferralMs");
  } finally {
    release.resolve();
    await Promise.allSettled([held, early, background]);
  }
});

it.each(["write", "replace", "remove"] as const)(
  "revalidates the captured file after an awaited %s",
  async (change) => {
    const root = tempDirs.make("openclaw-write-identity-");
    const pathname = path.join(root, "agent.sqlite");
    fs.writeFileSync(pathname, "original");
    await pathWrite(pathname, async (_identity, assertCurrent) => {
      await Promise.resolve();
      if (change === "write") {
        fs.writeFileSync(pathname, "updated");
        expect(assertCurrent).not.toThrow();
      } else if (change === "replace") {
        const replacement = path.join(root, "replacement.sqlite");
        fs.writeFileSync(replacement, "replacement");
        fs.renameSync(replacement, pathname);
        expect(assertCurrent).toThrow("database target changed");
      } else {
        fs.unlinkSync(pathname);
        expect(assertCurrent).toThrow();
      }
    });
  },
);

it("keeps a missing reservation current when its database is created", async () => {
  const pathname = path.join(tempDirs.make("openclaw-write-create-"), "agent.sqlite");
  await pathWrite(pathname, async (_identity, assertCurrent) => {
    await Promise.resolve();
    fs.writeFileSync(pathname, "created");
    expect(assertCurrent).not.toThrow();
  });
});

it("reserves an admitted database without filesystem probes and refuses a replacement owner", async ({
  signal,
}) => {
  const { options } = makeFixture();
  const result = await runNodeScript(
    createNodeEvalArgs(
      `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { openNodeSqliteDatabase } from ${JSON.stringify(new URL("../infra/node-sqlite.ts", import.meta.url).href)};
    import { runWithSqliteDatabaseAdmissionTurn } from ${JSON.stringify(new URL("../infra/sqlite-database-admission-turn.ts", import.meta.url).href)};
    import { admitSqliteSchema } from ${JSON.stringify(new URL("../infra/sqlite-schema-facts.ts", import.meta.url).href)};
    import { readDatabasePathIdentitySync } from ${JSON.stringify(new URL("../infra/sqlite-worker-identity.ts", import.meta.url).href)};
    import { runOpenClawAgentPathWriteAdmission, runOpenClawAgentWriteAdmissions, runOpenClawAgentPreparedWriteAdmission } from ${JSON.stringify(new URL("./openclaw-agent-write-admission.ts", import.meta.url).href)};
    const pathname = ${JSON.stringify(options.path)};
    using database = openNodeSqliteDatabase(pathname);
    database.exec("CREATE TABLE proof(value INTEGER)");
    admitSqliteSchema(database);
    const expected = readDatabasePathIdentitySync(pathname);
    const other = { agentId: "other", path: pathname + ".other" };
    using otherDatabase = openNodeSqliteDatabase(other.path);
    otherDatabase.exec("CREATE TABLE proof(value INTEGER)");
    admitSqliteSchema(otherDatabase);
    const agent = { agentId: "usage", path: pathname };
    async function assertFollowerStart(immediate, message) {
      let started = false;
      const follower = runWithSqliteDatabaseAdmissionTurn([pathname], async () => {
        started = true;
      });
      assert.equal(started, immediate, message);
      await follower;
      assert.ok(started);
    }
    const warm = runOpenClawAgentWriteAdmissions([agent, other], () => "warm");
    await assertFollowerStart(true, "warm batch must not enqueue discovery");
    assert.equal(await warm, "warm");
    const explicit = runOpenClawAgentWriteAdmissions([{ ...agent, readIdentity: expected }, other], () => "prepared");
    await assertFollowerStart(false, "explicit read identity must still enqueue discovery");
    assert.equal(await explicit, "prepared");
    let calls = 0;
    for (const [owner, name] of [[fs, "statSync"], [fs.realpathSync, "native"]]) {
      const original = owner[name];
      owner[name] = (...args) => { calls++; return original(...args); };
    }
    syncBuiltinESMExports();
    await runOpenClawAgentPathWriteAdmission(pathname, async (identity, assertCurrent) => {
      assert.deepEqual(identity, expected);
      await Promise.resolve();
      assertCurrent();
      await runOpenClawAgentWriteAdmissions([{ agentId: "usage", path: pathname }], () => {
        assert.equal(calls, 0, "warm batch must reuse its admitted identity");
      });
      assert.equal(calls, 0, "warm reservation must not probe the filesystem");
      database.close();
      fs.renameSync(pathname, pathname + ".retired");
      using replacement = openNodeSqliteDatabase(pathname);
      assert.throws(assertCurrent, /database target changed/);
      replacement.exec("CREATE TABLE successor(value INTEGER)");
      admitSqliteSchema(replacement);
      let entered = false;
      await assert.rejects(runOpenClawAgentPreparedWriteAdmission(
        async () => ({ options: { agentId: "usage", path: pathname }, identity: expected }),
        () => { entered = true; replacement.exec("INSERT INTO successor VALUES (1)"); },
        true,
      ), /Agent database target changed before write admission/);
      assert.equal(entered, false, "prepared original file must not adopt the admitted successor");
      assert.equal(replacement.prepare("SELECT COUNT(*) AS count FROM successor").get().count, 0);
    });
  `,
      { imports: [import.meta.resolve("tsx/esm")] },
    ),
    process.env,
    undefined,
    { signal },
  );
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
});

it.each(["symlink", "hardlink"] as const)(
  "borrows one foreground admission for %s aliases without admitting a worker reservation",
  async (kind) => {
    const { options, root } = makeFixture();
    fs.writeFileSync(options.path, "database");
    const aliasDirectory = path.join(root, "alias");
    const alias = {
      ...options,
      path:
        kind === "symlink"
          ? path.join(aliasDirectory, path.basename(options.path))
          : path.join(root, "alias.sqlite"),
    };
    if (kind === "symlink") {
      fs.symlinkSync(root, aliasDirectory, process.platform === "win32" ? "junction" : "dir");
    } else {
      fs.linkSync(options.path, alias.path);
    }
    await write(options, async () => {
      expect(await writeMany([alias, options], () => "read complete")).toBe("read complete");
    });
    await workerWrite(options, async () => {
      await expect(writeMany([alias, options], () => "unsafe read")).rejects.toThrow(
        "cannot reenter an active SQLite writer admission",
      );
    });
    const distinct = { ...options, path: path.join(root, "distinct.sqlite") };
    fs.writeFileSync(distinct.path, "other database");
    await write(options, async () => {
      await expect(writeMany([options, distinct], () => "unsafe read")).rejects.toThrow(
        "cannot reenter an active SQLite writer admission",
      );
    });
  },
);

it.each([
  { count: 773, outcome: "ok" },
  { count: 5_000, outcome: "error" },
] as const)(
  "reserves $count agents without overflowing and preserves $outcome settlement",
  async ({ count, outcome }) => {
    const root = tempDirs.make("openclaw-fleet-admission-");
    const options = Array.from({ length: count }, (_, index) => ({
      agentId: `agent-${index}`,
      path: path.join(root, `${String(index).padStart(4, "0")}.sqlite`),
    }));
    const first = expectDefined(options[0], "first database");
    const last = expectDefined(options.at(-1), "last database");
    const caller = new AsyncLocalStorage<string>();
    const entered = createDeferred();
    const release = createDeferred();
    const failure = new Error("fleet read failed");
    const order: string[] = [];
    const batch = caller.run("fleet-reader", () =>
      writeMany(options, async () => {
        expect(caller.getStore()).toBe("fleet-reader");
        await write(first, () => order.push("reentrant"), true);
        entered.resolve();
        await release.promise;
        order.push("settled");
        if (outcome === "error") {
          throw failure;
        }
        return "read complete";
      }),
    );
    const observed = batch.then(
      (value) => value,
      (error: unknown) => error,
    );
    const follower = write(last, () => order.push("follower"));
    try {
      await awaitGateBeforeSettlement(entered.promise, batch, "Fleet read did not enter");
      expect(order).toEqual(["reentrant"]);
      release.resolve();
      expect(await observed).toBe(outcome === "error" ? failure : "read complete");
      await follower;
      expect(order).toEqual(["reentrant", "settled", "follower"]);
    } finally {
      release.resolve();
      await Promise.allSettled([batch, follower]);
    }
  },
);

it("releases earlier reservations when a later database path is invalid", async () => {
  const root = tempDirs.make("openclaw-partial-admission-");
  const first = { agentId: "first", path: path.join(root, "a.sqlite") };
  const invalid = { agentId: "invalid", path: path.join(root, "z.sqlite") };
  fs.mkdirSync(invalid.path);
  const run = vi.fn();
  const batch = writeMany([first, invalid], run);
  const rejected = expect(batch).rejects.toThrow("must identify a regular file");
  const follower = write(first, () => "released");
  await rejected;
  expect(run).not.toHaveBeenCalled();
  expect(await follower).toBe("released");
});

it("keeps a worker active when an earlier nested read finishes first", async () => {
  const { options, hold, entered, release } = makeFixture();
  const workerEntered = createDeferred();
  const releaseWorker = createDeferred();
  await write(options, async () => {
    const read = writeMany([options], hold);
    await awaitGateBeforeSettlement(entered.promise, read, "Read did not enter");
    const worker = workerWrite(options, () => {
      workerEntered.resolve();
      return releaseWorker.promise;
    });
    try {
      await awaitGateBeforeSettlement(workerEntered.promise, worker, "Worker did not enter");
      release.resolve();
      await read;
      await expect(writeMany([options], () => "unexpected")).rejects.toThrow(
        "Session read batch cannot reenter an active SQLite writer admission",
      );
    } finally {
      release.resolve();
      releaseWorker.resolve();
      await Promise.all([read, worker]);
    }
    const timing = {};
    await write(options, () => undefined, true, timing);
    expect(timing).toMatchObject({ holderAtEnqueue: { operation: "direct" } });
    await expect(writeMany([options], () => "released")).resolves.toBe("released");
  });
});

it.each(["worker", "multiple stores"] as const)(
  "identifies the inherited %s admission when refusing a nested session read",
  async (kind) => {
    const { options } = makeFixture(
      "usage",
      path.join(...Array.from({ length: 12 }, () => "long-directory"), "agent.sqlite"),
    );
    const second = { ...options, path: path.join(path.dirname(options.path), "second.sqlite") };
    let now = 100;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const consume = vi.fn();
    const run = async () => {
      const request = trackWorkerRequest("sqlite_writer", "session.entry.patch.commit");
      request.started();
      const privateRequest = trackWorkerRequest("sqlite_writer", "private-command-payload");
      privateRequest.started();
      await Promise.resolve();
      now = 350;
      const error = await writeMany(
        kind === "worker" ? [options] : [options, second],
        consume,
      ).then(
        () => undefined,
        (cause: unknown) => cause,
      );
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain(
        "Session read batch cannot reenter an active SQLite writer admission",
      );
      const fields: unknown = JSON.parse(String(error).slice(String(error).indexOf("{")));
      expect(fields).toMatchObject({
        operation: kind === "worker" ? "worker" : "direct",
        ageMs: 250,
        threadId,
        isMainThread,
        database: expect.stringContaining("agent.sqlite"),
        ...(kind === "worker"
          ? { workerOperations: ["session.entry.patch.commit", "other"] }
          : { caller: "session-manager.write" }),
      });
      expect(String(error)).not.toContain(path.dirname(options.path));
      expect(String(error).length).toBeLessThan(600);
      expect(String(error)).not.toContain("private-command-payload");
      expect(consume).not.toHaveBeenCalled();
      request.completed();
      privateRequest.completed();
    };
    if (kind === "worker") {
      await workerWrite(options, run);
    } else {
      await write(options, run, false, undefined, undefined, "session-manager.write");
    }
    await expect(writeMany([options], () => "released")).resolves.toBe("released");
  },
);

function fixture() {
  const base = makeFixture("synthetic-private-agent", "private.sqlite");
  const clock = { now: 0 };
  vi.spyOn(performance, "now").mockImplementation(() => clock.now);
  const warnings: unknown[][] = [];
  const getChildLogger = logging.getChildLogger;
  vi.spyOn(logging, "getChildLogger").mockImplementation((...args) => {
    const logger = getChildLogger(...args);
    vi.spyOn(logger, "warn").mockImplementation((...values) => {
      warnings.push(values);
      return undefined;
    });
    return logger;
  });
  return { ...base, clock, warnings };
}

it.each([
  ["direct", "ok", "write"],
  ["direct", "error", "write"],
  ["worker", "error", "write"],
  ["worker", "ok", "prepared-read"],
] as const)(
  "reports the slow %s holder after %s settlement to queued %s",
  async (kind, outcome, follower) => {
    const { options, clock, warnings, entered, release, order, hold } = fixture();
    const releaseFollower = createDeferred();
    const failure = new Error("synthetic-private-error");
    const value = { result: "synthetic-private-result" };
    const controller = new AbortController();
    const reserve = (run: () => Promise<typeof value>, holder = false) =>
      kind === "worker"
        ? workerWrite(options, run, undefined, holder ? controller.signal : undefined)
        : write(
            options,
            run,
            false,
            undefined,
            undefined,
            holder ? "session-manager.write" : undefined,
          );
    const observations: unknown[] = [];
    const diagnostics = channel("openclaw.agent-database.reservation");
    const observe = (observation: unknown) => {
      observations.push(observation);
    };
    diagnostics.subscribe(observe);
    const first = withSqliteReaderOwner(
      { operation: "synthetic-private-operation", ownerKind: "main" },
      () =>
        reserve(async () => {
          order.push("holder");
          const request =
            kind === "worker"
              ? trackWorkerRequest("sqlite_writer", "session.entry.patch.commit")
              : undefined;
          request?.started(73);
          await hold();
          request?.completed();
          if (kind === "worker") {
            controller.signal.throwIfAborted();
          }
          if (outcome === "error") {
            throw failure;
          }
          return value;
        }, true),
    );
    const settled = first.then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    await entered.promise;
    clock.now = 100;
    const follow = async () => {
      order.push("follower");
      await releaseFollower.promise;
      clock.now += 25;
      return value;
    };
    const followerOperation = follower === "prepared-read" ? "ordered-read" : kind;
    const next =
      follower === "prepared-read"
        ? writeMany(
            [{ ...options, readIdentity: readDatabasePathIdentitySync(options.path) }],
            follow,
          )
        : reserve(follow);
    try {
      if (kind === "worker" && outcome === "error") {
        controller.abort(failure);
      }
      expect(order).toEqual(["holder"]);
      clock.now = 1_600;
      release.resolve();
      const observed = await settled;
      expect("error" in observed ? observed.error : observed.result).toBe(
        outcome === "error" ? failure : value,
      );
      releaseFollower.resolve();
      expect(await next).toBe(value);
      expect(order).toEqual(["holder", "follower"]);
      expect(warnings).toEqual([
        warning({
          operation: kind,
          outcome,
          database: path.basename(options.path),
          writerExecutionMs: 1_600,
          reentrant: false,
          ...(kind === "direct" ? { caller: "session-manager.write" } : {}),
        }),
        warning({
          operation: followerOperation,
          outcome: "ok",
          queueWaitMs: 1_500,
          writerExecutionMs: 25,
          blockingOperation: kind,
          holderAtEnqueue: {
            operation: kind === "direct" ? "session-manager.write" : "session.entry.patch.commit",
            threadId: kind === "direct" ? threadId : 73,
            heldMs: 100,
          },
          ...(kind === "direct"
            ? { blockingCaller: "session-manager.write" }
            : { blockingWorkerOperations: ["session.entry.patch.commit"] }),
        }),
      ]);
      expect(JSON.stringify(warnings)).not.toContain("synthetic-private");
      expect(JSON.stringify(warnings)).not.toContain(options.path);
      expect(observations).toEqual([
        warnings[0]![0],
        expect.objectContaining({ operation: followerOperation, writerExecutionMs: 25 }),
      ]);
      expect(JSON.stringify(observations)).not.toContain("synthetic-private");
    } finally {
      release.resolve();
      releaseFollower.resolve();
      await Promise.allSettled([first, next]);
      diagnostics.unsubscribe(observe);
    }
  },
);

it("attributes a reentrant Worker reservation without letting foreground callbacks borrow it", async () => {
  const { options, clock, warnings, order } = fixture();
  let follower: Promise<void> | undefined;
  await write(options, async () => {
    await workerWrite(options, async () => {
      follower = write(
        options,
        () => {
          order.push("follower");
        },
        true,
      );
      const request = trackWorkerRequest("sqlite_writer", "session.entry.patch.commit");
      request.started();
      clock.now = 1_000;
      request.completed();
      await Promise.resolve();
      order.push("worker settled");
    });
    order.push("holder settled");
  });
  await follower;
  expect(order).toEqual(["worker settled", "holder settled", "follower"]);
  expect(warnings.at(-1)).toEqual(
    warning({
      queueWaitMs: 1_000,
      writerExecutionMs: 0,
      blockingOperation: "worker",
      blockingWorkerOperations: ["session.entry.patch.commit"],
    }),
  );
});

it("reports each ordered-read reservation across an awaited read without reporting reentrant borrowing", async () => {
  const { options, clock, warnings, entered, release, hold } = fixture();
  const second = { ...options, path: path.join(path.dirname(options.path), "second.sqlite") };
  const read = writeMany([second, options], async () => {
    await hold();
    await write(
      options,
      () => {
        clock.now = 1_200;
      },
      true,
    );
  });
  try {
    await awaitGateBeforeSettlement(entered.promise, read, "Ordered read did not enter");
    clock.now = 100;
    release.resolve();
    await read;
    const expected = warning({
      operation: "ordered-read",
      outcome: "ok",
      writerExecutionMs: 1_200,
      reentrant: false,
    });
    expect(warnings).toEqual([expected, expected]);
  } finally {
    release.resolve();
    await read;
  }
});

it("does not report a cancelled waiter as a holder", async () =>
  withExchange(
    () => [],
    async () => {
      const { options, clock, warnings, entered, release, hold } = fixture();
      const first = write(options, hold);
      await entered.promise;
      const controller = new AbortController();
      const callback = vi.fn(async () => {});
      const waiting = write(options, callback, false, undefined, controller.signal);
      const reason = new Error("cancel waiting reservation");
      const nativeCallback = vi.fn(async () => {});
      let successor: Promise<void> | undefined;
      try {
        clock.now = 1_500;
        controller.abort(reason);
        await expect(waiting).rejects.toBe(reason);
        expect(callback).not.toHaveBeenCalled();
        expect(warnings).toEqual([]);
        successor = nativeTurn([options.path], nativeCallback);
        await Promise.resolve();
        expect(nativeCallback).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        await Promise.allSettled([first, waiting, successor]);
      }
      expect(nativeCallback).toHaveBeenCalledOnce();
    },
  ));

it.each(["ok", "error"] as const)(
  "preserves %s settlement when slow-path logging fails",
  async (outcome) => {
    const { options, clock } = fixture();
    vi.mocked(logging.getChildLogger).mockImplementation(() => {
      throw new Error("logger failed");
    });
    const result = {};
    const pending = write(options, () => {
      clock.now = 1_100;
      if (outcome === "error") {
        // oxlint-disable-next-line typescript/only-throw-error -- Diagnostics must preserve non-Error rejection identity.
        throw result;
      }
      return result;
    });
    if (outcome === "error") {
      await expect(pending).rejects.toBe(result);
    } else {
      await expect(pending).resolves.toBe(result);
    }
  },
);

it("recognizes only the current exclusive writer without borrowing a worker", async () => {
  const { options } = makeFixture();
  expect(hasOpenClawAgentExclusiveWriteAdmission(options.path)).toBe(false);
  await write(options, async () => {
    expect(hasOpenClawAgentExclusiveWriteAdmission(options.path)).toBe(true);
    expect(hasOpenClawAgentExclusiveWriteAdmission(options.path + ".other")).toBe(false);
    expect(
      runOutsideStoreWriterContext(() => hasOpenClawAgentExclusiveWriteAdmission(options.path)),
    ).toBe(false);
    await workerWrite(options, async () => {
      expect(() => hasOpenClawAgentExclusiveWriteAdmission(options.path)).toThrow(
        "Cannot borrow an active agent database worker reservation",
      );
    });
    expect(hasOpenClawAgentExclusiveWriteAdmission(options.path)).toBe(true);
  });
  expect(hasOpenClawAgentExclusiveWriteAdmission(options.path)).toBe(false);
});

it("does not expand an inherited keyed read into exclusive writer authority", async () => {
  const { options } = makeFixture();
  await boardRead(options, async () => {
    expect(() => hasOpenClawAgentExclusiveWriteAdmission(options.path)).toThrow(
      "Cannot expand an active store writer's keys",
    );
    expect(
      runOutsideStoreWriterContext(() => hasOpenClawAgentExclusiveWriteAdmission(options.path)),
    ).toBe(false);
  });
});

it.for([
  ["direct", "ok"],
  ["direct", "error"],
  ["worker", "ok"],
  ["worker", "error"],
] as const)("reports caller-supplied timing once for %s %s", async ([kind, outcome]) => {
  const { options, clock } = fixture();
  const diagnostics = channel("openclaw.agent-database.reservation");
  const observations: unknown[] = [];
  const observe = (value: unknown) => {
    observations.push(value);
  };
  diagnostics.subscribe(observe);
  const timing = { operationLabel: "session-entry-target.patch" };
  const result = {};
  const failure = new Error("synthetic supplied timing failure");
  const run = async () => {
    await Promise.resolve();
    clock.now = 100;
    if (outcome === "error") {
      throw failure;
    }
    return result;
  };
  try {
    const pending =
      kind === "worker" ? workerWrite(options, run, timing) : write(options, run, false, timing);
    if (outcome === "error") {
      await expect(pending).rejects.toBe(failure);
    } else {
      await expect(pending).resolves.toBe(result);
    }
    expect(observations).toEqual([
      expect.objectContaining({
        operation: kind,
        operationLabel: timing.operationLabel,
        outcome,
        reentrant: false,
        writerExecutionMs: 100,
      }),
    ]);
    expect(timing).toMatchObject({ reentrant: false, startedAt: 0, finishedAt: 100 });
  } finally {
    diagnostics.unsubscribe(observe);
  }
});

it.for(["same-key", "independent", "exclusive"] as const)(
  "attributes only a unique conflicting reservation: %s",
  async (mode, { signal }) => {
    const { options, clock } = fixture();
    const releaseA = createDeferred();
    const releaseB = createDeferred();
    const enteredA = createDeferred();
    const enteredB = createDeferred();
    const diagnostics = channel("openclaw.agent-database.reservation");
    const observations: unknown[] = [];
    const observe = (value: unknown) => {
      observations.push(value);
    };
    diagnostics.subscribe(observe);
    const reserve = (key: string | undefined, operation: string, run: () => Promise<void>) =>
      workerWrite(
        options,
        async () => {
          const request = trackWorkerRequest("sqlite_writer", operation);
          request.started(operation === "session.turn.commit" ? 71 : 72);
          try {
            await run();
          } finally {
            request.completed();
          }
        },
        undefined,
        signal,
        undefined,
        undefined,
        undefined,
        key
          ? {
              kind: "append",
              sessionId: key,
              sessionKey: `agent:main:${key}`,
              lane: {
                canUsePeer: true,
                index: undefined,
                acquire() {},
                assertCurrent() {},
                release() {},
              },
            }
          : undefined,
      );
    const first = reserve("a", "session.turn.commit", async () => {
      enteredA.resolve();
      await releaseA.promise;
    });
    let second: Promise<void> | undefined;
    let follow: Promise<void> | undefined;
    try {
      await withinTest(
        awaitGateBeforeSettlement(enteredA.promise, first, "first writer did not enter"),
        signal,
      );
      if (mode !== "independent") {
        second = reserve("b", "trajectory.events.append", async () => {
          enteredB.resolve();
          await releaseB.promise;
        });
        await withinTest(
          awaitGateBeforeSettlement(enteredB.promise, second, "second writer did not enter"),
          signal,
        );
      }
      clock.now = 100;
      follow = reserve(
        mode === "exclusive" ? undefined : "b",
        "session.entry.patch.commit",
        async () => {},
      );
      if (mode !== "independent") {
        await expect
          .poll(() => agentDatabaseWriteAdmissionState.queues.get(options.path)?.pending.length)
          .toBe(1);
        clock.now = 200;
        releaseB.resolve();
        if (mode === "exclusive") {
          releaseA.resolve();
        }
      }
      await withinTest(follow, signal);
      const matching = observations.filter(
        (value) =>
          typeof value === "object" &&
          value !== null &&
          "workerOperations" in value &&
          Array.isArray(value.workerOperations) &&
          value.workerOperations.includes("session.entry.patch.commit"),
      );
      expect(matching).toHaveLength(1);
      const observed = expectDefined(matching[0], "Expected one waiting-writer observation");
      if (mode === "same-key") {
        expect(observed).toMatchObject({
          blockingWorkerOperations: ["trajectory.events.append"],
          holderAtEnqueue: { operation: "trajectory.events.append", threadId: 72 },
          queueWaitMs: 100,
        });
      } else {
        expect(observed).not.toHaveProperty("holderAtEnqueue");
        expect(observed).not.toHaveProperty("blockingOperation");
        expect(observed).not.toHaveProperty("blockingWorkerOperations");
      }
    } finally {
      releaseA.resolve();
      releaseB.resolve();
      await Promise.allSettled([first, second, follow]);
      diagnostics.unsubscribe(observe);
    }
  },
);

it.each([
  { parent: "agents", database: "synthetic-agent" },
  { parent: "clients", database: "openclaw-agent.sqlite" },
])("names the $parent database without its path in the slow log", async ({ parent, database }) => {
  const { clock, warnings, root } = fixture();
  const agentPath = path.join(root, parent, "synthetic-agent", "agent", "openclaw-agent.sqlite");
  await fsPromises.mkdir(path.dirname(agentPath), { recursive: true });
  await pathWrite(agentPath, async () => {
    clock.now += 1_500;
  });
  expect(warnings).toEqual([warning({ database, writerExecutionMs: 1_500 })]);
  expect(JSON.stringify(warnings)).not.toContain(root);
});
