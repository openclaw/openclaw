import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

const writer = resolveGlobalSingleton(
  Symbol.for("openclaw.postgresWriterOperation"),
  () => new AsyncLocalStorage<true>(),
);

export function isPostgresWriterOperation(): boolean {
  return writer.getStore() === true;
}

export function withPostgresWriter<T>(run: () => T): T {
  return isPostgresWriterOperation() ? run() : writer.run(true, run);
}

export function postgresWriterOperation<Args extends unknown[], Result>(
  run: (...args: Args) => Result,
) {
  return (...args: Args): Result => withPostgresWriter(() => run(...args));
}
