import { isAbsolute } from "node:path";
import { z } from "zod";
import { CONTROL_UI_ENVIRONMENT_COLORS } from "../gateway/control-ui-bootstrap-contract.js";
import { normalizeGitHubLogin } from "../utils/github-login.js";
import {
  isValidPortalIngressDomain,
  portalIngressConflictsWithOrigin,
} from "./gateway-portal-ingress.js";
import { GatewayOpenClawIdConfigSchema } from "./zod-schema.gateway-openclaw-id.js";
import {
  GatewayOperatorRoleDefinitionSchema,
  OperatorScopeSchema,
} from "./zod-schema.gateway-roles.js";
import {
  GatewayRemoteConfigSchema,
  ResponsesEndpointUrlFetchShape,
  validateHttpOrigin,
} from "./zod-schema.root-support.js";
import { SecretInputSchema } from "./zod-schema.secret-input.js";
import { sensitive } from "./zod-schema.sensitive.js";

const GatewayGitHubEndpointSchema = z
  .strictObject({
    host: z.string().trim().min(1).optional(),
    apiBaseUrl: z.string().url().optional(),
  })
  .superRefine((value, ctx) => {
    if (!value.host && !value.apiBaseUrl) {
      return;
    }
    const host = value.host?.toLowerCase();
    if (!host || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u.test(host) || host.includes("..")) {
      ctx.addIssue({ code: "custom", path: ["host"], message: "GitHub host must be a hostname" });
      return;
    }
    if (!value.apiBaseUrl) {
      ctx.addIssue({
        code: "custom",
        path: ["apiBaseUrl"],
        message: "GitHub API base URL is required with host",
      });
      return;
    }
    const api = new URL(value.apiBaseUrl);
    const cloudApi = api.hostname === `api.${host}` && api.pathname === "/";
    const serverApi = api.hostname === host && ["/api/v3", "/api/v3/"].includes(api.pathname);
    if (
      api.protocol !== "https:" ||
      api.username ||
      api.password ||
      api.search ||
      api.hash ||
      (!cloudApi && !serverApi)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["apiBaseUrl"],
        message: "GitHub API base URL must match the configured HTTPS host",
      });
    }
  });
const GatewayOperatorRoleNameSchema = z.string().trim().min(1).max(128);
const CloudflareAccessIssuerSchema = z
  .string()
  .regex(
    /^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.cloudflareaccess\.com$/u,
    "Expected a Cloudflare Access HTTPS issuer origin without a trailing slash",
  );
const GATEWAY_HTTP_LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const GatewayHttpImagesSchema = z.strictObject(ResponsesEndpointUrlFetchShape).optional();

function validateGatewayPublicOrigin(value: string): boolean {
  if (!validateHttpOrigin(value)) {
    return false;
  }
  const url = new URL(value);
  return url.protocol === "https:" || GATEWAY_HTTP_LOOPBACK_HOSTS.has(url.hostname);
}

const GatewayConfigObjectSchema = z
  .strictObject({
    resources: z
      .strictObject({
        profile: z.enum(["auto", "standard", "lean"]).optional(),
        memoryBudgetMiB: z.number().int().positive().optional(),
      })
      .optional(),
    sessionControl: z
      .strictObject({
        publicationReadEnabled: z.boolean().optional(),
        steeringEnabled: z.boolean().optional(),
        publicationWriteEnabled: z.boolean().optional(),
      })
      .optional(),
    port: z.number().int().min(1).max(65_535).optional(),
    mode: z.union([z.literal("local"), z.literal("remote")]).optional(),
    bind: z
      .union([
        z.literal("auto"),
        z.literal("lan"),
        z.literal("loopback"),
        z.literal("custom"),
        z.literal("tailnet"),
      ])
      .optional(),
    customBindHost: z.string().optional(),
    publicOrigin: z
      .string()
      .url()
      .refine(
        validateGatewayPublicOrigin,
        "gateway.publicOrigin must be a bare HTTPS origin; HTTP is allowed only for localhost, 127.0.0.1, or [::1]",
      )
      .optional(),
    portals: z
      .strictObject({
        ingress: z
          .strictObject({
            domain: z
              .string()
              .refine(
                isValidPortalIngressDomain,
                "Portal ingress domain must be a bare DNS domain",
              ),
            port: z.number().int().min(1).max(65_535),
          })
          .optional(),
        permanent: z
          .record(
            z
              .string()
              .regex(
                /^[a-z0-9][a-z0-9_-]{0,62}$/u,
                "Permanent portal names use lowercase letters, digits, - and _",
              ),
            z.strictObject({
              port: z.number().int().min(1).max(65_535),
              title: z.string().trim().min(1).max(120).optional(),
              description: z.string().max(1_000).optional(),
              path: z
                .string()
                .startsWith("/", "Permanent portal path must begin with /")
                .optional(),
              icon: z
                .string()
                .max(32_768)
                .regex(
                  /^data:image\/(?:svg\+xml|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/u,
                  "Permanent portal icon must be a base64 data:image/svg+xml, png or webp URI",
                )
                .optional(),
            }),
          )
          .optional(),
      })
      .optional(),
    openclawId: GatewayOpenClawIdConfigSchema.optional(),
    github: GatewayGitHubEndpointSchema.optional(),
    repositoryIntegration: z.string().trim().min(1).optional(),
    projects: z
      .strictObject({
        defaultRepository: z
          .strictObject({
            url: z.string().trim().min(1),
            ref: z.string().trim().min(1).max(255).optional(),
          })
          .optional(),
        nativeGitHubSearch: z.boolean().optional(),
      })
      .optional(),
    controlUi: z
      .strictObject({
        /**
         * @deprecated Upgrade-only transport input. Retained so releases that shipped
         * this break-glass flag can migrate an unpaired browser safely.
         */
        dangerouslyDisableDeviceAuth: z.boolean().optional(),
        enabled: z.boolean().optional(),
        basePath: z.string().optional(),
        experimental: z
          .strictObject({
            customPlugins: z.boolean().optional(),
            templates: z.boolean().optional(),
            chatBubbles: z.boolean().optional(),
            composerPredictions: z
              .strictObject({
                enabled: z.boolean().optional(),
                model: z.enum(["utility", "conversation", "default"]).optional(),
              })
              .optional(),
          })
          .optional(),
        root: z.string().optional(),
        environment: z
          .strictObject({
            label: z.string().trim().min(1).max(24),
            color: z.enum(CONTROL_UI_ENVIRONMENT_COLORS),
          })
          .optional(),
        communityInvite: z.boolean().optional(),
        newSessionModelDefaults: z.enum(["last-used", "configured"]).optional(),
        github: z
          .strictObject({
            host: z
              .string()
              .trim()
              .regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/iu)
              .optional(),
            token: SecretInputSchema.optional().register(sensitive),
          })
          .optional(),
        sessionObserver: z.boolean().optional(),
        embedSandbox: z
          .union([z.literal("strict"), z.literal("scripts"), z.literal("trusted")])
          .optional(),
        allowExternalEmbedUrls: z.boolean().optional(),
        automaticallyFetchFavicons: z.boolean().optional(),
        allowedOrigins: z.array(z.string()).optional(),
        dangerouslyAllowHostHeaderOriginFallback: z.boolean().optional(),
      })
      .optional(),
    uploads: z
      .strictObject({
        enabled: z.boolean().optional(),
      })
      .optional(),
    cliAgents: z
      .strictObject({
        enabled: z.boolean().optional(),
      })
      .optional(),
    terminal: z
      .strictObject({
        enabled: z.boolean().optional(),
        shell: z.string().optional(),
        detachedSessionTimeoutSeconds: z.number().int().min(0).optional(),
      })
      .optional(),
    auth: z
      .strictObject({
        mode: z
          .union([
            z.literal("none"),
            z.literal("token"),
            z.literal("password"),
            z.literal("trusted-proxy"),
          ])
          .optional(),
        token: SecretInputSchema.optional().register(sensitive),
        password: SecretInputSchema.optional().register(sensitive),
        allowTailscale: z.boolean().optional(),
        identityScopes: z.record(z.string().min(1), z.array(OperatorScopeSchema)).optional(),
        rateLimit: z
          .strictObject({
            /** Maximum failed attempts per IP before blocking.  @default 10 */
            maxAttempts: z.number().optional(),
            /** Sliding window duration in milliseconds.  @default 60000 (1 min) */
            windowMs: z.number().optional(),
            /** Lockout duration in milliseconds after the limit is exceeded.  @default 300000 (5 min) */
            lockoutMs: z.number().optional(),
            /** Exempt localhost/loopback addresses from auth rate limiting.  @default true */
            exemptLoopback: z.boolean().optional(),
          })
          .optional(),
        trustedProxy: z
          .strictObject({
            userHeader: z.string().min(1, "userHeader is required for trusted-proxy mode"),
            requiredHeaders: z.array(z.string()).optional(),
            /**
             * Optional allowlist of user identities that can access the gateway.
             * If empty or omitted, all authenticated users from the proxy are allowed.
             * Example: ["nick@example.com", "admin@company.org"]
             */
            allowUsers: z.array(z.string()).optional(),
            allowLoopback: z.boolean().optional(),
            delegation: z
              .strictObject({
                credentialFile: z
                  .string()
                  .refine(isAbsolute, "Expected an absolute credential file path"),
              })
              .optional(),
            gitCoauthor: z
              .strictObject({
                nameHeader: z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u),
                emailHeader: z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u),
                emailVerifiedHeader: z
                  .string()
                  .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u)
                  .optional(),
              })
              .optional(),
            cloudflareAccessJwt: z
              .strictObject({
                issuer: CloudflareAccessIssuerSchema,
                audience: z.string().trim().min(1),
              })
              .optional(),
            cloudflareAccessOidc: z
              .strictObject({
                issuer: CloudflareAccessIssuerSchema,
                providerId: z.string().trim().min(1),
                githubAccountIdClaim: z.string().trim().min(1),
              })
              .optional(),
            deviceAutoApprove: z
              .strictObject({
                /** Enable automatic browser enrollment and same-key scope upgrades. @default false */
                enabled: z.boolean().optional(),
                /**
                 * Maximum operator scopes granted by automatic approval. Listing
                 * operator.admin explicitly lets every proxy-authenticated user request
                 * automatic full-admin device grants. Requests without scopes receive the
                 * configured maximum. @default operator.read, operator.write,
                 * operator.approvals, operator.questions
                 */
                scopes: z.array(z.string().min(1)).optional(),
              })
              .optional(),
            /**
             * Let approved CLI and TUI devices that request more than their paired
             * scopes connect within them instead of filing a scope-upgrade request,
             * and issue the TUI a device token. @default false
             */
            narrowToDeviceGrant: z.boolean().optional(),
          })
          .optional(),
      })
      .optional(),
    roles: z
      .strictObject({
        default: GatewayOperatorRoleNameSchema.optional(),
        assignments: z
          .strictObject({
            byGithubLogin: z.record(z.string(), GatewayOperatorRoleNameSchema).optional(),
          })
          .optional(),
        definitions: z
          .record(GatewayOperatorRoleNameSchema, GatewayOperatorRoleDefinitionSchema)
          .refine(
            (definitions) => Object.keys(definitions).length > 0,
            "gateway.roles.definitions must contain at least one role definition",
          ),
      })
      .superRefine((roles, ctx) => {
        if (roles.default !== undefined && !Object.hasOwn(roles.definitions, roles.default)) {
          ctx.addIssue({
            code: "custom",
            message: "gateway.roles.default must name a configured role definition",
            path: ["default"],
          });
        }
        if (roles.default === undefined && roles.assignments?.byGithubLogin !== undefined) {
          ctx.addIssue({
            code: "custom",
            message:
              "gateway.roles.assignments.byGithubLogin requires gateway.roles.default to enable named-role enforcement",
            path: ["assignments", "byGithubLogin"],
          });
        }
        const githubLogins = new Set<string>();
        for (const [login, role] of Object.entries(roles.assignments?.byGithubLogin ?? {})) {
          const normalizedLogin = normalizeGitHubLogin(login)?.toLowerCase();
          const path = ["assignments", "byGithubLogin", login];
          if (!normalizedLogin) {
            ctx.addIssue({ code: "custom", message: "Invalid GitHub login", path });
          } else if (githubLogins.has(normalizedLogin)) {
            ctx.addIssue({ code: "custom", message: "Duplicate GitHub login", path });
          } else {
            githubLogins.add(normalizedLogin);
          }
          if (!Object.hasOwn(roles.definitions, role)) {
            ctx.addIssue({
              code: "custom",
              message:
                "gateway.roles.assignments.byGithubLogin must name a configured role definition",
              path,
            });
          }
        }
      })
      .optional(),
    trustedProxies: z.array(z.string()).optional(),
    allowRealIpFallback: z.boolean().optional(),
    tools: z
      .strictObject({
        deny: z.array(z.string()).optional(),
        allow: z.array(z.string()).optional(),
      })
      .optional(),
    tailscale: z
      .strictObject({
        mode: z.union([z.literal("off"), z.literal("serve"), z.literal("funnel")]).optional(),
        /**
         * Detect an external Funnel route left on the ordinary Gateway listener and
         * leave exposure unchanged with migration guidance. Gateway-authenticated
         * routes reject that ingress; plugin-authenticated webhooks keep their owner auth.
         * @deprecated Migrate to `mode="funnel"`, which uses managed ingress.
         */
        preserveFunnel: z.boolean().optional(),
      })
      .optional(),
    remote: GatewayRemoteConfigSchema,
    reload: z
      .strictObject({
        mode: z.union([z.literal("off"), z.literal("hybrid")]).optional(),
      })
      .optional(),
    tls: z
      .object({
        enabled: z.boolean().optional(),
        autoGenerate: z.boolean().optional(),
        certPath: z
          .string()
          .optional()
          .refine((v) => v === undefined || v.trim().length > 0, "certPath must not be blank"),
        keyPath: z
          .string()
          .optional()
          .refine((v) => v === undefined || v.trim().length > 0, "keyPath must not be blank"),
        caPath: z.string().optional(),
      })
      .optional(),
    http: z
      .strictObject({
        endpoints: z
          .strictObject({
            chatCompletions: z
              .strictObject({
                enabled: z.boolean().optional(),
                images: GatewayHttpImagesSchema,
              })
              .optional(),
            responses: z
              .strictObject({
                enabled: z.boolean().optional(),
                maxUrlParts: z.number().int().nonnegative().optional(),
                files: z
                  .strictObject({
                    ...ResponsesEndpointUrlFetchShape,
                    maxChars: z.number().int().positive().optional(),
                    pdf: z
                      .strictObject({
                        maxPages: z.number().int().positive().optional(),
                        maxPixels: z.number().int().positive().optional(),
                        minTextChars: z.number().int().nonnegative().optional(),
                      })
                      .optional(),
                  })
                  .optional(),
                images: GatewayHttpImagesSchema,
              })
              .optional(),
          })
          .optional(),
        securityHeaders: z
          .strictObject({
            strictTransportSecurity: z.union([z.string(), z.literal(false)]).optional(),
          })
          .optional(),
      })
      .optional(),
    push: z
      .strictObject({
        apns: z
          .strictObject({
            relay: z
              .strictObject({
                baseUrl: z.string().optional(),
                timeoutMs: z.number().int().positive().optional(),
              })
              .optional(),
          })
          .optional(),
      })
      .optional(),
    nodes: z
      .strictObject({
        browser: z
          .strictObject({
            mode: z.union([z.literal("auto"), z.literal("manual"), z.literal("off")]).optional(),
            node: z.string().optional(),
          })
          .optional(),
        pairing: z
          .strictObject({
            autoApproveLocal: z.boolean().optional(),
            autoApproveCidrs: z.array(z.string()).optional(),
            sshVerify: z
              .union([
                z.boolean(),
                z.strictObject({
                  user: z.string().optional(),
                  identity: z.string().optional(),
                  timeoutMs: z.number().int().positive().optional(),
                  cidrs: z.array(z.string()).optional(),
                }),
              ])
              .optional(),
          })
          .optional(),
        pluginTools: z
          .strictObject({
            enabled: z.boolean().optional(),
          })
          .optional(),
        allowSkills: z.boolean().optional(),
        commands: z
          .strictObject({
            allow: z.array(z.string()).optional(),
            deny: z.array(z.string()).optional(),
          })
          .optional(),
      })
      .optional(),
  })
  .superRefine((gateway, ctx) => {
    const gatewayPort = gateway.port ?? 18789;
    const permanentPorts = new Map<number, string>();
    for (const [name, entry] of Object.entries(gateway.portals?.permanent ?? {})) {
      const conflict =
        permanentPorts.get(entry.port) ??
        (entry.port === gatewayPort
          ? "the Gateway port"
          : entry.port === gateway.portals?.ingress?.port
            ? "the portal ingress port"
            : undefined);
      if (conflict) {
        ctx.addIssue({
          code: "custom",
          path: ["portals", "permanent", name, "port"],
          message: `Permanent portal port is already used by ${conflict}`,
        });
      }
      permanentPorts.set(entry.port, `permanent portal "${name}"`);
    }
    const ingress = gateway.portals?.ingress;
    if (!ingress) {
      return;
    }
    const origins = [gateway.publicOrigin, ...(gateway.controlUi?.allowedOrigins ?? [])];
    if (
      origins.some((origin) => origin && portalIngressConflictsWithOrigin(ingress.domain, origin))
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["portals", "ingress", "domain"],
        message: "Portal ingress must use a separate domain from Gateway and web app origins",
      });
    }
    if (ingress.port === gatewayPort) {
      ctx.addIssue({
        code: "custom",
        path: ["portals", "ingress", "port"],
        message: "Portal ingress port must differ from the Gateway port",
      });
    }
  });

export type OptionalGatewayConfigSchema = z.ZodOptional<typeof GatewayConfigObjectSchema>;
export const GatewayConfigSchema: OptionalGatewayConfigSchema =
  GatewayConfigObjectSchema.optional();
