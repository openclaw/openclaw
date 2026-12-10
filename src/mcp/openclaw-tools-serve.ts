/**
 * Standalone MCP server for selected built-in OpenClaw tools.
 *
 * Run via: node --import tsx src/mcp/openclaw-tools-serve.ts
 * Or: bun src/mcp/openclaw-tools-serve.ts
 */
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { resolveRequesterToolPolicies } from "../agents/requester-tool-policy.js";
import { withPreparedSessionCapabilityRead } from "../agents/subagents/spawn/subagent-session-store.js";
import { isToolAllowedByPolicies } from "../agents/tool-policy-match.js";
import { AUTOMATIONS_TOOL_NAME } from "../agents/tools/automations-tool-name.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { createCronTool } from "../agents/tools/cron-tool.js";
import { createSystemAgentTool } from "../agents/tools/system-agent-tool.js";
import { captureRuntimeConfigAsyncReader, getRuntimeConfig } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { routeLogsToStderr } from "../logging/console.js";
import {
  OPENCLAW_TOOLS_MCP_AGENT_SESSION_KEY_ENV,
  resolveToolsMcpAgentSessionKey as resolveOpenClawToolsMcpAgentSessionKey,
  resolveToolsMcpAgentId,
  resolveToolsMcpSessionContext,
} from "./agent-session-env.js";
import {
  OPENCLAW_MCP_CLI_CAPTURE_KEY_ENV,
  OPENCLAW_MCP_LOOPBACK_URL_ENV,
  OPENCLAW_MCP_TOKEN_ENV,
  OPENCLAW_TOOLS_LOOPBACK_BRIDGE_ARG,
  resolveOpenClawToolsMcpSystemAgentApproval,
  resolveOpenClawToolsMcpSystemAgentSurface,
  resolveOpenClawToolsMcpToolSelection,
} from "./openclaw-tools-serve-config.js";
import { connectToolsMcpServerToStdio, createToolsMcpServer } from "./tools-stdio-server.js";

export {
  OPENCLAW_TOOLS_MCP_SYSTEM_AGENT_SURFACE_ENV,
  OPENCLAW_TOOLS_MCP_TOOLS_ENV,
} from "./openclaw-tools-serve-config.js";

export { OPENCLAW_TOOLS_MCP_AGENT_SESSION_KEY_ENV } from "./agent-session-env.js";

export async function resolveOpenClawToolsForMcp(
  params: {
    agentId?: string;
    config?: OpenClawConfig;
  } = {},
): Promise<AnyAgentTool[]> {
  const selection = resolveOpenClawToolsMcpToolSelection();
  const agentSessionKey = resolveOpenClawToolsMcpAgentSessionKey();
  const tools = selection.map((tool) => {
    if (tool === "openclaw") {
      return createSystemAgentTool({
        agentId: params.agentId,
        surface: resolveOpenClawToolsMcpSystemAgentSurface(),
        ...resolveOpenClawToolsMcpSystemAgentApproval(),
      });
    }
    if (!agentSessionKey) {
      throw new Error(`${OPENCLAW_TOOLS_MCP_AGENT_SESSION_KEY_ENV} is required`);
    }
    const context = resolveToolsMcpSessionContext({ agentSessionKey, agentId: params.agentId });
    return createCronTool({
      agentSessionKey,
      agentId: context.agentId,
      // Same host-config resolution as plugin-tools-serve: the advertised cron
      // surface must reflect this deployment's cron.triggers.enabled gate.
      config: params.config ?? getRuntimeConfig(),
      creatorToolAllowlist: [{ name: AUTOMATIONS_TOOL_NAME }],
    });
  });
  if (!agentSessionKey) {
    return tools;
  }
  const requesterPolicies = await withPreparedSessionCapabilityRead(() =>
    resolveRequesterToolPolicies({
      config: params.config ?? getRuntimeConfig(),
      agentId: params.agentId,
      sessionKey: agentSessionKey,
      senderPolicyMode: "never",
    }),
  );
  return tools.filter((tool) =>
    isToolAllowedByPolicies(tool.name, [
      requesterPolicies.groupPolicy,
      requesterPolicies.senderPolicy,
      requesterPolicies.subagentPolicy,
      requesterPolicies.inheritedToolPolicy,
    ]),
  );
}

function readRequiredLoopbackEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required in ${OPENCLAW_TOOLS_LOOPBACK_BRIDGE_ARG} mode`);
  }
  return value;
}

function readJsonRpcRequestId(line: string): string | number | null | undefined {
  try {
    const parsed = JSON.parse(line) as { id?: unknown };
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "id" in parsed &&
      (typeof parsed.id === "string" || typeof parsed.id === "number" || parsed.id === null)
    ) {
      return parsed.id;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function formatJsonRpcErrorLine(
  id: string | number | null,
  code: number,
  message: string,
): string {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

async function forwardLoopbackJsonRpcLine(params: {
  line: string;
  loopbackUrl: string;
  token: string;
  captureKey: string;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
}): Promise<string | undefined> {
  const trimmed = params.line.trim();
  if (!trimmed) {
    return undefined;
  }
  const requestId = readJsonRpcRequestId(trimmed);
  try {
    const response = await params.fetchImpl(params.loopbackUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${params.token}`,
        "x-openclaw-cli-capture-key": params.captureKey,
      },
      body: trimmed,
      signal: params.signal,
    });
    if (response.status === 202) {
      return undefined;
    }
    const bodyText = (await response.text()).trim();
    if (!response.ok) {
      if (bodyText.startsWith("{")) {
        return bodyText;
      }
      return requestId !== undefined
        ? formatJsonRpcErrorLine(
            requestId,
            -32000,
            `Gateway MCP loopback returned HTTP ${response.status}${bodyText ? `: ${bodyText}` : ""}`,
          )
        : undefined;
    }
    return bodyText || undefined;
  } catch (error) {
    if (requestId === undefined) {
      return undefined;
    }
    return formatJsonRpcErrorLine(requestId, -32000, formatErrorMessage(error));
  }
}

/**
 * Stateless stdio-to-HTTP JSON-RPC proxy for Gateway loopback MCP.
 * Keeps stdout strictly protocol-only while forwarding requests with the
 * session-scoped bearer token and capture key.
 */
export async function runLoopbackBridge(
  params: {
    stdin?: NodeJS.ReadableStream;
    stdout?: NodeJS.WritableStream;
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  } = {},
): Promise<void> {
  routeLogsToStderr();
  const env = params.env ?? process.env;
  const loopbackUrl = readRequiredLoopbackEnv(env, OPENCLAW_MCP_LOOPBACK_URL_ENV);
  const token = readRequiredLoopbackEnv(env, OPENCLAW_MCP_TOKEN_ENV);
  const captureKey = readRequiredLoopbackEnv(env, OPENCLAW_MCP_CLI_CAPTURE_KEY_ENV);
  const stdin = params.stdin ?? process.stdin;
  const stdout = params.stdout ?? process.stdout;
  const fetchImpl = params.fetchImpl ?? fetch;

  const controller = new AbortController();
  const rl = createInterface({ input: stdin, crlfDelay: Infinity });
  let aborted = false;
  const closeBridge = (reason?: unknown) => {
    if (aborted) {
      return;
    }
    aborted = true;
    controller.abort(reason);
    rl.close();
    if (typeof (stdin as { pause?: () => void }).pause === "function") {
      (stdin as { pause: () => void }).pause();
    }
  };
  const onAbort = () => closeBridge(params.signal?.reason);
  if (params.signal) {
    if (params.signal.aborted) {
      closeBridge(params.signal.reason);
    } else {
      params.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  const inFlight = new Set<Promise<void>>();
  let writeQueue = Promise.resolve();
  const writeLine = (line: string) => {
    writeQueue = writeQueue.then(
      () =>
        new Promise<void>((resolve) => {
          stdout.write(`${line}\n`, () => resolve());
        }),
    );
    return writeQueue;
  };

  try {
    await new Promise<void>((resolve) => {
      if (aborted) {
        resolve();
        return;
      }
      rl.on("line", (line) => {
        if (aborted || controller.signal.aborted) {
          return;
        }
        const task = (async () => {
          const replyLine = await forwardLoopbackJsonRpcLine({
            line,
            loopbackUrl,
            token,
            captureKey,
            fetchImpl,
            signal: controller.signal,
          });
          if (replyLine && !controller.signal.aborted) {
            await writeLine(replyLine);
          }
        })();
        inFlight.add(task);
        void task.finally(() => inFlight.delete(task));
      });
      rl.once("close", () => resolve());
    });
    await Promise.all(inFlight);
    await writeQueue;
  } finally {
    rl.close();
    params.signal?.removeEventListener("abort", onAbort);
  }
}

async function serveOpenClawToolsMcp(): Promise<void> {
  if (process.argv.includes(OPENCLAW_TOOLS_LOOPBACK_BRIDGE_ARG)) {
    const controller = new AbortController();
    const onSigint = () => controller.abort(new Error("SIGINT"));
    const onSigterm = () => controller.abort(new Error("SIGTERM"));
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
    try {
      await runLoopbackBridge({ signal: controller.signal });
    } finally {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
    }
    return;
  }
  const { selectStandaloneProcessDatabaseEngine } =
    await import("../commands/config-preflight-snapshot.js");
  await selectStandaloneProcessDatabaseEngine();
  const server = createToolsMcpServer({
    name: "openclaw-tools",
    tools: await resolveOpenClawToolsForMcp({
      agentId: resolveToolsMcpAgentId(),
      config: await captureRuntimeConfigAsyncReader()(),
    }),
  });
  await connectToolsMcpServerToStdio(server);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  serveOpenClawToolsMcp().catch((err: unknown) => {
    process.stderr.write(`openclaw-tools-serve: ${formatErrorMessage(err)}\n`);
    process.exitCode = 1;
  });
}
