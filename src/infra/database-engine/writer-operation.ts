import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

const writer = resolveGlobalSingleton(
  Symbol.for("openclaw.postgresWriterOperation"),
  () => new AsyncLocalStorage<true | { active: boolean }>(),
);

export function isPostgresWriterOperation(): boolean {
  const scope = writer.getStore();
  return scope === true || scope?.active === true;
}

export function withPostgresWriter<T>(run: () => T): T {
  return isPostgresWriterOperation() ? run() : writer.run(true, run);
}

export function withIndependentPostgresRead<T>(run: () => T): T {
  return writer.exit(run);
}

export async function withPostgresStartup<T>(run: () => Promise<T>): Promise<T> {
  const scope = { active: true };
  try {
    return await writer.run(scope, run);
  } finally {
    scope.active = false;
  }
}

export function postgresWriterOperation<Args extends unknown[], Result>(
  run: (...args: Args) => Result,
) {
  return (...args: Args): Result => withPostgresWriter(() => run(...args));
}
