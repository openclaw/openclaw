import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  loadBundledPluginPublicSurfaceModuleSyncCore,
  MissingPublicSurfaceError,
} from "../../plugin-sdk/facade-loader.js";
import type { AuthProfileCredential, OAuthCredential } from "./types.js";

type GithubCopilotOAuthSurface = {
  normalizeGithubCopilotOAuthScope: (raw: string | undefined) => string | undefined;
};

export function isSafeToCopyOAuthRoutingScope(
  existing: Pick<OAuthCredential, "provider" | "enterpriseUrl">,
  incoming: Pick<OAuthCredential, "provider" | "enterpriseUrl">,
): boolean {
  if (existing.provider !== incoming.provider) {
    return false;
  }
  if (existing.provider !== "github-copilot") {
    return true;
  }
  let surface: GithubCopilotOAuthSurface;
  try {
    surface = loadBundledPluginPublicSurfaceModuleSyncCore<GithubCopilotOAuthSurface>({
      dirName: "github-copilot",
      artifactBasename: "api.js",
      env: {},
    });
  } catch (error) {
    if (error instanceof MissingPublicSurfaceError) {
      return false;
    }
    throw error;
  }
  const { normalizeGithubCopilotOAuthScope } = surface;
  const existingScope = normalizeGithubCopilotOAuthScope(existing.enterpriseUrl);
  const incomingScope = normalizeGithubCopilotOAuthScope(incoming.enterpriseUrl);
  return existingScope !== undefined && existingScope === incomingScope;
}

export type OAuthIdentity = Pick<OAuthCredential, "accountId" | "email" | "issuer" | "clientId"> &
  Partial<Pick<OAuthCredential, "provider" | "enterpriseUrl">>;

export function hasOidcRegistration(credential: OAuthIdentity): boolean {
  return credential.issuer !== undefined && credential.clientId !== undefined;
}

export function hasOAuthIdentity(credential: OAuthIdentity): boolean {
  return (
    hasOidcRegistration(credential) ||
    normalizeOptionalString(credential.accountId) !== undefined ||
    normalizeOptionalLowercaseString(credential.email) !== undefined
  );
}

export function isSafeToCopyOAuthIdentity(
  existing: OAuthIdentity,
  incoming: OAuthIdentity,
): boolean {
  if (
    existing.provider !== undefined &&
    incoming.provider !== undefined &&
    !isSafeToCopyOAuthRoutingScope(
      { provider: existing.provider, enterpriseUrl: existing.enterpriseUrl },
      { provider: incoming.provider, enterpriseUrl: incoming.enterpriseUrl },
    )
  ) {
    return false;
  }
  const aAcct = normalizeOptionalString(existing.accountId);
  const bAcct = normalizeOptionalString(incoming.accountId);
  if (hasOidcRegistration(existing) || hasOidcRegistration(incoming)) {
    return (
      existing.issuer === incoming.issuer &&
      existing.clientId === incoming.clientId &&
      aAcct !== undefined &&
      aAcct === bAcct
    );
  }
  const aEmail = normalizeOptionalLowercaseString(existing.email);
  const bEmail = normalizeOptionalLowercaseString(incoming.email);

  if (aAcct !== undefined && bAcct !== undefined) {
    return aAcct === bAcct;
  }
  if (aEmail !== undefined && bEmail !== undefined) {
    return aEmail === bEmail;
  }

  const aHasIdentity = aAcct !== undefined || aEmail !== undefined;
  if (aHasIdentity) {
    return false;
  }

  return true;
}

export function isStrictSameAccountOAuthIdentity(
  existing: OAuthIdentity,
  incoming: OAuthIdentity,
): boolean {
  if (
    existing.provider !== undefined &&
    incoming.provider !== undefined &&
    !isSafeToCopyOAuthRoutingScope(
      { provider: existing.provider, enterpriseUrl: existing.enterpriseUrl },
      { provider: incoming.provider, enterpriseUrl: incoming.enterpriseUrl },
    )
  ) {
    return false;
  }
  const existingAccountId = normalizeOptionalString(existing.accountId);
  const incomingAccountId = normalizeOptionalString(incoming.accountId);
  const existingEmail = normalizeOptionalLowercaseString(existing.email);
  const incomingEmail = normalizeOptionalLowercaseString(incoming.email);
  const hasConflictingEmail =
    existingEmail !== undefined && incomingEmail !== undefined && existingEmail !== incomingEmail;
  if (hasOidcRegistration(existing) || hasOidcRegistration(incoming)) {
    return (
      existing.issuer === incoming.issuer &&
      existing.clientId === incoming.clientId &&
      existingAccountId !== undefined &&
      existingAccountId === incomingAccountId &&
      !hasConflictingEmail
    );
  }
  if (existingAccountId !== undefined || incomingAccountId !== undefined) {
    if (existingAccountId === undefined || existingAccountId !== incomingAccountId) {
      return false;
    }
    return !hasConflictingEmail;
  }
  return existingEmail !== undefined && existingEmail === incomingEmail;
}

type OAuthMirrorDecision =
  | "mirror"
  | "keep"
  | "identity-mismatch-or-regression"
  | "incoming-not-fresher";

export function resolveOAuthMirrorDecision(params: {
  existing: AuthProfileCredential | undefined;
  refreshed: OAuthCredential;
}): OAuthMirrorDecision {
  const { existing, refreshed } = params;
  if (!existing) {
    return "mirror";
  }
  if (existing.type !== "oauth") {
    return "keep";
  }
  if (existing.provider !== refreshed.provider) {
    return "keep";
  }
  if (!isSafeToCopyOAuthIdentity(existing, refreshed)) {
    return "identity-mismatch-or-regression";
  }
  const refreshedExpires = asDateTimestampMs(refreshed.expires);
  if (refreshedExpires === undefined) {
    return "incoming-not-fresher";
  }
  const existingExpires = asDateTimestampMs(existing.expires);
  if (existingExpires !== undefined && existingExpires >= refreshedExpires) {
    return "incoming-not-fresher";
  }
  return "mirror";
}
