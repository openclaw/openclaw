import { isHttpsUrl, isHttpUrl } from "@openclaw/net-policy/url-protocol";
import { z } from "zod";
import { SecretRefSchema } from "./zod-schema.secret-input.js";
import { sensitive } from "./zod-schema.sensitive.js";

const HttpUrlSchema = z.string().url().refine(isHttpUrl, "Expected http:// or https:// URL");

const McpOAuthClientMetadataUrlSchema = z
  .string()
  .url()
  .refine((value) => {
    const url = URL.parse(value);
    return url !== null && isHttpsUrl(url) && url.pathname !== "/";
  }, "Expected https:// URL with a non-root pathname");

const McpOAuthAuthorizationParamSchema = z.string().trim().min(1).optional();
// A fixed allowlist: protocol parameters (redirect_uri, PKCE, state, scope, ...) stay SDK-owned.
const McpOAuthAuthorizationParamsSchema = z.strictObject({
  access_type: McpOAuthAuthorizationParamSchema,
  prompt: McpOAuthAuthorizationParamSchema,
  login_hint: McpOAuthAuthorizationParamSchema,
});

/** Extra authorization request parameters an operator may add to the sign-in URL. */
export const MCP_OAUTH_AUTHORIZATION_PARAM_KEYS = McpOAuthAuthorizationParamsSchema.keyof().options;

function createMcpSensitiveRecordSchema() {
  return z
    .record(
      z.string(),
      z.union([z.string().register(sensitive), z.number(), z.boolean()]).register(sensitive),
    )
    .optional();
}

export const McpServerSchema = z
  .object({
    enabled: z.boolean().optional(),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    env: createMcpSensitiveRecordSchema(),
    cwd: z.string().optional(),
    url: HttpUrlSchema.optional(),
    transport: z
      .union([z.literal("stdio"), z.literal("sse"), z.literal("streamable-http")])
      .optional(),
    headers: createMcpSensitiveRecordSchema(),
    connectionTimeoutMs: z.number().finite().positive().optional(),
    requestTimeoutMs: z.number().finite().positive().optional(),
    supportsParallelToolCalls: z.boolean().optional(),
    auth: z.literal("oauth").optional(),
    oauth: z
      .strictObject({
        identity: z.enum(["shared", "per-requester"]).optional(),
        authProfileId: z.string().trim().min(1).optional(),
        scope: z.string().trim().min(1).optional(),
        redirectUrl: HttpUrlSchema.optional(),
        clientMetadataUrl: McpOAuthClientMetadataUrlSchema.optional(),
        issuer: HttpUrlSchema.optional(),
        clientId: z.string().trim().min(1).optional(),
        // SecretRef only: a pre-registered client secret never sits in config as plaintext.
        clientSecret: SecretRefSchema.register(sensitive).optional(),
        authorizationParams: McpOAuthAuthorizationParamsSchema.optional(),
      })
      .optional(),
    sslVerify: z.boolean().optional(),
    clientCert: z.string().optional(),
    clientKey: z.string().optional(),
    toolFilter: z
      .strictObject({
        include: z.array(z.string().trim().min(1)).min(1).optional(),
        exclude: z.array(z.string().trim().min(1)).min(1).optional(),
      })
      .optional(),
    codex: z
      .strictObject({
        agents: z
          .array(
            z
              .string()
              .trim()
              .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/i),
          )
          .min(1)
          .optional(),
        defaultToolsApprovalMode: z.enum(["auto", "prompt", "approve"]).optional(),
      })
      .optional(),
  })
  .superRefine((data, ctx) => {
    // This schema is .catchall(z.unknown()) (open-world server options), so
    // unknown keys survive into this refine; retired aliases are rejected here.
    for (const key of [
      "connectTimeout",
      "connect_timeout",
      "timeout",
      "workingDirectory",
      "supports_parallel_tool_calls",
      "ssl_verify",
      "client_cert",
      "client_key",
    ] as const) {
      if (Object.hasOwn(data, key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Unrecognized key: "${key}"`,
        });
      }
    }
    const codex = data.codex;
    if (codex && Object.hasOwn(codex, "default_tools_approval_mode")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["codex", "default_tools_approval_mode"],
        message: 'Unrecognized key: "default_tools_approval_mode"',
      });
    }
    if (Object.hasOwn(data, "disabled")) {
      const disabled = Reflect.get(data, "disabled") as unknown;
      const replacement =
        typeof disabled === "boolean"
          ? `"enabled: ${!disabled}" instead, then run "openclaw doctor --fix" to migrate existing config`
          : 'the "enabled" boolean instead';
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `unsupported key "disabled"; use ${replacement}`,
        path: ["disabled"],
      });
    }
    if (data.oauth?.identity === "per-requester") {
      if (data.auth !== "oauth") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'oauth.identity "per-requester" requires auth: "oauth"',
          path: ["oauth", "identity"],
        });
      }
      if (data.oauth.authProfileId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'oauth.authProfileId cannot be used with oauth.identity "per-requester"',
          path: ["oauth", "authProfileId"],
        });
      }
      if (!data.url) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'oauth.identity "per-requester" requires an HTTP server URL',
          path: ["oauth", "identity"],
        });
      }
      // Command precedence would resolve stdio and strand the server: partitioned
      // out of the static runtime with no requester sign-in path.
      if (data.command !== undefined || data.transport === "stdio") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'oauth.identity "per-requester" cannot be combined with a command or "stdio" transport',
          path: ["oauth", "identity"],
        });
      }
    }
    const oauth = data.oauth;
    const clientIssue = (
      field: "clientId" | "clientSecret" | "issuer" | "authorizationParams",
      message: string,
    ) => ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: ["oauth", field] });
    if (oauth?.authorizationParams !== undefined && data.auth !== "oauth") {
      clientIssue("authorizationParams", 'oauth.authorizationParams requires auth: "oauth"');
    }
    if (oauth?.clientSecret !== undefined && !oauth.clientId) {
      clientIssue("clientSecret", "oauth.clientSecret requires oauth.clientId");
    }
    if (oauth?.issuer && !oauth.clientId) {
      clientIssue("issuer", "oauth.issuer requires oauth.clientId");
    }
    if (oauth?.clientId) {
      if (!oauth.issuer) {
        clientIssue("issuer", "oauth.clientId requires oauth.issuer");
      }
      if (data.auth !== "oauth") {
        clientIssue("clientId", 'oauth.clientId requires auth: "oauth"');
      }
      for (const field of ["clientMetadataUrl", "authProfileId"] as const) {
        if (oauth[field] !== undefined) {
          clientIssue("clientId", `oauth.clientId cannot be combined with oauth.${field}`);
        }
      }
      if (oauth.identity === "per-requester") {
        clientIssue(
          "clientId",
          'oauth.clientId is not supported with oauth.identity "per-requester" yet; use a shared identity',
        );
      }
    }
    if (
      data.transport === "stdio" &&
      (typeof data.command !== "string" || data.command.trim().length === 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '"stdio" transport requires a non-empty command',
        path: ["transport"],
      });
    }
  })
  .catchall(z.unknown());

export type McpServerConfigInput = z.input<typeof McpServerSchema>;
