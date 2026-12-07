import { createHash } from "node:crypto";
import {
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  CODEX_SESSION_OVERRIDABLE_LAYER_TYPES,
  readCodexAuthoredConfigValue,
  readCodexConfigValue,
} from "./config-layer-policy.js";
import type { CodexMcpServerStatus } from "./protocol-mcp.js";
import type { CodexConfigReadResponse, JsonObject } from "./protocol.js";

type CodexMcpToolName = {
  serverName: string;
  environmentId: string | null;
  toolName: string;
  aliasName: string;
};

type Candidate = Omit<CodexMcpToolName, "aliasName"> & {
  namespace: string;
  name: string;
  rawNamespace: string;
  rawTool: string;
};

const sanitize = (value: string) => value.replace(/[^a-zA-Z0-9_]/gu, "_") || "_";
const connectorPart = (value: string) =>
  (
    value
      .replace(/[^a-zA-Z0-9]/gu, "-")
      .toLowerCase()
      .replace(/^-+|-+$/g, "") || "app"
  ).replaceAll("-", "_");
const hash = (value: string) => createHash("sha1").update(value).digest("hex").slice(0, 12);
const hashSuffix = (value: string) => "_" + hash(value);

export function resolveCodexMcpToolNaming(
  config: JsonObject,
  nativeConfig: CodexConfigReadResponse | undefined,
) {
  const value = (key: string) => {
    const native =
      nativeConfig &&
      (readCodexAuthoredConfigValue(nativeConfig, key) ??
        readCodexConfigValue(nativeConfig.config, key));
    const origin = nativeConfig?.origins[key] ?? nativeConfig?.origins[key + ".enabled"];
    return origin && !CODEX_SESSION_OVERRIDABLE_LAYER_TYPES.has(origin.name.type)
      ? native
      : (readCodexConfigValue(config, key) ?? native);
  };
  const nonPrefixed = value("features.non_prefixed_mcp_tool_names");
  const settings = asOptionalRecord(nonPrefixed);
  const enabled = nonPrefixed === true || settings?.enabled === true;
  const serverNames =
    settings?.server_names ?? value("features.non_prefixed_mcp_tool_names.server_names");
  return {
    prefix: !enabled || Array.isArray(serverNames),
    nonPrefixedServers:
      enabled && Array.isArray(serverNames)
        ? serverNames.filter((name): name is string => typeof name === "string")
        : [],
    environmentQualified: value("features.multi_environment_mcp") === true,
  };
}

export function resolveCodexMcpToolNames(
  statuses: readonly CodexMcpServerStatus[],
  options: ReturnType<typeof resolveCodexMcpToolNaming>,
): CodexMcpToolName[] {
  if (statuses.some((status) => status.toolsError)) {
    return [];
  }
  const seen = new Set<string>();
  const candidates: Candidate[] = [];
  for (const status of statuses) {
    for (const [toolName, raw] of Object.entries(status.tools)) {
      let namespace = status.name;
      let name = toolName;
      let connectorId: string | undefined;
      if (status.name === "codex_apps") {
        const metadata = asOptionalRecord(asOptionalRecord(raw)?._meta);
        connectorId = normalizeOptionalString(metadata?.connector_id);
        const connectorName =
          normalizeOptionalString(metadata?.connector_name) ??
          normalizeOptionalString(metadata?.connector_display_name);
        name = connectorPart(name);
        for (const part of [connectorName, connectorId]) {
          if (!part) {
            continue;
          }
          const prefix = connectorPart(part);
          if (name.startsWith(prefix) && name.length > prefix.length) {
            name = name.slice(prefix.length);
            break;
          }
        }
        if (connectorName !== undefined) {
          namespace += "__" + connectorPart(connectorName);
        }
      }
      const environmentId = status.environmentId ?? null;
      const environment = options.environmentQualified ? environmentId : null;
      const serverIdentity =
        environment === null ? status.name : JSON.stringify([environment, status.name]);
      const rawNamespace = [serverIdentity, namespace, connectorId ?? ""].join("\0");
      const rawTool = [rawNamespace, name, toolName].join("\0");
      if (seen.has(rawTool)) {
        continue;
      }
      seen.add(rawTool);
      if (environment !== null) {
        namespace = hash(environment) + "__" + namespace;
      }
      namespace = sanitize(namespace);
      if (
        options.prefix &&
        !options.nonPrefixedServers.includes(status.name) &&
        !namespace.startsWith("mcp__")
      ) {
        namespace = "mcp__" + namespace;
      }
      candidates.push({
        serverName: status.name,
        environmentId,
        toolName,
        namespace,
        name: sanitize(name),
        rawNamespace,
        rawTool,
      });
    }
  }
  const namespaces = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    const identities = namespaces.get(candidate.namespace) ?? new Set<string>();
    identities.add(candidate.rawNamespace);
    namespaces.set(candidate.namespace, identities);
  }
  for (const candidate of candidates) {
    if ((namespaces.get(candidate.namespace)?.size ?? 0) > 1) {
      const suffix = hashSuffix(candidate.rawNamespace);
      candidate.namespace = candidate.namespace.endsWith("__")
        ? candidate.namespace.slice(0, -2) + suffix + "__"
        : candidate.namespace + suffix;
    }
  }
  const names = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    const key = candidate.namespace + "\0" + candidate.name;
    const identities = names.get(key) ?? new Set<string>();
    identities.add(candidate.rawTool);
    names.set(key, identities);
  }
  for (const candidate of candidates) {
    if ((names.get(candidate.namespace + "\0" + candidate.name)?.size ?? 0) > 1) {
      candidate.name += hashSuffix(candidate.rawTool);
    }
  }
  candidates.sort((a, b) => Buffer.compare(Buffer.from(a.rawTool), Buffer.from(b.rawTool)));
  const used = new Set<string>();
  return candidates.map((candidate) => {
    let namespace = candidate.namespace;
    let name = candidate.name;
    if (namespace.length + name.length + 2 > 128 || used.has(namespace + name)) {
      for (let attempt = 0; ; attempt++) {
        const suffix = hashSuffix(candidate.rawTool + (attempt ? "\0" + attempt : ""));
        const maxToolLength = Math.max(0, 128 - candidate.namespace.length - 2);
        if (maxToolLength >= suffix.length) {
          namespace = candidate.namespace;
          name = candidate.name.slice(0, maxToolLength - suffix.length) + suffix;
        } else {
          namespace = candidate.namespace.slice(0, 128 - suffix.length - 2);
          name = suffix;
        }
        if (!used.has(namespace + name)) {
          break;
        }
      }
    }
    used.add(namespace + name);
    return {
      serverName: candidate.serverName,
      environmentId: candidate.environmentId,
      toolName: candidate.toolName,
      aliasName:
        namespace === "functions"
          ? name
          : namespace.endsWith("_") || name.startsWith("_")
            ? namespace + name
            : namespace + "__" + name,
    };
  });
}
