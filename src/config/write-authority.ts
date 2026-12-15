import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { ConfigWriteOptions } from "./io.types.js";

export const configWriteSchema = resolveGlobalSingleton(
  Symbol.for("openclaw.configWriteSchema"),
  () => new AsyncLocalStorage<"existing">(),
);

type ConfigWriteAssertion = () => void;
type AssertionRun = (checked: Set<ConfigWriteAssertion>) => void;

const composedAssertions = new WeakMap<ConfigWriteAssertion, AssertionRun>();

function runAssertion(assertion: ConfigWriteAssertion, checked: Set<ConfigWriteAssertion>): void {
  const composed = composedAssertions.get(assertion);
  if (composed) {
    composed(checked);
    return;
  }
  if (!checked.has(assertion)) {
    assertion();
    checked.add(assertion);
  }
}

export function composeConfigWriteAssertions(
  ...assertions: Array<ConfigWriteAssertion | undefined>
): ConfigWriteAssertion {
  const run: AssertionRun = (checked) => {
    for (const assertion of assertions) {
      if (assertion) {
        runAssertion(assertion, checked);
      }
    }
  };
  const assertion = () => run(new Set());
  composedAssertions.set(assertion, run);
  return assertion;
}

export function mergeConfigWriteOptions(
  prepared: ConfigWriteOptions,
  caller?: ConfigWriteOptions,
): ConfigWriteOptions {
  const merged = { ...prepared, ...caller };
  const capturedGuard = prepared.assertConfigPathForWrite;
  const callerGuard = caller?.assertConfigPathForWrite;
  if (capturedGuard && callerGuard && capturedGuard !== callerGuard) {
    merged.assertConfigPathForWrite = composeConfigWriteAssertions(capturedGuard, callerGuard);
  } else if (capturedGuard) {
    merged.assertConfigPathForWrite = capturedGuard;
  }
  return merged;
}

export function bindConfigWriteLockGuard(
  options: ConfigWriteOptions,
  sourceGuard: ConfigWriteAssertion | undefined,
): ConfigWriteOptions {
  if (!sourceGuard) {
    return options;
  }
  return {
    ...options,
    assertConfigPathForWrite: composeConfigWriteAssertions(
      sourceGuard,
      options.assertConfigPathForWrite,
    ),
    beforeCommit: async () => {
      await options.beforeCommit?.();
      sourceGuard();
    },
  };
}

export function createConfigWriteAuthorityGuard(
  ...assertions: Array<ConfigWriteAssertion | undefined>
): ConfigWriteAssertion {
  const composed = composeConfigWriteAssertions(...assertions);
  let refusal: { error: unknown } | undefined;
  const run: AssertionRun = (checked) => {
    if (refusal) {
      throw refusal.error;
    }
    try {
      runAssertion(composed, checked);
    } catch (error) {
      refusal = { error };
      throw error;
    }
  };
  const guard = () => run(new Set());
  composedAssertions.set(guard, run);
  return guard;
}
