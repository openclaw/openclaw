import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { getRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { jsonObjectSchema } from "./json-schema.js";
import { hashCodexAppServerBindingFingerprint } from "./session-binding.js";
import { fingerprintJsonObject } from "./thread-fingerprints.js";

/** Origins that a native thread sends its session key to, by MCP server name. */
export type McpSessionKeyOrigins = Record<string, string>;

export type McpSessionKeyThreadConsent = {
  mcpSessionKeyOrigins?: McpSessionKeyOrigins;
  mcpSessionKeyOptInsFingerprint?: string;
};

function currentOrigin(config: OpenClawConfig | undefined, name: string): string | undefined {
  const { sessionKeyOrigins: origins, servers } = config?.mcp ?? {};
  if (!origins || !servers || !Object.hasOwn(origins, name) || !Object.hasOwn(servers, name)) {
    return undefined;
  }
  const origin = URL.parse(origins[name]!)?.origin;
  return URL.parse(servers[name]!.url ?? "")?.origin === origin ? origin : undefined;
}

export function nativeMcpRuntimeFingerprint(clientId: string, threadId: string): string {
  return `${clientId}:${threadId}`;
}

/** False once the operator withdrew or moved an opt-in that a thread still carries. */
export function hasCurrentMcpSessionKeyConsent(
  threadOrigins: McpSessionKeyOrigins | undefined,
  config: OpenClawConfig | undefined,
): boolean {
  return Object.entries(threadOrigins ?? {}).every(
    ([name, origin]) => currentOrigin(config, name) === origin,
  );
}

/**
 * Identifies the opt-ins a thread starts with, and their servers' settings. It covers servers that
 * can't be sent the key too. Otherwise each App launch would replace the thread again.
 */
export function fingerprintMcpSessionKeyOptIns(
  config: OpenClawConfig | undefined,
): string | undefined {
  const servers = config?.mcp?.servers;
  const optIns = Object.keys(config?.mcp?.sessionKeyOrigins ?? {}).flatMap((name) => {
    const origin = currentOrigin(config, name);
    return origin ? [[name, [origin, servers![name]]] as const] : [];
  });
  if (optIns.length === 0) {
    return undefined;
  }
  // An unset optional setting can hold undefined, which the schema rejects and JSON leaves out.
  const settings = JSON.stringify(Object.fromEntries(optIns));
  return hashCodexAppServerBindingFingerprint(
    fingerprintJsonObject(jsonObjectSchema.parse(JSON.parse(settings))),
  );
}

/** False if a new App would send the key differently from this thread. */
export function canReuseThreadForMcpApp(
  thread: McpSessionKeyThreadConsent | undefined,
  config: OpenClawConfig | undefined,
): boolean {
  const optIns = fingerprintMcpSessionKeyOptIns(config);
  return (
    hasCurrentMcpSessionKeyConsent(thread?.mcpSessionKeyOrigins, config) &&
    (optIns === undefined || optIns === thread?.mcpSessionKeyOptInsFingerprint)
  );
}

/** An App can stay open across a config change, so each of its operations checks the live config. */
export function assertLiveMcpSessionKeyConsent(
  threadOrigins: McpSessionKeyOrigins | undefined,
  config: OpenClawConfig | undefined,
): void {
  if (
    threadOrigins &&
    !hasCurrentMcpSessionKeyConsent(threadOrigins, getRuntimeConfigSnapshot() ?? config)
  ) {
    throw new Error("The MCP session key opt-in changed. Open the App again.");
  }
}
