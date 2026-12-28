import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
// Private to the bundled remote shell and Codex. Match the command function
// rather than a backend name, including when the host copies a handle.
export function listingScopes() {
  return resolveGlobalSingleton(
    Symbol.for("openclaw.sandbox.internal.listing-scopes.v1"),
    () => new WeakMap<object, <T>(list: () => Promise<T>) => Promise<T>>(),
  );
}

// Plugin module graphs may be loaded independently. Only explicitly registered
// objects have public guidance; copying properties from guest output cannot opt in.
function guidance() {
  return resolveGlobalSingleton(
    Symbol.for("openclaw.sandbox.public-guidance.v1"),
    () => new WeakMap<object, string>(),
  );
}

export function readSandboxPublicGuidance(failure: unknown): string | undefined {
  return failure !== null && typeof failure === "object" ? guidance().get(failure) : undefined;
}
export const managedProbe = { diagnoseTransport: true } as const;
