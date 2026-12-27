import { isHttpsOrHttpLoopback, isHttpsUrl, isHttpUrl } from "@openclaw/net-policy/url-protocol";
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

const McpOAuthIssuerUrlSchema = z
  .string()
  .url()
  .refine((value) => {
    const url = URL.parse(value);
    return url !== null && isHttpsOrHttpLoopback(url);
  }, "Expected https:// issuer URL or http:// loopback issuer URL");

function createMcpSensitiveRecordSchema() {
  return z
    .record(
      z.string(),
      z.union([z.string().register(sensitive), z.number(), z.boolean()]).register(sensitive),
    )
    .optional();
}

const McpOAuthInputShape = {
  identity: z.enum(["shared", "per-requester"]).optional(),
  authProfileId: z.string().trim().min(1).optional(),
  scope: z.string().trim().min(1).optional(),
  redirectUrl: HttpUrlSchema.optional(),
  clientMetadataUrl: McpOAuthClientMetadataUrlSchema.optional(),
};

const McpOAuthInputSchema = z.strictObject(McpOAuthInputShape);
const GatewayMcpOAuthInputSchema = z.strictObject({
  ...McpOAuthInputShape,
  issuer: McpOAuthIssuerUrlSchema.optional(),
  clientId: z.string().trim().min(1).optional(),
  clientSecret: SecretRefSchema.register(sensitive).optional(),
});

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
    oauth: GatewayMcpOAuthInputSchema.optional(),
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
        ctx.addIssue({ code: "unrecognized_keys", keys: [key] });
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
    if (oauth?.clientId || oauth?.issuer || oauth?.clientSecret) {
      if (!oauth.clientId || !oauth.issuer) {
        ctx.addIssue({
          code: "custom",
          path: ["oauth", oauth.clientId ? "issuer" : "clientId"],
          message: "A pre-registered client requires both oauth.clientId and oauth.issuer.",
        });
      }
      if (
        data.auth !== "oauth" ||
        oauth.identity === "per-requester" ||
        oauth.authProfileId ||
        oauth.clientMetadataUrl
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["oauth", "clientId"],
          message:
            'Use oauth.clientId with shared auth: "oauth" and without authProfileId or clientMetadataUrl.',
        });
      }
      if (!data.url || data.command !== undefined || data.transport === "stdio") {
        ctx.addIssue({
          code: "custom",
          path: ["oauth", "clientId"],
          message:
            'oauth.clientId requires a shared remote server with an HTTP URL in mcp.servers, without a command or "stdio" transport.',
        });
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

export const NodeHostMcpServerSchema = McpServerSchema.safeExtend({
  oauth: McpOAuthInputSchema.optional(),
});

export type McpServerConfigInput = z.input<typeof McpServerSchema>;
export type NodeHostMcpServerConfigInput = z.input<typeof NodeHostMcpServerSchema>;
