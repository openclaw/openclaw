import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
// Private to the bundled remote shell and Codex. Match the command function
// rather than a backend name, including when the host copies a handle.
export function listingScopes() {
  return resolveGlobalSingleton(
    Symbol.for("openclaw.sandbox.internal.listing-scopes.v1"),
    () => new WeakMap<object, <T>(list: () => Promise<T>) => Promise<T>>(),
  );
}
