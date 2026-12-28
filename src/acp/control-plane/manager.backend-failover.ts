import type { AcpRuntimeErrorCode } from "../runtime/errors.js";
import { normalizeText } from "./runtime-options.js";

export type BackendAttempt = {
  backend: string;
  error: string;
  code: AcpRuntimeErrorCode;
  promptStarted: boolean;
  replaySafeDisconnect: boolean;
  sawOutput: boolean;
};

export function resolveBackendCandidatePlan(params: {
  configuredPrimaryBackend?: string;
  resolvedPrimaryBackend?: string;
  fallbackBackends?: readonly unknown[];
}) {
  const configuredPrimaryBackend = normalizeText(params.configuredPrimaryBackend);
  const resolvedPrimaryBackend = normalizeText(params.resolvedPrimaryBackend);
  const fallbackBackends = (params.fallbackBackends ?? [])
    .map((backend) => normalizeText(backend))
    .filter((backend): backend is string => backend != null);
  return {
    candidateBackends: Array.from(
      new Set([configuredPrimaryBackend ?? resolvedPrimaryBackend ?? "", ...fallbackBackends]),
    ),
    describeBackendCandidate: (backend: string) =>
      backend || resolvedPrimaryBackend || configuredPrimaryBackend || "<auto>",
  };
}

export function isFailoverWorthyBackendError(attempt: BackendAttempt): boolean {
  return (
    !attempt.sawOutput &&
    (attempt.replaySafeDisconnect ||
      (!attempt.promptStarted &&
        (attempt.code === "ACP_TURN_FAILED" ||
          attempt.code === "ACP_SESSION_INIT_FAILED" ||
          attempt.code === "ACP_BACKEND_UNAVAILABLE") &&
        /\b(?:unavailable|rate[-\s]?limit(?:ed|ing)?|quota|exhausted|temporar(?:y|ily)|overloaded)\b/i.test(
          attempt.error,
        )))
  );
}
