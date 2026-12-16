import { redactSensitiveUrlLikeString } from "@openclaw/net-policy/redact-sensitive-url";
import { isHttpUrl } from "@openclaw/net-policy/url-protocol";
import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { t } from "../../i18n/index.ts";
import { registerMcpEnglish } from "../../i18n/locales/en-mcp.ts";
import type { RuntimeConfigCapability } from "./runtime-config-capability.ts";

registerMcpEnglish();

export const MCP_SERVER_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export type McpServerTransport = "streamable-http" | "sse" | "stdio";

export type McpServerSummary = {
  name: string;
  enabled: boolean;
  transport: McpServerTransport | "invalid";
  target: string;
  auth: string | null;
  signIn: "operator" | "requester" | "profile" | null;
  toolFilter: boolean;
  parallel: boolean;
  tls: "verify-off" | "mtls" | null;
};

export type McpServersPatchBuildResult =
  | { patch: Record<string, unknown>; replacePaths?: string[] }
  | { error: string };

export function summarizeMcpServers(
  config: Record<string, unknown> | null,
): McpServerSummary[] | null {
  if (!config) {
    return null;
  }
  const servers = asRecord(asRecord(config.mcp)?.servers) ?? {};
  return Object.entries(servers)
    .map<McpServerSummary>(([name, value]) => {
      const server = asRecord(value) ?? {};
      const url = typeof server.url === "string" ? server.url : "";
      const command = typeof server.command === "string" ? server.command : "";
      const oauth = asRecord(server.oauth);
      const transport: McpServerSummary["transport"] = command
        ? "stdio"
        : url
          ? server.transport === "streamable-http"
            ? "streamable-http"
            : server.transport === undefined || server.transport === "sse"
              ? "sse"
              : "invalid"
          : "invalid";
      return {
        name,
        enabled: server.enabled !== false,
        transport,
        target: command || redactSensitiveUrlLikeString(url),
        auth: typeof server.auth === "string" ? server.auth : null,
        signIn:
          server.auth !== "oauth"
            ? null
            : oauth?.authProfileId
              ? "profile"
              : oauth?.identity === "per-requester"
                ? "requester"
                : transport !== "stdio" && transport !== "invalid" && isHttpUrl(url)
                  ? "operator"
                  : null,
        toolFilter: Boolean(server.toolFilter),
        parallel: server.supportsParallelToolCalls === true,
        tls:
          server.sslVerify === false
            ? "verify-off"
            : server.clientCert || server.clientKey
              ? "mtls"
              : null,
      };
    })
    .toSorted((left, right) => left.name.localeCompare(right.name));
}

export function buildAddMcpServerPatch(
  servers: Readonly<Record<string, unknown>>,
  name: string,
  config: Record<string, unknown>,
): McpServersPatchBuildResult {
  return Object.hasOwn(servers, name)
    ? { error: t("mcpServers.nameTaken", { name }) }
    : { patch: { [name]: config } };
}

export async function patchMcpServers(
  runtimeConfig: RuntimeConfigCapability,
  options: {
    buildPatch: (servers: Readonly<Record<string, unknown>>) => McpServersPatchBuildResult;
    note: string;
  },
): Promise<void> {
  await runtimeConfig.ensureLoaded();
  const patched = await runtimeConfig.patchFromSnapshot((base) => {
    const servers = asRecord(asRecord(base.mcp)?.servers) ?? {};
    const built = options.buildPatch(servers);
    return "error" in built
      ? built
      : {
          options: {
            raw: { mcp: { servers: built.patch } },
            note: options.note,
            ...(built.replacePaths?.length ? { replacePaths: built.replacePaths } : {}),
          },
        };
  });
  if (!patched) {
    throw new Error(runtimeConfig.state.lastError ?? t("mcpServers.configUnavailable"));
  }
}
