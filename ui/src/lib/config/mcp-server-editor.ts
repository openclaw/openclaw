import { isHttpUrl } from "@openclaw/net-policy/url-protocol";
import { collectBaseArrayPaths } from "../../../../src/config/patch-replace-paths.js";
import { t } from "../../i18n/index.ts";
import { registerMcpEnglish } from "../../i18n/locales/en-mcp.ts";
import { configSettingId, isConfigSettingWithin } from "../config-setting-id.ts";
import type {
  McpServerSummary,
  McpServerTransport,
  McpServersPatchBuildResult,
} from "./mcp-servers.ts";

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

export function parseMcpTarget(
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

export function buildToggleMcpServerPatch(
  servers: Readonly<Record<string, unknown>>,
  name: string,
  enabled: boolean,
): McpServersPatchBuildResult {
  if (!Object.hasOwn(servers, name)) {
    return { error: t("mcpServers.missing", { name }) };
  }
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
