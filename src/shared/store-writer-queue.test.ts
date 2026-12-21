import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { importFreshModule } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred, drainStoreWriterQueuesForTest } from "../../test/helpers/promise.js";
import {
  assertStoreWriterReleased,
  runQueuedStoreWrite,
  clearStoreWriterQueuesForTest,
  type StoreWriterQueue,
  type StoreWriterTiming,
} from "./store-writer-queue.js";

const releases: (() => void)[] = [];
const ownedWork: Promise<unknown>[] = [];
function own<T>(promise: Promise<T>): Promise<T> {
  ownedWork.push(promise);
  void promise.catch(() => {});
  return promise;
}
function makeGate() {
  const deferred = createDeferred();
  releases.push(() => deferred.resolve());
  return deferred;
}
const siblingModule = (scope: string) =>
  importFreshModule<typeof import("./store-writer-queue.js")>(
    import.meta.url,
    `./store-writer-queue.js?scope=${scope}`,
  );
afterEach(async () => {
  for (const release of releases.splice(0)) {
    release();
  }
  while (ownedWork.length) {
    await Promise.allSettled(ownedWork.splice(0));
  }
  vi.restoreAllMocks();
});
function createQueue(
  storePath = "store",
  queues = new Map<string, StoreWriterQueue>(),
  enqueue = runQueuedStoreWrite,
) {
  const order: string[] = [];
  const write = <T>(
    label: string,
    fn: () => Promise<T>,
    options: Omit<
      Parameters<typeof runQueuedStoreWrite<T>>[0],
      "queues" | "storePath" | "label" | "fn"
    > = {},
  ) => own(enqueue({ queues, storePath, label, fn, ...options }));
  const held = (label: string, keys?: string[], finish = false) => {
    const entered = makeGate(),
      release = makeGate();
    const pending = write(
      label,
      async () => {
        if (!finish) {
          order.push(label);
        }
        entered.resolve();
        await release.promise;
        if (finish) {
          order.push(label);
        }
      },
      { keys },
    );
    return { entered: entered.promise, release: () => release.resolve(), pending };
  };
  const record = (label: string, keys: string[]) =>
    write(label, async () => void order.push(label), { keys });
  return { queues, write, record, held, order };
}

beforeEach(async () => {
  await nextTurn();
});

it.each(["outer", "inner"] as const)("guards only live %s writer ownership", async (target) => {
  const outer = createQueue(),
    inner = createQueue();
  const check = () =>
    assertStoreWriterReleased((target === "outer" ? outer : inner).queues, "close readers");
  let retained = check;
  const expectHeld = (held: boolean) =>
    held
      ? expect(retained).toThrow("while holding a store writer")
      : expect(retained).not.toThrow();
  await outer.write("outer", async () => {
    expectHeld(target === "outer");
    await inner.write("inner", async () => {
      retained = AsyncLocalStorage.bind(check);
      expectHeld(true);
    });
    expectHeld(target === "outer");
  });
  expectHeld(false);
});

it("preserves reentrant timing and queues ordinary nested writes across chunks", async () => {
  const sibling = await siblingModule("store-writer-timing");
  const { queues, write, order } = createQueue();
  const outerTiming: StoreWriterTiming = {};
  const innerTiming: StoreWriterTiming = {};
  let clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  const siblingWrite = createQueue("store", queues, sibling.runQueuedStoreWrite).write;
  let queued: Promise<string> | undefined;
  const pending = write(
    "outer",
    async () => {
      order.push("outer:start");
      clock = 5;
      const inner = siblingWrite(
        "inner",
        async () => {
          order.push("inner");
          clock = 10;
          return "result";
        },
        { reentrant: true, timing: innerTiming },
      );
      expect(innerTiming.startedAt).toBe(5);
      const result = await inner;
      queued = siblingWrite("ordinary", async () => {
        order.push("ordinary");
        return "queued-result";
      });
      await nextTurn();
      expect(order).toEqual(["outer:start", "inner"]);
      order.push("outer:end");
      clock = 15;
      return result;
    },
    { timing: outerTiming },
  );
  expect(order).toEqual(["outer:start", "inner"]);
  expect(outerTiming.startedAt).toBe(0);
  expect(await pending).toBe("result");
  await expect(queued).resolves.toBe("queued-result");
  expect(order).toEqual(["outer:start", "inner", "outer:end", "ordinary"]);
  expect(innerTiming).toEqual({ startedAt: 5, finishedAt: 10, reentrant: true });
  expect(outerTiming).toEqual({ startedAt: 0, finishedAt: 15, reentrant: false });
  expect(queues.size).toBe(0);
});

it.each([0, 10])("shares I/O turns across chunks (writer cost %s)", async (cost) => {
  const sibling = await siblingModule("shared-turn-budget");
  const queues = new Map<string, StoreWriterQueue>();
  const release = makeGate();
  const orders = Array.from({ length: 8 }, () => [] as number[]);
  const rejectWrite = vi.fn<() => Promise<never>>().mockRejectedValue(undefined);
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  let completed = 0;
  let done = false;
  const batches: number[] = [];
  const writers = orders.flatMap((order, store) => {
    const { write } = createQueue(
      `fair-store-${store}`,
      queues,
      store % 2 === 0 ? runQueuedStoreWrite : sibling.runQueuedStoreWrite,
    );
    return [
      write("held-first", async () => release.promise),
      ...Array.from({ length: 8 }, (_, value) =>
        write("queued", async () => {
          order.push(value);
          completed++;
          now += cost;
          return cost ? value : rejectWrite();
        }),
      ),
    ];
  });
  const settled = Promise.allSettled(writers).finally(() => {
    done = true;
  });
  const ioProgress = own(
    (async () => {
      let previous = 0;
      for (;;) {
        await nextTurn();
        batches.push(completed - previous);
        previous = completed;
        if (done) {
          break;
        }
      }
    })(),
  );
  release.resolve();
  const results = await settled;
  await ioProgress;
  expect(Math.max(...batches)).toBeLessThan(orders.length);
  if (cost) {
    expect(Math.max(...batches)).toBe(1);
  }
  expect(completed).toBe(64);
  for (const order of orders) {
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  }
  expect(results).toEqual(
    orders.flatMap(() =>
      Array.from({ length: 9 }, (_, index) =>
        index === 0
          ? { status: "fulfilled", value: undefined }
          : cost
            ? { status: "fulfilled", value: index - 1 }
            : { status: "rejected", reason: undefined },
      ),
    ),
  );
  expect(queues.size).toBe(0);
});

it("admits disjoint keys without bypassing an earlier overlapping waiter", async () => {
  const { record, held, order } = createQueue();
  const first = held("first", ["a"]);
  const joined = held("joined", ["a", "b"]);
  const follower = record("follower", ["b"]);
  await record("independent", ["c"]);
  expect(order).toEqual(["first", "independent"]);
  first.release();
  await joined.entered;
  expect(order).toEqual(["first", "independent", "joined"]);
  joined.release();
  await Promise.all([first.pending, joined.pending, follower]);
  expect(order).toEqual(["first", "independent", "joined", "follower"]);
});

it("holds a full-store barrier until every keyed writer settles and excludes later keys", async () => {
  const { record, held, order } = createQueue();
  const writers = [held("a", ["a"], true), held("b", ["b"], true)] as const;
  const barrier = held("barrier");
  const later = record("later", ["c"]);
  await Promise.all(writers.map(({ entered }) => entered));
  writers[0].release();
  await writers[0].pending;
  expect(order).toEqual(["a"]);
  writers[1].release();
  await barrier.entered;
  expect(order).toEqual(["a", "b", "barrier"]);
  barrier.release();
  await Promise.all([...writers.map(({ pending }) => pending), barrier.pending, later]);
  expect(order).toEqual(["a", "b", "barrier", "later"]);
});

it.each([false, true])(
  "cancels waiting writers but retains caller context, active settlement and FIFO (keyed: %s)",
  async (keyed) => {
    const contexts = new AsyncLocalStorage<string>();
    const { queues, write, order } = createQueue();
    const release = makeGate();
    const activeController = new AbortController();
    const waitingController = new AbortController();
    const denied = new Error("writer revoked before admission");
    const keys = keyed ? ["a"] : undefined;
    const enqueue = (
      owner: string,
      signal?: AbortSignal,
      writerKeys = keys,
      wait = Promise.resolve(),
    ) =>
      contexts.run(owner, () =>
        write(
          owner,
          async () => {
            order.push(owner);
            await wait;
            const context = await write("retained-owner", async () => contexts.getStore(), {
              keys: writerKeys,
              reentrant: true,
            });
            expect(context).toBe(owner);
            if (owner === "active") {
              order.push("settled");
            }
            return owner === "active" ? "committed" : context;
          },
          { keys: writerKeys, signal },
        ),
      );
    const active = enqueue("active", activeController.signal, keys, release.promise);
    const canceled = enqueue("canceled", waitingController.signal, keyed ? ["a", "b"] : undefined);
    const outcome = canceled.catch((error: unknown) => error);
    const independent = keyed ? enqueue("independent", undefined, ["b"]) : undefined;
    const followers = ["first", "second"].map((name) => enqueue(name));
    activeController.abort(denied);
    waitingController.abort(denied);
    expect(await Promise.race([outcome, nextTurn().then(() => "still queued")])).toBe(denied);
    await expect(enqueue("forbidden", waitingController.signal)).rejects.toBe(denied);
    if (independent) {
      await expect(independent).resolves.toBe("independent");
    }
    const admitted = keyed ? ["active", "independent"] : ["active"];
    expect(order).toEqual(admitted);
    release.resolve();
    await expect(active).resolves.toBe("committed");
    await expect(Promise.all(followers)).resolves.toEqual(["first", "second"]);
    expect(order).toEqual([...admitted, "settled", "first", "second"]);
    expect(queues.size).toBe(0);
  },
);

it("reenters only keys covered by the active writer", async () => {
  const { write } = createQueue();
  const expanded = vi.fn(async () => {});
  const value = await write(
    "outer",
    async () => {
      const nested = await write("covered", async () => "covered", {
        keys: ["a"],
        reentrant: true,
      });
      for (const keys of [["a", "c"], undefined]) {
        await expect(write("expanded", expanded, { keys, reentrant: true })).rejects.toThrow(
          "Cannot expand an active store writer's keys",
        );
      }
      return nested;
    },
    { keys: ["a", "b"] },
  );
  expect(value).toBe("covered");
  expect(expanded).not.toHaveBeenCalled();
});

it.each(["clear", "drain"] as const)(
  "%s cleanup preserves active ownership and discards rejected waiters",
  async (mode) => {
    const { queues, write } = createQueue();
    const gate = makeGate();
    const active = write("active", () => gate.promise);
    const pendingWriter = vi.fn(async () => undefined);
    const pending = write("pending", pendingWriter);
    const activeDrain = queues.get("store")?.drainPromise;
    const rejected = expect(pending).rejects.toThrow("test cleanup");
    const cleanup = own(
      mode === "clear"
        ? Promise.resolve(clearStoreWriterQueuesForTest(queues, "test cleanup"))
        : drainStoreWriterQueuesForTest(queues, "test cleanup"),
    );
    const laterWriter = vi.fn(async () => {});
    const later = mode === "clear" ? write("later", laterWriter) : undefined;
    expect(laterWriter).not.toHaveBeenCalled();
    expect(activeDrain).toBeInstanceOf(Promise);
    await rejected;
    expect(pendingWriter).not.toHaveBeenCalled();
    gate.resolve();
    await Promise.all([active, activeDrain, cleanup, later]);
    expect(pendingWriter).not.toHaveBeenCalled();
    expect(laterWriter).toHaveBeenCalledTimes(Number(mode === "clear"));
    expect(queues.size).toBe(0);
  },
);

it.each(["board", "transcript", "whole-store"])(
  "preserves the earlier %s barrier across shared readers",
  async (mode) => {
    const { write, held, order } = createQueue();
    const barrierKeys = mode === "whole-store" ? undefined : [mode];
    const read = (key: string) => {
      const started = makeGate(),
        done = makeGate();
      const work = write(
        key,
        async () => {
          order.push(key);
          started.resolve();
          await done.promise;
        },
        { keys: [key], sharedKeys: ["board", "transcript"] },
      );
      return { started: started.promise, done, work };
    };
    const a = read("A"),
      b = read("B");
    await Promise.all([a.started, b.started]);
    const fence = held("fence", barrierKeys);
    const c = read("C");
    a.done.resolve();
    await a.work;
    await nextTurn();
    expect(order).toEqual(["A", "B"]);
    b.done.resolve();
    await fence.entered;
    expect(order).toEqual(["A", "B", "fence"]);
    fence.release();
    await c.started;
    c.done.resolve();
    await Promise.all([b.work, fence.pending, c.work]);
  },
);
it("allows shared reentry but not promotion to an exclusive writer", async () => {
  const { write } = createQueue();
  await write(
    "outer",
    async () => {
      await expect(
        write("reader", async () => 42, { keys: ["A"], sharedKeys: ["board"], reentrant: true }),
      ).resolves.toBe(42);
      await expect(
        write("writer", async () => 42, { keys: ["board"], reentrant: true }),
      ).rejects.toThrow("expand");
    },
    { keys: ["A"], sharedKeys: ["board", "transcript"] },
  );
});

it("lets independent work pass a waiting scoped edit only while an original holder is active", async () => {
  const { write, held, order } = createQueue();
  const original = held("held", ["a"]);
  await original.entered;
  const editGate = makeGate();
  const edit = write(
    "edit",
    async () => {
      order.push("edit");
      await editGate.promise;
    },
    { waitingKeys: ["b", "id:b"] },
  );
  const same = held("same", ["b"]);
  const alias = held("alias", ["id:b"]);
  const other = held("other", ["c"]);
  await nextTurn();
  expect(order).toEqual(["held", "other"]);
  original.release();
  await original.pending;
  const later = held("later", ["d"]);
  await nextTurn();
  expect(order).toEqual(["held", "other"]);
  other.release();
  await other.pending;
  await nextTurn();
  expect(order).toEqual(["held", "other", "edit"]);
  editGate.resolve();
  await edit;
  await Promise.all([same.entered, alias.entered, later.entered]);
  expect(order.slice(3)).toEqual(["same", "alias", "later"]);
});

it("includes earlier queued writers, not later arrivals, in the waiting edit's cutoff", async () => {
  const { write, held, order } = createQueue();
  const busy = held("busy", ["lane"]);
  await busy.entered;
  const first = held("first", ["a", "lane"]);
  const edit = write("edit", async () => void order.push("edit"), { waitingKeys: ["b"] });
  await nextTurn();
  busy.release();
  await first.entered;
  const independent = held("independent", ["c"]);
  await nextTurn();
  expect(order).toEqual(["busy", "first", "independent"]);
  first.release();
  await first.pending;
  const later = held("later", ["d"]);
  await nextTurn();
  expect(order).toEqual(["busy", "first", "independent"]);
  independent.release();
  await edit;
  await later.entered;
  expect(order).toEqual(["busy", "first", "independent", "edit", "later"]);
});

it("drains the admitted resource cohort once without letting later holders extend it", async () => {
  const { write, held, order } = createQueue();
  const pooled = (key: string, lane: string) => {
    const gate = makeGate();
    const entered = makeGate();
    const pending = write(
      key,
      async () => {
        order.push(key);
        entered.resolve();
        await gate.promise;
      },
      { keys: [key], resource: { alternatives: [lane], acquire: () => {} } },
    );
    return { pending, entered: entered.promise, release: () => gate.resolve() };
  };
  const first = held("read", ["original"]);
  await first.entered;
  const edit = write("edit", async () => void order.push("edit"), { waitingKeys: ["b"] });
  const writer = pooled("a", "lane0");
  await writer.entered;
  first.release();
  await first.pending;
  const same = held("same", ["b"]);
  const independent = pooled("c", "lane1");
  await nextTurn();
  expect(order).toEqual(["read", "a", "c"]);
  writer.release();
  await writer.pending;
  const later = pooled("d", "lane0");
  await nextTurn();
  expect(order).toEqual(["read", "a", "c"]);
  independent.release();
  await edit;
  await Promise.all([same.entered, later.entered]);
  expect(order).toEqual(["read", "a", "c", "edit", "same", "d"]);
});

it("does not pass a maintenance barrier behind a waiting scoped edit", async () => {
  const { write, held, order } = createQueue();
  const a = held("held", ["a"]);
  await a.entered;
  const edit = write("edit", async () => void order.push("edit"), { waitingKeys: ["b"] });
  const maintenance = held("maintenance");
  const other = held("other", ["c"]);
  await nextTurn();
  expect(order).toEqual(["held"]);
  a.release();
  await edit;
  await maintenance.entered;
  expect(order).toEqual(["held", "edit", "maintenance"]);
  maintenance.release();
  await other.entered;
  expect(order.at(-1)).toBe("other");
});

it.for(["ready", "failed"] as const)(
  "holds the whole store until keyed writer setup is %s",
  async (mode) => {
    const { write, held, order } = createQueue();
    const opened = makeGate();
    const setup = makeGate();
    const finish = makeGate();
    const earlier = held("first", ["earlier"]);
    const cold = write(
      "cold",
      async () => {
        order.push("opening");
        await setup.promise;
        if (mode === "failed") {
          throw new Error("opening refused");
        }
        opened.resolve();
        await finish.promise;
      },
      { keys: ["a", "primary"], exclusiveUntil: opened.promise },
    );
    const other = held("other", ["b"]);
    const same = held("same", ["a"]);
    const lane = held("lane", ["primary"]);
    const maintenance = held("maintenance");
    await nextTurn();
    expect(order).toEqual(["first"]);
    earlier.release();
    await earlier.pending;
    await nextTurn();
    expect(order).toEqual(["first", "opening"]);
    setup.resolve();
    if (mode === "failed") {
      await expect(cold).rejects.toThrow("opening refused");
    } else {
      await nextTurn();
      expect(order).toEqual(["first", "opening", "other"]);
      finish.resolve();
      await cold;
    }
    await Promise.all([same.entered, other.entered, lane.entered]);
    expect(order).toEqual(["first", "opening", "other", "same", "lane"]);
    same.release();
    other.release();
    lane.release();
    await maintenance.entered;
    expect(order.at(-1)).toBe("maintenance");
  },
);

it("keeps the waiting transcript's own session ordered without blocking a disjoint lane", async () => {
  const { write, held, order } = createQueue();
  const original = held("held", ["lane0", "a"]);
  await original.entered;
  const transcript = write("transcript", async () => void order.push("transcript"), {
    keys: ["transcript", "lane0", "lane1"],
    waitingKeys: ["b"],
    waitingSharedKeys: ["transcript"],
  });
  const same = write("same", async () => void order.push("same"), {
    keys: ["b"],
    sharedKeys: ["transcript"],
  });
  const independent = held("independent", ["c", "lane1"]);
  const barrier = held("maintenance");
  const later = held("later", ["d"]);
  await nextTurn();
  expect(order).toEqual(["held", "independent"]);
  original.release();
  await original.pending;
  await nextTurn();
  expect(order).toEqual(["held", "independent"]);
  independent.release();
  await Promise.all([transcript, same, barrier.entered]);
  expect(order).toEqual(["held", "independent", "transcript", "same", "maintenance"]);
  barrier.release();
  await later.entered;
  expect(order.at(-1)).toBe("later");
});

it("reopens a free worker when a replacement holder stalls the drain of an older edit", async () => {
  const { write, held, order } = createQueue();
  const initial = held("read", ["held"]);
  await initial.entered;
  const edit = write("edit", async () => void order.push("edit"), { waitingKeys: ["edited"] });
  const pooled = (key: string) => {
    const entered = makeGate();
    const finish = makeGate();
    const pending = write(
      key,
      async () => {
        order.push(key);
        entered.resolve();
        await finish.promise;
      },
      { keys: [key], resource: { alternatives: ["primary", "peer"], acquire: () => {} } },
    );
    return { pending, entered: entered.promise, release: () => finish.resolve() };
  };
  const first = pooled("first");
  await first.entered;
  initial.release();
  await initial.pending;
  await nextTurn();
  const blocked = pooled("blocked");
  await blocked.entered;
  first.release();
  await first.pending;
  const same = held("same", ["edited"]);
  const stop = pooled("stop");
  const maintenance = held("maintenance");
  const later = pooled("later");
  await nextTurn();
  expect(order).toEqual(["read", "first", "blocked"]);
  await expect.poll(() => order.includes("stop")).toBe(true);
  expect(order).toEqual(["read", "first", "blocked", "stop"]);
  blocked.release();
  await blocked.pending;
  stop.release();
  await stop.pending;
  await edit;
  await same.entered;
  expect(order.at(-2)).toBe("edit");
  same.release();
  await maintenance.entered;
  expect(order.at(-1)).toBe("maintenance");
  maintenance.release();
  await later.entered;
  later.release();
  await later.pending;
});

it("keeps a later transcript for the same session behind a Board-blocked Stop", async () => {
  const { write, held, order } = createQueue();
  const board = held("snapshot", ["board"]);
  await board.entered;
  const stop = write("stop", async () => void order.push("stop"), {
    keys: ["session"],
    sharedKeys: ["board"],
    resource: { alternatives: ["primary", "peer"], acquire: () => {} },
  });
  const transcript = write("append", async () => void order.push("append"), {
    keys: ["transcript", "primary", "peer"],
    waitingKeys: ["session"],
    waitingSharedKeys: ["transcript"],
  });
  await nextTurn();
  expect(order).toEqual(["snapshot"]);
  board.release();
  await Promise.all([board.pending, stop, transcript]);
  expect(order).toEqual(["snapshot", "stop", "append"]);
});

it("does not renew a waiting edit's drain indefinitely across overlapping replacement holders", async () => {
  const { write, held, order } = createQueue();
  const pooled = (key: string) => {
    const entered = makeGate();
    const finish = makeGate();
    const pending = write(
      key,
      async () => {
        order.push(key);
        entered.resolve();
        await finish.promise;
      },
      { keys: [key], resource: { alternatives: ["primary", "peer"], acquire: () => {} } },
    );
    return { pending, entered: entered.promise, release: () => finish.resolve() };
  };
  const read = held("read", ["read"]);
  await read.entered;
  const edit = write("edit", async () => void order.push("edit"), { waitingKeys: ["b"] });
  const first = pooled("first");
  await first.entered;
  read.release();
  await read.pending;
  await nextTurn();
  const second = pooled("second");
  await second.entered;
  first.release();
  await first.pending;
  const third = pooled("third");
  await third.entered;
  second.release();
  await second.pending;
  const fourth = pooled("fourth");
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 250);
  });
  expect(order).toEqual(["read", "first", "second", "third"]);
  third.release();
  await edit;
  await fourth.entered;
  fourth.release();
  await Promise.all([third.pending, fourth.pending]);
  expect(order.slice(-2)).toEqual(["edit", "fourth"]);
});
