import { normalizeOptionalString } from "../../packages/normalization-core/src/string-coerce.js";
import type { CommandArgValues } from "./commands-registry.types.js";

type CommandArgsFormatter = (values: CommandArgValues) => string | undefined;

function normalizeArgValue(value: unknown): string | undefined {
  if (value == null) {
    return undefined;
  }
  if (typeof value === "string") {
    return normalizeOptionalString(value);
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return normalizeOptionalString(String(value));
  }
  if (typeof value === "symbol" || typeof value === "function") {
    return normalizeOptionalString(value.toString());
  }
  return JSON.stringify(value) || undefined;
}

function formatActionArgs(
  values: CommandArgValues,
  pathActions: readonly string[] = ["show", "get"],
): string | undefined {
  const action = normalizeArgValue(values.action)?.toLowerCase();
  const path = normalizeArgValue(values.path);
  const value = normalizeArgValue(values.value);
  if (!action) {
    return undefined;
  }
  if (action === "set" && path && value) {
    return `${action} ${path}=${value}`;
  }
  const includesPath = action === "set" || action === "unset" || pathActions.includes(action);
  return path && includesPath ? `${action} ${path}` : action;
}

export function formatExecAssignment(name: string, value: string): string {
  return `${name}=${value}`;
}

function formatNamedArgs(
  values: CommandArgValues,
  names: readonly string[],
  format: (name: string, value: string) => string,
): string | undefined {
  const parts: string[] = [];
  for (const name of names) {
    const value = normalizeArgValue(values[name]);
    if (value) {
      parts.push(format(name, value));
    }
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

export const COMMAND_ARG_FORMATTERS: Record<string, CommandArgsFormatter> = {
  config: formatActionArgs,
  mcp: formatActionArgs,
  plugins: (values) => formatActionArgs(values, ["show", "get", "enable", "disable"]),
  debug: (values) => formatActionArgs(values, []),
  queue: (values) =>
    formatNamedArgs(values, ["mode", "debounce", "cap", "drop"], (name, value) =>
      name === "mode" ? value : `${name}:${value}`,
    ),
  exec: (values) =>
    formatNamedArgs(values, ["host", "security", "ask", "node"], formatExecAssignment),
};
