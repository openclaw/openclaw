import { formatCliCommand } from "./command-format.js";

type CommandSecretFailure = { paths: readonly string[]; reason: string };

// Kept beside the error: the resolver is also a plugin SDK export, whose callers get a plain Error.
const commandSecretFailures = new WeakMap<Error, CommandSecretFailure>();

export function createCommandSecretError(
  message: string,
  params: { paths: readonly string[]; gateway?: "unsupported" | "failed"; cause?: unknown },
): Error {
  const error = new Error(
    message,
    params.cause === undefined ? undefined : { cause: params.cause },
  );
  const target = params.paths.join(", ") || "the configured secrets this command needs";
  const recovery =
    "the environment variable, file, or other secret source available where you run this command";
  let reason = `Couldn't resolve ${target}. Make ${recovery}, then try again.`;
  if (params.gateway === "unsupported") {
    reason = `Couldn't resolve ${target}, and the running Gateway doesn't support resolving secrets for this command. Update the Gateway or make ${recovery}, then try again.`;
  } else if (params.gateway === "failed") {
    reason = `Couldn't resolve ${target}, and the request to the Gateway failed. Check \`${formatCliCommand("openclaw gateway status")}\` or make ${recovery}, then try again.`;
  }
  commandSecretFailures.set(error, { paths: params.paths, reason });
  return error;
}

/** The reason is safe for normal stderr; the error message stays the JSON and debug diagnostic. */
export function readCommandSecretFailure(error: unknown): CommandSecretFailure | undefined {
  return error instanceof Error ? commandSecretFailures.get(error) : undefined;
}
