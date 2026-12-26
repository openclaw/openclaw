import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { getRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";

/** Origins that a native thread sends its session key to, by MCP server name. */
export type McpSessionKeyOrigins = Record<string, string>;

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
