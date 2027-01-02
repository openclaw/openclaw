import type { CodexPluginOwnedApp } from "./plugin-inventory.js";
import { isJsonObject, type JsonObject } from "./protocol.js";

export function buildCodexAppApprovalOverrides(
  config: Record<string, unknown>,
  app: Pick<CodexPluginOwnedApp, "id" | "approvalOverrideToolConfigKeys">,
): JsonObject {
  const appsRoot = config.apps;
  const appConfig = isJsonObject(appsRoot) ? appsRoot[app.id] : undefined;
  if (!isJsonObject(appConfig)) {
    return {};
  }
  const overrides: JsonObject = {};
  const keys = app.approvalOverrideToolConfigKeys;
  for (const [section, fields] of [
    ["tools", { approval_mode: "auto" }],
    ["links", { approvals_reviewer: "user", default_tools_approval_mode: "auto" }],
  ] as const) {
    const entries = appConfig[section];
    if (!isJsonObject(entries)) {
      continue;
    }
    const projected = Object.entries(entries)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .filter(
        ([name, value]) =>
          isJsonObject(value) &&
          (section !== "tools" || !keys || keys.includes(name)) &&
          Object.keys(fields).some((field) => value[field] !== undefined && value[field] !== null),
      )
      .map(([name]): [string, JsonObject] => [name, fields]);
    if (projected.length > 0) {
      overrides[section] = Object.fromEntries(projected);
    }
  }
  return overrides;
}
