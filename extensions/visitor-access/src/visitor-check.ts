import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { PluginRuntime, PluginStateKeyedStore } from "../api.js";
import type { VisitorPolicyClient } from "./cloudflare.js";
import type { VisitorAccessConfig } from "./config.js";
import { VisitorAccessError } from "./errors.js";
import { knownVisitorKeys, type VisitorGrant } from "./grant-record.js";
import { accountSeatsText } from "./invite-result.js";
import type { VisitorRuntime } from "./runtime.js";
import type { VisitorCheckDetails } from "./tool-results.js";

export type VisitorSetupReader = Pick<
  VisitorRuntime,
  "readVisitorRole" | "readSignInUrl" | "assertGithubSignIn" | "errorText"
>;

type GatewayConfig = NonNullable<ReturnType<PluginRuntime["config"]["current"]>["gateway"]>;

export function assertGithubSignIn(auth: GatewayConfig["auth"]) {
  if (auth?.mode !== "trusted-proxy") {
    throw new VisitorAccessError('GitHub invitations require gateway.auth.mode: "trusted-proxy".');
  }
  const proxy = auth.trustedProxy;
  if (normalizeLowercaseStringOrEmpty(proxy?.userHeader) !== "cf-access-authenticated-user-email") {
    throw new VisitorAccessError(
      'GitHub invitations require gateway.auth.trustedProxy.userHeader: "cf-access-authenticated-user-email".',
    );
  }
  if (
    !proxy?.requiredHeaders?.some(
      (header) => normalizeLowercaseStringOrEmpty(header) === "cf-access-jwt-assertion",
    )
  ) {
    throw new VisitorAccessError(
      'GitHub invitations require "cf-access-jwt-assertion" in gateway.auth.trustedProxy.requiredHeaders.',
    );
  }
  if (
    proxy.cloudflareAccessJwt &&
    proxy.cloudflareAccessJwt.issuer !== proxy.cloudflareAccessOidc?.issuer
  ) {
    throw new VisitorAccessError(
      "GitHub invitations require the same issuer for gateway.auth.trustedProxy.cloudflareAccessJwt and cloudflareAccessOidc.",
    );
  }
}

export async function checkVisitorSetup({
  runtime,
  store,
  policy,
  readLimits,
  assertCurrent,
}: {
  runtime: VisitorSetupReader;
  store: Pick<PluginStateKeyedStore<VisitorGrant>, "entries">;
  policy: Pick<VisitorPolicyClient, "read" | "readAccountSeats" | "assertGithubConfigured">;
  readLimits: () => Pick<VisitorAccessConfig, "maxVisitors" | "defaultTtlDays">;
  assertCurrent: () => void;
}): Promise<{ text: string; details: VisitorCheckDetails }> {
  let policyError: string | undefined;
  const current = await policy.read(assertCurrent).catch((error: unknown) => {
    if (!(error instanceof VisitorAccessError)) {
      throw error;
    }
    policyError = runtime.errorText(error);
    return undefined;
  });
  assertCurrent();
  const usedVisitors = policyError
    ? null
    : knownVisitorKeys(current?.targets ?? [], await store.entries()).size;
  const accountSeats = await policy.readAccountSeats(assertCurrent);
  assertCurrent();
  let role: string | undefined;
  let roleError: string | undefined;
  try {
    role = runtime.readVisitorRole();
  } catch (error) {
    roleError = runtime.errorText(error);
  }
  let githubMappingError: string | undefined;
  try {
    policy.assertGithubConfigured();
    runtime.assertGithubSignIn();
  } catch (error) {
    githubMappingError = runtime.errorText(error);
  }
  const { maxVisitors, defaultTtlDays } = readLimits();
  const signInUrl = runtime.readSignInUrl();
  const canAdd = role && usedVisitors !== null && usedVisitors < maxVisitors;
  const details: VisitorCheckDetails = {
    email: canAdd ? "configured" : "blocked",
    github: canAdd && !githubMappingError ? "configured" : "blocked",
    ...(role ? { role } : {}),
    ...(roleError ? { roleError } : {}),
    ...(githubMappingError ? { githubMappingError } : {}),
    policy: policyError ? "unavailable" : current ? "present" : "missing",
    ...(policyError ? { policyError } : {}),
    usedVisitors,
    maxVisitors,
    defaultTtlDays,
    accountSeats,
    ...(signInUrl ? { signInUrl } : {}),
    sandbox: "unverified",
  };
  const text = [
    `New invitations: email ${details.email}; GitHub ${details.github}. Write permission and sign-in are not tested.`,
    `Guest role: ${roleError ?? role}`,
    `GitHub mapping: ${githubMappingError ?? "configured"}`,
    `Cloudflare policy: ${policyError ?? (current ? "present" : "missing; the first invite creates it.")}`,
    `Visitor cap: ${usedVisitors ?? "unknown"} / ${maxVisitors}.`,
    usedVisitors !== null && usedVisitors >= maxVisitors
      ? "Limit reached. Revoke an existing visitor before adding a new target."
      : undefined,
    defaultTtlDays
      ? `Default duration: ${defaultTtlDays} days.`
      : "No default duration. Pass days or explicitly pass forever: true.",
    accountSeatsText(accountSeats),
    signInUrl
      ? `Sign in at ${signInUrl}`
      : "Sign-in URL unavailable. Check gateway.publicOrigin and whether the Control UI is enabled.",
    "Sandbox runtime unverified. Verify guest sandboxing on the deployed Gateway before inviting visitors.",
  ]
    .filter(Boolean)
    .join("\n");
  return { text, details };
}
