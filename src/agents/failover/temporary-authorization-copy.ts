import type { RunFailurePresentation } from "../../shared/run-failure-notice.js";

const RETRY_SIGN_IN_CHECK = "Wait a moment, then try again.";
const authUnavailable = "OpenClaw couldn't check your sign-in.";
const refreshContention = "Another sign-in is still in progress.";

export const TEMPORARY_AUTHORIZATION_COPY = {
  auth_unavailable: `${authUnavailable} ${RETRY_SIGN_IN_CHECK}`,
  refresh_contention: `${refreshContention} ${RETRY_SIGN_IN_CHECK}`,
};

export function readTemporaryAuthorizationPresentation(
  summary: string | undefined,
): RunFailurePresentation | undefined {
  const title =
    summary === TEMPORARY_AUTHORIZATION_COPY.auth_unavailable
      ? authUnavailable
      : summary === TEMPORARY_AUTHORIZATION_COPY.refresh_contention
        ? refreshContention
        : undefined;
  return title ? { title, description: RETRY_SIGN_IN_CHECK, recoveries: ["retry"] } : undefined;
}
