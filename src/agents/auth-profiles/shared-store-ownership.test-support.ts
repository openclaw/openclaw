import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

export function resetSharedAuthStoreOwnershipForTest(): void {
  resolveGlobalSingleton(
    Symbol.for("openclaw.sharedAuthStoreOwnershipByDatabasePath"),
    () => new Map<string, unknown>(),
  ).clear();
}
