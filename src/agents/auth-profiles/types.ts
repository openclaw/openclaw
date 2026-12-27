import type { z } from "zod";
import type { SchemaContract } from "../../../packages/gateway-protocol/src/schema-contract.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { SecretRef } from "../../config/types.secrets.js";
import type { DatabasePathIdentity } from "../../infra/sqlite-worker-identity.js";
import type { AgentDatabaseExecutionFileIdentity } from "../../state/openclaw-agent-execution-identity.types.js";
import type {
  inlineAuthProfileCredentialSchema,
  OAuthCredentialMetadata,
} from "./credential-schema.js";
import type { LegacyOAuthRef } from "./legacy-oauth-ref.js";

type InlineAuthProfileCredential = z.infer<typeof inlineAuthProfileCredentialSchema>;

export type SharedAuthStoreOwnership = { location: "legacy-main" } | { location: "state-db" };

export type AuthProfileStoreOwner = {
  databasePath: string;
  databaseIdentity?: DatabasePathIdentity | AgentDatabaseExecutionFileIdentity;
  sharedDatabasePath: string;
  location: SharedAuthStoreOwnership["location"];
};

export type PreparedAuthProfileStoreOwner = AuthProfileStoreOwner & { env: NodeJS.ProcessEnv };

export type OAuthProvider = string;

export type OAuthCredentials = OAuthCredentialMetadata &
  Pick<
    Extract<InlineAuthProfileCredential, { type: "oauth" }>,
    "access" | "refresh" | "expires" | "dpop" | "refreshExpiresAt"
  > & {
    provider?: OAuthProvider;
    email?: string;
  };

export type ApiKeyCredential = SchemaContract<
  Omit<Extract<InlineAuthProfileCredential, { type: "api_key" }>, "key">
> & {
  key?: string;
  keyRef?: SecretRef;
};

type TokenCredential = SchemaContract<
  Omit<Extract<InlineAuthProfileCredential, { type: "token" }>, "token">
> & {
  token?: string;
  tokenRef?: SecretRef;
};

export type OAuthCredential = OAuthCredentialMetadata &
  SchemaContract<
    Omit<Extract<InlineAuthProfileCredential, { type: "oauth" }>, keyof OAuthCredentialMetadata>
  > & {
    oauthRef?: LegacyOAuthRef;
  };

export type SavedSetupCredential = {
  apiKeyHeader?: true;
  agentRuntimeId?: string;
  replacement: boolean;
  modelRef: string;
  configJson: string;
  authChoice?: string;
  pluginId?: string;
};

export type AuthProfileCredential = (ApiKeyCredential | TokenCredential | OAuthCredential) & {
  setup?: SavedSetupCredential;
};

export type AuthProfileFailureReason =
  | "auth"
  | "auth_permanent"
  | "format"
  | "overloaded"
  | "rate_limit"
  | "billing"
  | "timeout"
  | "model_not_found"
  | "session_expired"
  | "empty_response"
  | "no_error_details"
  | "unclassified"
  | "unknown";

export type AuthProfileCooldownClassification = "wham_token_expired" | "wham_account_dead";

export type AuthProfileBlockedReason = "subscription_limit";
export type AuthProfileBlockedSource = "codex_rate_limits" | "wham";

export type ProviderRateLimitReset = { at: number; model?: string; sharedUntil?: number };

export type ModelCooldown = {
  model: string;
  at: number;
  reason: "rate_limit" | "timeout" | "model_not_found";
  reset?: ProviderRateLimitReset;
};

export type ProfileUsageStats = {
  signInRejected?: true;
  lastUsed?: number;
  lastInheritedUse?: number;
  blockedUntil?: number;
  blockedReason?: AuthProfileBlockedReason;
  blockedSource?: AuthProfileBlockedSource;
  blockedModel?: string;
  blockedScope?: "model";
  cooldownUntil?: number;
  cooldownReason?: AuthProfileFailureReason;
  cooldownClassification?: AuthProfileCooldownClassification;
  cooldownModel?: string;
  rateLimitReset?: ProviderRateLimitReset;
  otherModelCooldowns?: ModelCooldown[];
  disabledUntil?: number;
  disabledReason?: AuthProfileFailureReason;
  errorCount?: number;
  failureCounts?: Partial<Record<Exclude<AuthProfileFailureReason, "rate_limit">, number>>;
  lastFailureAt?: number;
  lastRateLimitAt?: number;
  lastProbeAt?: number;
};

export type UserModelAuthProfile = {
  credential: AuthProfileCredential;
  usageStats?: ProfileUsageStats;
};

export type AuthProfileState = {
  order?: Record<string, string[]>;
  generatedOrder?: Record<string, string>;
  confirmedOrder?: Record<string, string>;
  lastGood?: Record<string, string>;
  usageStats?: Record<string, ProfileUsageStats>;
};

export type PersistedAuthProfileStoreInspection =
  | { status: "missing"; reason: "database" | "table" | "row" }
  | { status: "readable"; raw: unknown }
  | { status: "unreadable" };

export type AuthProfileRowRead = {
  store: PersistedAuthProfileStoreInspection;
  state: PersistedAuthProfileStoreInspection;
  cacheable: boolean;
};

export type AuthProfileSecretsStore = {
  version: number;
  profiles: Record<string, AuthProfileCredential>;
};

export type AuthProfileStateStore = {
  version: number;
} & AuthProfileState;

export type AuthProfileStore = AuthProfileSecretsStore &
  AuthProfileState & {
    runtimePersistedProfileIds?: string[];
    runtimeExternalProfileIds?: string[];
    runtimeExternalProfileIdsAuthoritative?: boolean;
  };

export type AuthProfileCredentialSource = {
  readonly databasePath: string;
  readonly provider: string;
};

export type RuntimeAuthProfileStore = AuthProfileStore & {
  runtimeCredentialSources?: Record<string, AuthProfileCredentialSource>;
  runtimeLocalProfileIds?: string[];
  runtimeHasLocalOAuthProfiles?: boolean;
  runtimeLocalOrderProviderIds?: string[];
  runtimeInheritsMainState?: boolean;
};

export type AuthProfileIdRepairResult = {
  config: OpenClawConfig;
  changes: string[];
  migrated: boolean;
};
