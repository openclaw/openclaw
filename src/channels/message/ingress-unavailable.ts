import { collectErrorGraphCandidates, extractErrorCode } from "../../infra/errors.js";

const CHANNEL_INGRESS_UNAVAILABLE_CODE = "CHANNEL_INGRESS_UNAVAILABLE";

export class ChannelIngressUnavailableError extends Error {
  readonly code = CHANNEL_INGRESS_UNAVAILABLE_CODE;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ChannelIngressUnavailableError";
  }
}

export function isChannelIngressUnavailableError(error: unknown): boolean {
  return collectErrorGraphCandidates(error, (current) => [current.cause]).some(
    (candidate) => extractErrorCode(candidate) === CHANNEL_INGRESS_UNAVAILABLE_CODE,
  );
}
