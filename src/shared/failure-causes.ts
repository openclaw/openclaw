/** Provider-failure slice of the shared cause list; other failure families stay unchanged. */
export const FAILURE_CAUSES = {
  rate_limit: {
    sentence: "{provider} is rate limiting {model}{deadline}.",
    controlUiSentence: "{provider} is limiting requests to {model}{deadline}.",
    recovery: "switch_model",
  },
  billing: {
    sentence: "{provider} reported a billing problem with the account OpenClaw uses.",
    recovery: "switch_model",
  },
  auth: { sentence: "OpenClaw couldn’t sign in to {provider}.", recovery: "sign_in" },
  auth_permanent: {
    sentence: "{provider} isn’t accepting the account OpenClaw uses.",
    recovery: "sign_in",
  },
} as const;

export type ProviderFailureReason = keyof typeof FAILURE_CAUSES;
export type ProviderFailureRecovery = (typeof FAILURE_CAUSES)[ProviderFailureReason]["recovery"];

export function isProviderFailureReason(value: unknown): value is ProviderFailureReason {
  return typeof value === "string" && Object.hasOwn(FAILURE_CAUSES, value);
}
