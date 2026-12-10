import { execFile } from "node:child_process";
import path from "node:path";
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

// Antigravity reads its tool servers once, at session start. Per session: the servers its
// running agy was given ("none" for an empty list, "" when unknown after an unclean end) and
// the bearer the next turn may reuse. Any change restarts agy.
const sessions = new Map<string, { bearer?: string; catalog: string }>();
const NO_TOOLS = "none";
// Binaries that passed the version check; a failing one is checked again, so updating agy works.
const supportedBinaries = new Set<string>();

/** Forget a retired session's bearer and catalog; reports whether it had served tools. */
export function forgetAntigravityToolsSession(resourceKey: string): boolean {
  return sessions.delete(resourceKey);
}

/** Throws unless the launched agy reports a version that takes HTTP tool servers. */
async function assertAgySupportsHttpTools(
  binary: string,
  env: NodeJS.ProcessEnv,
  cwd: string | undefined,
  signal?: AbortSignal,
) {
  // A bare name or relative path resolves against the launch directory, as ACP's launch does.
  const key = `${cwd ?? ""}\0${binary}`;
  if (supportedBinaries.has(key)) {
    return;
  }
  // Only agy itself can vouch for its version: a wrapper (pnpm, node, a .cmd shim) prints its own
  // or can't run without a shell.
  if (!/^agy(\.exe)?$/i.test(path.basename(binary))) {
    throw new Error(
      `OpenClaw tools in Antigravity need a direct agy launch (agy 1.5.26 or newer), not \`${binary}\`. ` +
        "Point the Antigravity command at the agy executable (agy.exe on Windows), or turn off the acpx nativeToolsMcpBridge setting.",
    );
  }
  // Under the agent environment policy, as for the sign-in command.
  const { stdout } = await promisify(execFile)(binary, ["--version"], {
    timeout: 10_000,
    env,
    cwd,
    signal,
  }).catch(() => {
    signal?.throwIfAborted();
    return { stdout: "" };
  });
  // agy prints a bare version; anything else (a wrapper such as node, an error) is unverified.
  const match = /^\s*(\d+)\.(\d+)\.(\d+)\s*$/.exec(stdout.split("\n")[0] ?? "");
  const [major = 0, minor = 0, patch = 0] = match?.slice(1).map(Number) ?? [];
  if (!match || major * 1e6 + minor * 1e3 + patch < MIN_AGY_VERSION) {
    throw new Error(
      `OpenClaw tools in Antigravity need agy 1.5.26 or newer, and \`${binary} --version\` ` +
        `${match ? `reports ${major}.${minor}.${patch}` : "did not report an agy version"}. ` +
        "Update agy, or turn off the acpx nativeToolsMcpBridge setting.",
    );
  }
  supportedBinaries.add(key);
}

/** Records the servers this turn gives agy; true when its running agy has others. */
function install(resourceKey: string, catalog: string, bearer?: string): boolean {
  const previous = sessions.get(resourceKey);
  sessions.set(resourceKey, { catalog, ...(bearer ? { bearer } : {}) });
  return previous?.catalog !== catalog || previous.bearer !== bearer;
}

/** After an unclean end agy's servers are unknown: the next turn restarts it on a new bearer. */
function markUnknown(resourceKey: string) {
  sessions.set(resourceKey, { catalog: "" });
}

export type AntigravityToolsTurn = {
  /** The turn's tool loopback as an ACP HTTP tool server, sent on session/new, load and resume. */
  mcpServers: AntigravityHttpMcpServer[];
  /** The running session saw another tool catalog (or none): restart it before this turn. */
  reconnect: boolean;
  toolNames: readonly string[];
  /** Ends the turn's tool calls and returns their delivery facts; the record stays open. */
  drain: () => Promise<AntigravityToolsFacts | undefined>;
  /** Records what agy's process now holds, once per turn; unclean (abort, timeout, failure) means
   * the next turn restarts agy on a new bearer. */
  close: (clean: boolean) => Promise<AntigravityToolsFacts | undefined>;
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
  /** Where ACP launches agy, so the probe resolves the same executable. */
  cwd?: string;
  assertActive: () => void;
  signal?: AbortSignal;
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
      params.cwd,
      params.signal,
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
    if (loopback) {
      markUnknown(resourceKey);
      await loopback.close().catch(() => undefined);
    }
    throw error;
  }
  if (!params.enabled) {
    // Back to the configured servers: restart a session that had the bridge's, and forget it
    // only once that turn ended cleanly.
    return {
      mcpServers: [],
      reconnect: sessions.has(resourceKey),
      toolNames: [],
      drain: async () => undefined,
      close: async (clean) => {
        if (clean) {
          forgetAntigravityToolsSession(resourceKey);
        } else if (sessions.has(resourceKey)) {
          markUnknown(resourceKey);
        }
        return undefined;
      },
    };
  }
  if (!loopback) {
    // A turn core serves no tools: agy must run with no servers, not an earlier list.
    return {
      mcpServers: [],
      reconnect: install(resourceKey, NO_TOOLS),
      toolNames: [],
      drain: async () => undefined,
      close: async (clean) => {
        if (!clean) {
          markUnknown(resourceKey);
        }
        return undefined;
      },
    };
  }
  // Core serves a fresh bearer when it retired the old one: agy must restart to use it.
  const reconnect = install(
    resourceKey,
    `${loopback.url} ${loopback.catalogFingerprint}`,
    loopback.bearer,
  );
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
    // Core's close is memoized: the drain and the final close share one revoke.
    drain: async () => await loopback.close(),
    close: async (clean) => {
      if (!clean) {
        markUnknown(resourceKey);
      }
      return await loopback.close();
    },
  };
}
