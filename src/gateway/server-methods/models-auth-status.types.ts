import type { AuthProviderHealth, AuthProviderHealthStatus } from "../../agents/auth-health.js";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import type { ProviderNativeAuthDisplay } from "../../plugins/provider-external-auth.types.js";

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
  refreshExpiresAt?: number;
  logoutSupported?: boolean;
  externallyManaged?: boolean;
  source?: "config" | "external" | "inherited" | "saved";
  configuredForProvider?: true;
  displayName?: string;
  planLabel?: string;
  renameSupported?: true;
  nameManagedByConfig?: true;
  email?: string;
  lastUsedAt?: number;
  reconnectRequired?: true;
  shared?: true;
  cooldownUntil?: number;
  cooldownReason?: string;
  cooldownClassification?: string;
  disabledUntil?: number;
  disabledReason?: string;
  blockedUntil?: number;
  blockedReason?: string;
  blockedSource?: string;
  blockedScope?: "model" | "profile";
  blockedModel?: string;
  recoveryHint?: string;
};

export type ModelAuthStatusProvider = {
  provider: string;
  authProvider?: string;
  displayName: string;
  status: AuthProviderHealthStatus;
  expiry?: ModelAuthExpiry;
  profiles: ModelAuthStatusProfile[];
  effectiveProfileOrder?: string[];
  nativeAuth?: ProviderNativeAuthDisplay;
  profileOrder?: string[];
  profileOrderStored?: boolean;
  profileOrderLocked?: "auth-config" | "provider-config";
  apiKey?: {
    source: "config" | "env";
    envVar?: string;
    shadowedByProfiles?: true;
  };
  oauthAccountActions?: {
    disconnect?: { label?: string };
    manage?: { url: string; label?: string };
  };
  voiceApiKeyRequired?: true;
  usage?: Pick<
    ProviderUsageSnapshot,
    "windows" | "summary" | "plan" | "billing" | "accountEmail" | "authProfileId"
  > & {
    providerId: ProviderUsageSnapshot["provider"];
  };
};

export type ModelProviderCapability = {
  provider: string;
  apiKeySupported: boolean;
  quickApiKeySetup: boolean;
  quickApiKeyGroupLabel?: string;
  quickApiKeyLabel?: string;
  groupId?: string;
  featured?: true;
  loginOptions?: import("../../plugins/provider-login-options.js").ProviderLoginOption[];
  /** Setup only: clients explain its limits first and check a reply. Sign-in lists leave it out. */
  freeStart?: import("../../plugins/provider-login-options.js").ProviderLoginOption;
};

export type PersonalModelAccountStatus = {
  profileId: string;
  reconnectUnavailable?: true;
  reconnect?: {
    provider: string;
    displayName: string;
    account?: string;
    lastUsedAt?: number;
    type: ModelAuthStatusProfile["type"];
  };
};

export type ModelAuthStatusResult = {
  ts: number;
  providers: ModelAuthStatusProvider[];
  sharedApiKeyProviders?: "all" | string[];
  personalAccounts?: PersonalModelAccountStatus[];
  personalExpiryAt?: number;
  usageRefreshAt?: number;
  unavailable?: {
    code: "PREPARED_MODEL_AUTH_UNAVAILABLE";
    message: string;
  };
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
  warning?: string;
};

export type ModelAuthProfileRenameResult = {
  profileId: string;
  displayName: string | null;
  warning?: string;
};
