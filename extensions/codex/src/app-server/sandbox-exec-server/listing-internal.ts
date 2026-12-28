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
const connectionGuidance = {
  dns: "Sandbox SSH could not resolve the hostname. Check the configured host and DNS.",
  refused: "Sandbox SSH connection refused. Check the SSH service and configured port.",
  timeout: "Sandbox SSH connection timed out. Check host availability and firewall rules.",
  routing: "Sandbox SSH destination unreachable. Check network connectivity and routing.",
};

/** Static public remedies for diagnosed SSH failures, including legacy code-only results. */
export function legacySshGuidance(code: unknown, reason: unknown): string | undefined {
  switch (code) {
    case "SANDBOX_SSH_HOST_KEY":
      return "Sandbox SSH host verification failed. Ask the operator to verify the host fingerprint and trusted host keys.";
    case "SANDBOX_SSH_AUTH":
      return "Sandbox SSH authentication failed. Ask the operator to check the SSH user and authorized key.";
    case "SANDBOX_SSH_IDENTITY":
      return "Sandbox SSH identity could not be loaded. Ask the operator to check the configured key format.";
    case "SANDBOX_SSH_CONNECTION":
      switch (reason) {
        case "dns":
        case "refused":
        case "timeout":
        case "routing":
          return connectionGuidance[reason];
        default:
          return "Sandbox connection failed. Retry or ask the operator to check connectivity.";
      }
    default:
      return undefined;
  }
}
