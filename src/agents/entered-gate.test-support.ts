import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";

export function createTestCheckpoint<T = void>() {
  const { promise, resolve } = createDeferred<T>();
  return {
    promise,
    resolve,
    waitBefore(
      operation: PromiseLike<unknown>,
      message: string,
      ...bound: [] | [signal: AbortSignal]
    ) {
      return bound.length === 1
        ? waitForGate(promise, operation, message, bound[0])
        : awaitGateBeforeSettlement(promise, operation, message);
    },
  };
}

export function createEnteredGate() {
  const entered = createTestCheckpoint();
  const release = createDeferred();
  // Inline callers need the release promise itself. The wait callback keeps its async boundary.
  function hold() {
    entered.resolve();
    return release.promise;
  }
  return {
    entered: entered.promise,
    hold,
    async wait() {
      await hold();
    },
    release: release.resolve,
    waitForEntry: entered.waitBefore,
  };
}

export function waitForGate<T>(
  gate: PromiseLike<T>,
  operation: PromiseLike<unknown>,
  message: string,
  signal: AbortSignal,
) {
  return withinTest(awaitGateBeforeSettlement(gate, operation, message), signal);
}
