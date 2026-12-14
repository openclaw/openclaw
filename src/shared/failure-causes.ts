export const FAILURE_CAUSES = {
  rate_limit: { sentence: "{provider} is rate limiting {model}.", recovery: "switch_model" },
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

export function hasPermanentSignInFailure(status?: {
  disabledReason?: string;
  cooldownReason?: string;
}): boolean {
  return status?.disabledReason === "auth_permanent" || status?.cooldownReason === "auth_permanent";
}
