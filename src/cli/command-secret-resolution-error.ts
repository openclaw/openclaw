/** Keeps the diagnostic message for JSON and debug output beside a reason safe for normal stderr. */
export class CommandSecretResolutionError extends Error {
  readonly operatorReason: string;
  readonly paths: readonly string[];

  constructor(
    message: string,
    params: { paths: readonly string[]; gatewayUnsupported?: boolean; cause?: unknown },
  ) {
    super(message, params.cause === undefined ? undefined : { cause: params.cause });
    this.name = "CommandSecretResolutionError";
    this.paths = params.paths;
    const target = params.paths.join(", ") || "the configured secrets this command needs";
    const recovery =
      "the environment variable, file, or other secret source available where you run this command";
    this.operatorReason = params.gatewayUnsupported
      ? `Couldn't resolve ${target}, and the running Gateway doesn't support resolving secrets for this command. Update the Gateway or make ${recovery}, then try again.`
      : `Couldn't resolve ${target}. Make ${recovery}, then try again.`;
  }
}
