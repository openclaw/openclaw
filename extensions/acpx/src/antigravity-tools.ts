import { execFile } from "node:child_process";
import type { AgentHarnessAttemptParamsV2 } from "openclaw/plugin-sdk/agent-harness-runtime";

const SERVER_NAME = "openclaw";
// agy 1.5.26 first takes HTTP tool servers from session/new in its default mode; older
// releases ignore them silently.
const MIN_AGY_VERSION = [1, 5, 26] as const;

type HostCapabilities = AgentHarnessAttemptParamsV2["hostCapabilities"];
type ToolLoopback = NonNullable<
  Awaited<ReturnType<NonNullable<HostCapabilities["openToolLoopback"]>>>
>;
export type AntigravityToolsFacts = Awaited<ReturnType<ToolLoopback["close"]>>;
export type AntigravityHttpMcpServer = {
  type: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
};

type Logger = { warn?: (message: string) => void };

// Antigravity reads its tool servers once, at session start, so a session keeps one bearer
// for its life and reconnects when the served catalog changes.
const sessions = new Map<string, { bearer: string; catalog: string }>();
const versions = new Map<string, Promise<string>>();

/** Forget a retired session's bearer and catalog; reports whether it had served tools. */
export function forgetAntigravityToolsSession(resourceKey: string): boolean {
  return sessions.delete(resourceKey);
}

function readAgyVersion(binary: string): Promise<string> {
  let version = versions.get(binary);
  if (!version) {
    version = new Promise((resolve) => {
      execFile(binary, ["--version"], { timeout: 10_000 }, (_error, stdout) => {
        resolve(stdout.trim());
      });
    });
    versions.set(binary, version);
  }
  return version;
}

/** Throws when the launched agy is too old to take HTTP tool servers. */
async function assertAgySupportsHttpTools(command: string[], logger?: Logger) {
  const binary = command[0];
  const found = binary ? await readAgyVersion(binary) : "";
  const parts = /(\d+)\.(\d+)\.(\d+)/.exec(found)?.slice(1).map(Number);
  if (!parts) {
    logger?.warn?.(`acpx-antigravity: could not read the agy version from "${found}"`);
    return;
  }
  for (const [i, min] of MIN_AGY_VERSION.entries()) {
    const part = parts[i] ?? 0;
    if (part !== min) {
      if (part > min) {
        return;
      }
      throw new Error(
        `OpenClaw tools in Antigravity need agy 1.5.26 or newer (found ${parts.join(".")}). ` +
          "Update agy, or turn off the acpx nativeToolsMcpBridge setting.",
      );
    }
  }
}

export type AntigravityToolsTurn = {
  /** The turn's tool loopback as an ACP HTTP tool server, sent on session/new, load and resume. */
  mcpServers: AntigravityHttpMcpServer[];
  /** The running session saw another tool catalog (or none): restart it before this turn. */
  reconnect: boolean;
  toolNames: readonly string[];
  close: () => Promise<AntigravityToolsFacts | undefined>;
};

/** Serve this turn's OpenClaw tools to Antigravity through the host's MCP loopback. */
export async function prepareAntigravityToolsTurn(params: {
  hostCapabilities: HostCapabilities;
  enabled: boolean;
  includeShell: boolean;
  resourceKey: string;
  command: string[];
  assertActive: () => void;
  logger?: Logger;
}): Promise<AntigravityToolsTurn> {
  const { resourceKey } = params;
  const open = params.hostCapabilities.openToolLoopback;
  if (params.enabled && !open) {
    params.logger?.warn?.("acpx-antigravity: this OpenClaw has no tool loopback; tools are off");
  }
  if (params.enabled && open) {
    await assertAgySupportsHttpTools(params.command, params.logger);
    params.assertActive();
  }
  const loopback = !params.enabled
    ? undefined
    : await open?.({
        bearer: sessions.get(resourceKey)?.bearer,
        ...(params.includeShell ? { hostOwnedTools: ["exec", "process"] } : {}),
        // Core refuses a yield's resume run for a runtime without exact tool policy enforcement.
        excludedTools: ["sessions_yield"],
      });
  params.assertActive();
  if (!loopback) {
    return {
      mcpServers: [],
      reconnect: forgetAntigravityToolsSession(resourceKey),
      toolNames: [],
      close: async () => undefined,
    };
  }
  const reconnect = sessions.get(resourceKey)?.catalog !== loopback.catalogFingerprint;
  sessions.set(resourceKey, { bearer: loopback.bearer, catalog: loopback.catalogFingerprint });
  return {
    mcpServers: [
      {
        type: "http",
        name: SERVER_NAME,
        url: loopback.url,
        headers: Object.entries(loopback.headers).map(([name, value]) => ({ name, value })),
      },
    ],
    reconnect,
    toolNames: loopback.toolNames,
    close: async () => await loopback.close(),
  };
}
