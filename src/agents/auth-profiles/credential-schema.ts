import { z } from "zod";
import { coerceSecretRef } from "../../config/types.secrets.js";
import { normalizeSecretInput } from "../../utils/normalize-secret-input.js";

/** Provider-owned fields retained with OAuth material through storage and refresh. */
export const oauthCredentialMetadataSchema = z.strictObject({
  idToken: z.string().optional(),
  clientId: z.string().optional(),
  /** Scope vocabulary approved for this OAuth registration's authorization requests. */
  authorizationScope: z.string().optional(),
  /** Actual scopes returned by the token endpoint, independent of the requested permissions. */
  grantedScope: z.string().optional(),
  enterpriseUrl: z.string().optional(),
  projectId: z.string().optional(),
  /** Provider-owned identity; issuer/clientId registrations bind their verified subject here. */
  accountId: z.string().optional(),
  chatgptPlanType: z.string().optional(),
  /** Non-secret subscription plan captured from external CLI logins. */
  subscriptionType: z.string().optional(),
  /** Non-secret rate-limit tier captured from external CLI logins. */
  rateLimitTier: z.string().optional(),
  tokenEndpoint: z.string().optional(),
  deviceAuthorizationEndpoint: z.string().optional(),
  issuer: z.string().optional(),
  authFlow: z.string().optional(),
});

export type OAuthCredentialMetadata = z.infer<typeof oauthCredentialMetadataSchema>;

const literalSecretSchema = z
  .string()
  .min(1)
  .refine((value) => coerceSecretRef(value) === null, "A literal credential is required.");
const normalizedSecretSchema = z.string().transform(normalizeSecretInput).pipe(literalSecretSchema);
const commonCredentialFields = {
  provider: z.string().min(1),
  email: z.string().optional(),
  displayName: z.string().optional(),
  /** Explicit copy policy: API keys and static tokens copy by default; OAuth does not. */
  copyToAgents: z.boolean().optional(),
};

/** Current inline credentials, without legacy aliases or host-owned secret references. */
export const inlineAuthProfileCredentialSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...commonCredentialFields,
    type: z.literal("api_key"),
    key: normalizedSecretSchema,
    /** Optional provider-specific metadata (e.g., account IDs, gateway IDs). */
    metadata: z.record(z.string(), z.string()).optional(),
  }),
  z.strictObject({
    ...commonCredentialFields,
    type: z.literal("token"),
    token: normalizedSecretSchema,
    /** Optional expiry timestamp (ms since epoch). */
    expires: z.number().positive().optional(),
  }),
  z.strictObject({
    ...commonCredentialFields,
    ...oauthCredentialMetadataSchema.shape,
    type: z.literal("oauth"),
    access: literalSecretSchema,
    refresh: literalSecretSchema,
    expires: z.number().positive(),
    /** RFC 9449 device key bound to the refresh token; never leaves the enrolling host. */
    dpop: z
      .strictObject({
        jwk: z.strictObject({
          kty: z.literal("EC"),
          crv: z.literal("P-256"),
          x: z.string().min(1),
          y: z.string().min(1),
          d: z.string().min(1),
        }),
        nonce: z.string().min(1).optional(),
      })
      .optional(),
    /** Absolute epoch milliseconds when the refresh grant ends. */
    refreshExpiresAt: z.number().positive().optional(),
    accessTokenLifetimeMs: z.number().int().positive().optional(),
  }),
]);
