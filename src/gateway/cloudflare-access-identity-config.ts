import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

type CloudflareAccessIdentityConfig = {
  readonly mode?: string;
  readonly trustedProxy?: {
    readonly userHeader?: string;
    readonly requiredHeaders?: readonly string[];
  };
};

export function resolveCloudflareAccessIdentityConfigIssue(
  auth: CloudflareAccessIdentityConfig | undefined,
): "auth-mode" | "user-header" | "assertion-header" | undefined {
  if (auth?.mode !== "trusted-proxy") {
    return "auth-mode";
  }
  const proxy = auth.trustedProxy;
  if (normalizeLowercaseStringOrEmpty(proxy?.userHeader) !== "cf-access-authenticated-user-email") {
    return "user-header";
  }
  if (
    !proxy?.requiredHeaders?.some(
      (header) => normalizeLowercaseStringOrEmpty(header) === "cf-access-jwt-assertion",
    )
  ) {
    return "assertion-header";
  }
  return undefined;
}
