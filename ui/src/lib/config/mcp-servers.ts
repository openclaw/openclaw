import { redactSensitiveUrlLikeString } from "@openclaw/net-policy/redact-sensitive-url";
import { isHttpUrl } from "@openclaw/net-policy/url-protocol";
import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { collectBaseArrayPaths } from "../../../../src/config/patch-replace-paths.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { t } from "../../i18n/index.ts";
import { registerMcpEnglish } from "../../i18n/locales/en-mcp.ts";
import { configSettingId, isConfigSettingWithin } from "../config-setting-id.ts";
import { createInitialSecretsStoreState, setSecretsStoreEntry } from "../secrets-store/index.ts";
import type { RuntimeConfigCapability } from "./runtime-config-capability.ts";

registerMcpEnglish();

export function linkedMcpServerName(
  setting: string | null | undefined,
  servers: readonly McpServerSummary[] | null,
): string | undefined {
  if (
    !setting ||
    !servers ||
    servers.some(({ name }) => setting === `mcp.servers.${name}.enabled`)
  ) {
    return undefined;
  }
  const current = servers.find(({ name }) =>
    isConfigSettingWithin(setting, configSettingId(["mcp", "servers", name])),
  );
  if (current) {
    return setting === configSettingId(["mcp", "servers", current.name, "enabled"])
      ? undefined
      : current.name;
  }
  const former = servers.filter(({ name }) => {
    const prefix = `mcp.servers.${name}`;
    return name.includes(".") && (setting === prefix || setting.startsWith(`${prefix}.`));
  });
  return former.length === 1 ? former[0]?.name : undefined;
}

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

function splitMcpCommandLine(value: string): string[] | null {
  const parts: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let tokenStarted = false;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index] ?? "";
    if (!quote && /\s/u.test(char)) {
      if (tokenStarted) {
        parts.push(current);
        current = "";
        tokenStarted = false;
      }
      continue;
    }
    tokenStarted = true;
    if (char === "\\" && quote === '"') {
      let slashCount = 1;
      while (value[index + slashCount] === "\\") {
        slashCount += 1;
      }
      const next = value[index + slashCount];
      if (next === '"') {
        current += "\\".repeat(Math.floor(slashCount / 2));
        if (slashCount % 2 === 0) {
          quote = null;
        } else {
          current += '"';
        }
        index += slashCount;
      } else {
        current += "\\".repeat(slashCount);
        index += slashCount - 1;
      }
      continue;
    }
    if (char === "\\" && quote === null) {
      const next = value[index + 1];
      if (next && (next === '"' || next === "'" || /\s/u.test(next))) {
        current += next;
        index += 1;
      } else {
        current += char;
      }
      continue;
    }
    if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    current += char;
  }

  if (quote) {
    return null;
  }
  if (tokenStarted) {
    parts.push(current);
  }
  return parts;
}

function parseMcpTarget(
  target: string,
  transport: McpServerTransport,
): Record<string, unknown> | null {
  if (transport !== "stdio") {
    return isHttpUrl(target) ? { url: target, transport } : null;
  }
  if (/^https?:\/\//i.test(target)) {
    return null;
  }
  const [command, ...args] = splitMcpCommandLine(target.trim()) ?? [];
  if (!command) {
    return null;
  }
  return args.length > 0 ? { command, args } : { command };
}

export type McpServerOwnApp = {
  clientId: string;
  issuer: string;
  secretName: string;
  newSecretValue?: string;
};

type McpServerAddRequest = {
  target: string;
  transport: McpServerTransport;
  ownApp?: McpServerOwnApp;
};

export function mcpServerConfigFromForm(form: McpServerAddRequest): Record<string, unknown> | null {
  const config = parseMcpTarget(form.target, form.transport);
  const app = form.ownApp;
  return config && app
    ? {
        ...config,
        auth: "oauth",
        oauth: {
          clientId: app.clientId,
          issuer: app.issuer,
          clientSecret: { source: "store", provider: "default", id: app.secretName },
        },
      }
    : config;
}

export async function saveMcpServerFormSecret(
  form: McpServerAddRequest,
  client: GatewayBrowserClient | null,
): Promise<void> {
  const app = form.ownApp;
  if (!app?.newSecretValue) {
    return;
  }
  const store = createInitialSecretsStoreState({ client, connected: client !== null });
  const saved = await setSecretsStoreEntry(store, {
    name: app.secretName,
    value: app.newSecretValue,
    kind: "secret",
    allowedHosts: "",
  });
  if (!saved) {
    throw new Error(store.error ?? t("mcpServers.configUnavailable"));
  }
}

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
      // Command only: stdio args routinely carry tokens, and this projection
      // is visible to read-only operators.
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
                : transport !== "stdio" && transport !== "invalid" && parseMcpTarget(url, transport)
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

export function buildToggleMcpServerPatch(
  servers: Readonly<Record<string, unknown>>,
  name: string,
  enabled: boolean,
): McpServersPatchBuildResult {
  if (!Object.hasOwn(servers, name)) {
    return { error: t("mcpServers.missing", { name }) };
  }
  // Enabling deletes the key so the config keeps its enabled-by-default shape.
  return { patch: { [name]: { enabled: enabled ? null : false } } };
}

export function buildRemoveMcpServerPatch(
  servers: Readonly<Record<string, unknown>>,
  name: string,
): McpServersPatchBuildResult {
  return Object.hasOwn(servers, name)
    ? {
        patch: { [name]: null },
        replacePaths: collectBaseArrayPaths(servers[name], `mcp.servers.${name}`),
      }
    : { error: t("mcpServers.missing", { name }) };
}

/**
 * Apply one mutation to config.mcp.servers through the shared config seam.
 * The builder runs after pending editor writes settle so duplicate/existence
 * decisions use the same snapshot as the patch base hash. config.patch uses
 * RFC 7396 semantics, so return a minimal fragment with explicit deletion nulls.
 */
export async function patchMcpServers(
  runtimeConfig: RuntimeConfigCapability,
  options: {
    buildPatch: (servers: Readonly<Record<string, unknown>>) => McpServersPatchBuildResult;
    note: string;
    requireUnusedStoreName?: string;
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
            requireUnusedStoreName: options.requireUnusedStoreName,
            ...(built.replacePaths?.length ? { replacePaths: built.replacePaths } : {}),
          },
        };
  });
  if (!patched) {
    throw new Error(runtimeConfig.state.lastError ?? t("mcpServers.configUnavailable"));
  }
}
