import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";

// Plugin module graphs may be loaded independently. Only explicitly registered
// objects have public guidance; copying properties from guest output cannot opt in.
function guidance() {
  return resolveGlobalSingleton(
    Symbol.for("openclaw.sandbox.public-guidance.v1"),
    () => new WeakMap<object, string>(),
  );
}

/** Trusted backend use only: register a static, path-free remedy, never raw output. */
export function registerSandboxPublicGuidance<T extends object>(failure: T, remedy: string): T {
  guidance().set(failure, remedy);
  return failure;
}

export function readSandboxPublicGuidance(failure: unknown): string | undefined {
  return failure !== null && typeof failure === "object" ? guidance().get(failure) : undefined;
}
