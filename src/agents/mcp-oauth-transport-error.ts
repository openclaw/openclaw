import {
  collectErrorGraphCandidates,
  readErrorCauses,
} from "@openclaw/normalization-core/error-coercion";

export class McpOAuthTransportError extends Error {
  override name = "McpOAuthTransportError";

  constructor(
    message: string,
    readonly requestSent: boolean,
    options?: ErrorOptions & { reason?: "insecure-redirect" | "tls-certificate" },
  ) {
    super(message, options);
    this.reason = options?.reason;
  }

  readonly reason: "insecure-redirect" | "tls-certificate" | undefined;
}

export function findMcpOAuthTransportError(error: unknown): McpOAuthTransportError | undefined {
  return collectErrorGraphCandidates(error, readErrorCauses).find(
    (candidate) => candidate instanceof McpOAuthTransportError,
  );
}
