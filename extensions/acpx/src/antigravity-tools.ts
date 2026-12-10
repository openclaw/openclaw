import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type { AgentHarnessAttemptParamsV2 } from "openclaw/plugin-sdk/agent-harness-runtime";
import { signInEnvironment } from "./native-cli-sign-in.js";

const SERVER_NAME = "openclaw";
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

const sessions = new Map<string, { bearer?: string; catalog: string }>();
const NO_TOOLS = "none";
const supportedBinaries = new Set<string>();

export function forgetAntigravityToolsSession(resourceKey: string): boolean {
  return sessions.delete(resourceKey);
}

async function assertAgySupportsHttpTools(
  binary: string,
  env: NodeJS.ProcessEnv,
  cwd: string | undefined,
  signal?: AbortSignal,
) {
  const key = `${cwd ?? ""}\0${binary}`;
  if (supportedBinaries.has(key)) {
    return;
  }
  if (!/^agy(\.exe)?$/i.test(path.basename(binary))) {
    throw new Error(
      `OpenClaw tools in Antigravity need a direct agy launch (agy 1.5.26 or newer), not \`${binary}\`. ` +
        "Point the Antigravity command at the agy executable (agy.exe on Windows), or turn off the acpx nativeToolsMcpBridge setting.",
    );
  }
  const { stdout } = await promisify(execFile)(binary, ["--version"], {
    timeout: 10_000,
    env,
    cwd,
    signal,
  }).catch(() => {
    signal?.throwIfAborted();
    return { stdout: "" };
  });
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

function install(resourceKey: string, catalog: string, bearer?: string): boolean {
  const previous = sessions.get(resourceKey);
  sessions.set(resourceKey, { catalog, ...(bearer ? { bearer } : {}) });
  return previous?.catalog !== catalog || previous.bearer !== bearer;
}

function markUnknown(resourceKey: string) {
  sessions.set(resourceKey, { catalog: "" });
}

export type AntigravityToolsTurn = {
  mcpServers: AntigravityHttpMcpServer[];
  reconnect: boolean;
  toolNames: readonly string[];
  drain: () => Promise<AntigravityToolsFacts | undefined>;
  close: (clean: boolean) => Promise<AntigravityToolsFacts | undefined>;
};

export async function prepareAntigravityToolsTurn(params: {
  hostCapabilities: HostCapabilities;
  enabled: boolean;
  includeShell: boolean;
  env?: { allow?: readonly string[]; block?: readonly string[] };
  resourceKey: string;
  command: string[];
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
        excludedTools: ["sessions_yield"],
      });
  try {
    params.assertActive();
  } catch (error) {
    if (loopback) {
      markUnknown(resourceKey);
      await loopback.close().catch(() => undefined);
    }
    throw error;
  }
  if (!params.enabled) {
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
    drain: async () => await loopback.close(),
    close: async (clean) => {
      if (!clean) {
        markUnknown(resourceKey);
      }
      return await loopback.close();
    },
  };
}
