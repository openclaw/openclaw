import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isDangerousHostEnvVarName,
  isDangerousHostInheritedEnvVarName,
  normalizeEnvVarKey,
} from "../infra/host-env-security.js";

const MCP_EXPLICIT_CREDENTIAL_ENV_KEYS = new Set([
  "AMQP_URL",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SECURITY_TOKEN",
  "AWS_SESSION_TOKEN",
  "AZURE_CLIENT_ID",
  "AZURE_CLIENT_SECRET",
  "DATABASE_URL",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GITLAB_TOKEN",
  "MONGODB_URI",
  "NODE_AUTH_TOKEN",
  "NPM_TOKEN",
  "REDIS_URL",
]);

function isDangerousMcpStdioEnvVarName(rawKey: string): boolean {
  if (isDangerousHostEnvVarName(rawKey)) {
    return true;
  }
  const key = normalizeEnvVarKey(rawKey);
  if (!key || MCP_EXPLICIT_CREDENTIAL_ENV_KEYS.has(key.toUpperCase())) {
    return false;
  }
  return isDangerousHostInheritedEnvVarName(key);
}

function toMcpFilteredStringRecord(
  value: unknown,
  onDroppedEntry?: (key: string, value: unknown) => void,
  filterEnv = false,
): Record<string, string> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  let droppedByKey = false;
  const entries: Array<[string, string]> = [];
  for (const [key, entry] of Object.entries(value)) {
    if (filterEnv && isDangerousMcpStdioEnvVarName(key)) {
      droppedByKey = true;
    } else if (
      typeof entry === "string" ||
      typeof entry === "number" ||
      typeof entry === "boolean"
    ) {
      entries.push([key, String(entry)]);
      continue;
    }
    onDroppedEntry?.(key, entry);
  }
  return entries.length > 0 || droppedByKey ? Object.fromEntries(entries) : undefined;
}

export function toMcpStringRecord(
  value: unknown,
  options?: { onDroppedEntry?: (key: string, value: unknown) => void },
): Record<string, string> | undefined {
  return toMcpFilteredStringRecord(value, options?.onDroppedEntry);
}

export function toMcpEnvRecord(
  value: unknown,
  options?: { onDroppedEntry?: (key: string, value: unknown) => void },
): Record<string, string> | undefined {
  return toMcpFilteredStringRecord(value, options?.onDroppedEntry, true);
}
