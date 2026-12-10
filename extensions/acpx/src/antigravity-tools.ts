import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AgentHarnessAttemptParamsV2 } from "openclaw/plugin-sdk/agent-harness-runtime";
import { signInEnvironment } from "./native-cli-sign-in.js";

const SERVER_NAME = "openclaw";
// agy 1.5.26 first takes HTTP tool servers from session/new in its default mode; older
// releases ignore them silently.
const MIN_AGY_VERSION = 1_005_026;

type HostCapabilities = AgentHarnessAttemptParamsV2["hostCapabilities"];
type ToolLoopback = NonNullable<
  Awaited<ReturnType<NonNullable<HostCapabilities["openToolLoopback"]>>>
>;
export type AntigravityToolsFacts = Awaited<ReturnType<ToolLoopback["close"]>>;
type AntigravityHttpMcpServer = {
  type: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
};

type Logger = { warn?: (message: string) => void };

// Antigravity reads its tool servers once, at session start, so a session keeps one bearer
// for its life and reconnects when the served catalog changes.
const sessions = new Map<string, { bearer: string; catalog: string }>();
// Binaries that passed the version check; a failing one is checked again, so updating agy works.
const supportedBinaries = new Set<string>();

/** Forget a retired session's bearer and catalog; reports whether it had served tools. */
export function forgetAntigravityToolsSession(resourceKey: string): boolean {
  return sessions.delete(resourceKey);
}

/** Throws when the launched agy is too old to take HTTP tool servers. */
async function assertAgySupportsHttpTools(binary: string, env: NodeJS.ProcessEnv, logger?: Logger) {
  if (supportedBinaries.has(binary)) {
    return;
  }
  // Under the agent environment policy, as for the sign-in command.
  const { stdout } = await promisify(execFile)(binary, ["--version"], {
    timeout: 10_000,
    env,
  }).catch(() => ({ stdout: "" }));
  const [major = 0, minor = 0, patch = 0] =
    /(\d+)\.(\d+)\.(\d+)/.exec(stdout)?.slice(1).map(Number) ?? [];
  if (!major) {
    logger?.warn?.("acpx-antigravity: could not read the agy version");
  } else if (major * 1e6 + minor * 1e3 + patch < MIN_AGY_VERSION) {
    throw new Error(
      `OpenClaw tools in Antigravity need agy 1.5.26 or newer (found ${major}.${minor}.${patch}). ` +
        "Update agy, or turn off the acpx nativeToolsMcpBridge setting.",
    );
  } else {
    supportedBinaries.add(binary);
  }
}

export type AntigravityToolsTurn = {
  /** The turn's tool loopback as an ACP HTTP tool server, sent on session/new, load and resume. */
  mcpServers: AntigravityHttpMcpServer[];
  /** The running session saw another tool catalog (or none): restart it before this turn. */
  reconnect: boolean;
  toolNames: readonly string[];
  /** After an unclean end (abort, timeout, failure) the next turn restarts agy on a new bearer. */
  close: (clean?: boolean) => Promise<AntigravityToolsFacts | undefined>;
};

/** Serve this turn's OpenClaw tools to Antigravity through the host's MCP loopback. */
export async function prepareAntigravityToolsTurn(params: {
  hostCapabilities: HostCapabilities;
  enabled: boolean;
  includeShell: boolean;
  /** The agent environment policy (agentProcessEnvAllow/Block). */
  env?: { allow?: readonly string[]; block?: readonly string[] };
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
    await assertAgySupportsHttpTools(
      params.command[0] ?? "",
      signInEnvironment(params.env ?? {}),
      params.logger,
    );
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
  try {
    params.assertActive();
  } catch (error) {
    // The turn ended during the open: it never gets the handle, so revoke the grant here.
    forgetAntigravityToolsSession(resourceKey);
    await loopback?.close().catch(() => undefined);
    throw error;
  }
  if (!loopback) {
    return {
      mcpServers: [],
      reconnect: forgetAntigravityToolsSession(resourceKey),
      toolNames: [],
      close: async () => undefined,
    };
  }
  const catalog = `${loopback.url} ${loopback.catalogFingerprint}`;
  const previous = sessions.get(resourceKey);
  // Core serves a fresh bearer when it retired the old one: agy must restart to use it.
  const reconnect = previous?.catalog !== catalog || previous.bearer !== loopback.bearer;
  sessions.set(resourceKey, { bearer: loopback.bearer, catalog });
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
    close: async (clean = true) => {
      if (!clean) {
        forgetAntigravityToolsSession(resourceKey);
      }
      return await loopback.close();
    },
  };
}
