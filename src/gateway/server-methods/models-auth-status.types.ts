import type { AuthProviderHealth, AuthProviderHealthStatus } from "../../agents/auth-health.js";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import type { ProviderNativeAuthDisplay } from "../../plugins/provider-external-auth.types.js";

/** Time-bounded credential expiry projected to gateway clients. */
export type ModelAuthExpiry = {
  at: number;
  remainingMs: number;
  label: string;
};

export type ModelAuthStatusProfile = Pick<
  AuthProviderHealth["profiles"][number],
  "profileId" | "type" | "status" | "reasonCode"
> & {
  expiry?: ModelAuthExpiry;
  /** Admin-only deadline for the refresh grant, in ms since epoch. */
  refreshExpiresAt?: number;
  /** True only for saved OAuth/token profiles this gateway can remove. */
  logoutSupported?: boolean;
  /** Credential refresh is owned by an external CLI rather than OpenClaw. */
  externallyManaged?: boolean;
  nativeAuth?: ProviderNativeAuthDisplay;
  /** Where the effective credential came from. */
  source?: "config" | "external" | "inherited" | "saved";
  displayName?: string;
  /** Admin-only presentation label for a known stored subscription tier. */
  planLabel?: string;
  /** Only emitted for an account the selected agent and caller can rename. */
  renameSupported?: true;
  /** The name is controlled by configuration, not the saved account. */
  nameManagedByConfig?: true;
  email?: string;
  lastUsedAt?: number;
  /** Active cooldown deadline, in ms since epoch. */
  cooldownUntil?: number;
  cooldownReason?: string;
  cooldownClassification?: string;
  /** Active disable deadline, in ms since epoch. */
  disabledUntil?: number;
  disabledReason?: string;
  /** Active subscription-block deadline, in ms since epoch. */
  blockedUntil?: number;
  blockedReason?: string;
  blockedSource?: string;
  blockedScope?: "model" | "profile";
  blockedModel?: string;
  recoveryHint?: string;
};

export type ModelAuthStatusProvider = {
  provider: string;
  /** Canonical credential owner used for profile ordering mutations. */
  authProvider?: string;
  displayName: string;
  status: AuthProviderHealthStatus;
  expiry?: ModelAuthExpiry;
  profiles: ModelAuthStatusProfile[];
  /** Effective profile selection order resolved by the auth owner. */
  effectiveProfileOrder?: string[];
  /** Prepared native login display facts; never a saved/removable account. */
  nativeAuth?: ProviderNativeAuthDisplay;
  /** Explicit stored/config priority. Omitted when selection is automatic. */
  profileOrder?: string[];
  /** True when the selected agent owns a stored priority override that can be reset. */
  profileOrderStored?: boolean;
  /** Present when configuration, rather than the auth store, owns priority. */
  profileOrderLocked?: "auth-config" | "provider-config";
  apiKey?: {
    source: "config" | "env";
    envVar?: string;
    /** True when effective saved profiles take precedence over this env key. */
    shadowedByProfiles?: true;
  };
  /** Provider-plugin actions for its saved OAuth sign-ins. */
  oauthAccountActions?: {
    /** The provider can revoke a sign-in's grant; `label` is the plugin's text. */
    disconnect?: { label?: string };
    /** HTTPS page where the person manages apps connected to their account. */
    manage?: { url: string; label?: string };
  };
  /** The saved sign-in doesn't cover voice and no API key is set; adding one would. */
  voiceApiKeyRequired?: true;
  usage?: Pick<
    ProviderUsageSnapshot,
    "windows" | "summary" | "plan" | "billing" | "accountEmail" | "authProfileId"
  > & {
    /** Normalized provider id the usage payload was fetched under. */
    providerId: ProviderUsageSnapshot["provider"];
  };
};

export type ModelProviderCapability = {
  provider: string;
  apiKeySupported: boolean;
  quickApiKeySetup: boolean;
  quickApiKeyGroupLabel?: string;
  /** The provider's own name for its key option, such as "Gemini API key". */
  quickApiKeyLabel?: string;
  /** Manifest group shared with other providers; the catalog shows the group as one card. */
  groupId?: string;
  /** A provider setup suggests first: one of its text-inference choices is onboarding-featured. */
  featured?: true;
  loginOptions?: import("../../plugins/provider-login-options.js").ProviderLoginOption[];
};

export type ModelAuthStatusResult = {
  /** Snapshot build time, ms since epoch. 0 = never loaded (UI fallback sentinel). */
  ts: number;
  providers: ModelAuthStatusProvider[];
  /** Gateway deadline for reusing usage; not a polling schedule. */
  usageRefreshAt?: number;
  /** Missing preparation is unknown auth health, not a failed Gateway connection. */
  unavailable?: {
    code: "PREPARED_MODEL_AUTH_UNAVAILABLE";
    message: string;
  };
  /** Process-stable provider setup capabilities from the active plugin generation. */
  providerCapabilities?: ModelProviderCapability[];
};

export type ModelAuthLogoutResult = {
  provider: string;
  removedProfiles: string[];
  abortedRunIds: string[];
  warning?: string;
};

export type ModelAuthOrderSetResult = {
  provider: string;
  profileIds: string[] | null;
  billingRouteWarnings?: string[];
  /** The order was saved, but its runtime publication could not complete. */
  warning?: string;
};

export type ModelAuthProfileRenameResult = {
  profileId: string;
  displayName: string | null;
  warning?: string;
};
