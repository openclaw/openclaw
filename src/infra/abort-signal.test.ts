import { getEventListeners } from "node:events";
import { describe, expect, it } from "vitest";
import { createDeferred, nextEventLoopTurn } from "../../test/helpers/promise.js";
import {
  createAbortError,
  isAbortError,
  racePromiseWithAbortSignal,
  waitForAbortSignal,
} from "./abort-signal.js";

describe("abort errors", () => {
  it("creates a named error with an optional cause", () => {
    const cause = { source: "caller" };
    const error = createAbortError("stopped", { cause });

    expect(error).toMatchObject({ name: "AbortError", message: "stopped", cause });
  });

  it("detects standard and legacy Node abort errors", () => {
    expect(isAbortError(createAbortError("aborted"))).toBe(true);
    expect(isAbortError({ name: "AbortError", message: "test" })).toBe(true);
    expect(isAbortError(new Error("This operation was aborted"))).toBe(true);
    expect(
      isAbortError({
        name: "AbortError",
        get message() {
          throw new Error("Abort metadata is unavailable");
        },
      }),
    ).toBe(true);
  });

  it.each([
    null,
    "string error",
    new Error("aborted"),
    ...(["name", "message"] as const).map((field) =>
      Object.defineProperty(new Error("Metadata is unavailable"), field, {
        get() {
          throw new Error("Error metadata is unavailable");
        },
      }),
    ),
  ])("rejects non-abort input %#", (value) => {
    expect(isAbortError(value)).toBe(false);
  });
});

describe("waitForAbortSignal", () => {
  it("resolves immediately when signal is missing", async () => {
    await expect(waitForAbortSignal(undefined)).resolves.toBeUndefined();
  });

  it("resolves immediately when signal is already aborted", async () => {
    const abort = new AbortController();
    abort.abort();
    await expect(waitForAbortSignal(abort.signal)).resolves.toBeUndefined();
  });

  it.each([false, true])("waits until abort fires (competing source: %s)", async (competing) => {
    const abort = new AbortController();
    let resolved = false;

    const source = createDeferred();
    const wait = waitForAbortSignal(abort.signal, competing ? source.promise : undefined);
    const task = wait.then(() => {
      resolved = true;
    });
    await nextEventLoopTurn();
    expect(resolved).toBe(false);

    abort.abort();
    await task;
    await expect(wait).resolves.toBeUndefined();
    if (competing) {
      source.reject(new Error("late source failure"));
    }
    await nextEventLoopTurn();
    expect(resolved).toBe(true);
    expect(getEventListeners(abort.signal, "abort")).toHaveLength(0);
  });
});

describe("abandoned abort waits", () => {
  it.each([undefined, AbortSignal.abort()])(
    "observes a source with an inactive signal %#",
    async (signal) => {
      const failure = new Error("already failed");
      await expect(waitForAbortSignal(signal, Promise.reject(failure))).rejects.toBe(failure);
    },
  );
  it.each(["fulfilled", "rejected"] as const)(
    "releases listeners across repeated %s sources on a live signal",
    async (outcome) => {
      const controller = new AbortController();
      const failure = new Error("source failed");
      try {
        for (let index = 0; index < 12; index++) {
          const source = outcome === "fulfilled" ? Promise.resolve() : Promise.reject(failure);
          const wait = waitForAbortSignal(controller.signal, source);
          // Observe the source independently so the original implementation can
          // finish this reproduction even though its abandoned wait never settles.
          await Promise.race([source, wait]).catch((error: unknown) => expect(error).toBe(failure));
        }
        await nextEventLoopTurn();
        expect(controller.signal.aborted).toBe(false);
        expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
      } finally {
        controller.abort();
      }
    },
  );
});

describe("racePromiseWithAbortSignal", () => {
  it("does not start work under an existing abort", async () => {
    const signal = AbortSignal.abort(new Error("stopped"));
    const start = () => {
      throw new Error("must not start");
    };
    await expect(racePromiseWithAbortSignal(start, signal)).rejects.toMatchObject({
      name: "AbortError",
      cause: signal.reason,
    });
  });

  it.each(["pending", "fulfilled", "throwing"] as const)(
    "registers cancellation before starting a %s operation and preserves race order",
    async (outcome) => {
      const controller = new AbortController();
      const source = createDeferred<string>();
      const failure = new Error("source failed");
      const pending = racePromiseWithAbortSignal(() => {
        controller.abort();
        if (outcome === "throwing") {
          throw failure;
        }
        return outcome === "fulfilled" ? Promise.resolve("done") : source.promise;
      }, controller.signal);
      if (outcome === "pending") {
        await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      } else if (outcome === "fulfilled") {
        await expect(pending).resolves.toBe("done");
      } else {
        await expect(pending).rejects.toBe(failure);
      }
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
      source.resolve("late result");
    },
  );

  it.each([true, false])(
    "preserves a custom abort result (already aborted: %s)",
    async (already) => {
      const controller = new AbortController();
      const reason = { source: "caller" };
      if (already) {
        controller.abort(reason);
      }
      const source = createDeferred<string>();
      const pending = racePromiseWithAbortSignal(
        source.promise,
        controller.signal,
        (signal) => signal.reason,
      );
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
      source.resolve("late result");
      await expect(source.promise).resolves.toBe("late result");
    },
  );

  it.each(["rejected", "pending"] as const)(
    "observes a %s source when an existing abort wins",
    async (state) => {
      const controller = new AbortController();
      const reason = new Error("already stopped");
      controller.abort(reason);
      const deferred = createDeferred<string>();
      const sourceError = new Error("source failed");
      const source = state === "rejected" ? Promise.reject(sourceError) : deferred.promise;

      await expect(racePromiseWithAbortSignal(source, controller.signal)).rejects.toMatchObject({
        name: "AbortError",
        cause: reason,
      });
      if (state === "pending") {
        deferred.reject(sourceError);
      }
      // Let Node report an unobserved rejection before this regression finishes.
      await nextEventLoopTurn();
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    },
  );

  it("observes a later source rejection after an active signal aborts", async () => {
    const controller = new AbortController();
    const source = createDeferred<string>();
    const raced = racePromiseWithAbortSignal(source.promise, controller.signal);
    controller.abort();
    await expect(raced).rejects.toMatchObject({ name: "AbortError" });
    source.reject(new Error("late source failure"));
    await nextEventLoopTurn();
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it.each(["fulfilled", "rejected"] as const)(
    "releases listeners when the source is %s before its signal aborts",
    async (outcome) => {
      const controller = new AbortController();
      const failure = new Error("source failed");
      try {
        const source = outcome === "fulfilled" ? Promise.resolve("done") : Promise.reject(failure);
        const raced = racePromiseWithAbortSignal(source, controller.signal);
        if (outcome === "fulfilled") {
          await expect(raced).resolves.toBe("done");
        } else {
          await expect(raced).rejects.toBe(failure);
        }
        expect(controller.signal.aborted).toBe(false);
        expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
      } finally {
        controller.abort();
      }
    },
  );

  it("returns the source unchanged when no signal is supplied", async () => {
    const source = Promise.resolve("done");
    expect(racePromiseWithAbortSignal(source)).toBe(source);
    const failure = new Error("source failed");
    await expect(racePromiseWithAbortSignal(Promise.reject(failure))).rejects.toBe(failure);
  });
  it("rejects with the abort reason as cause without cancelling the source", async () => {
    const controller = new AbortController();
    const { promise: source, resolve: resolveSource } = createDeferred<string>();
    const raced = racePromiseWithAbortSignal(source, controller.signal);
    const reason = new Error("caller stopped");

    controller.abort(reason);
    await expect(raced).rejects.toMatchObject({ name: "AbortError", cause: reason });
    resolveSource("still alive");
    await expect(source).resolves.toBe("still alive");
  });
});
