import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerEnv } from "../infra/runtime-worker-url.js";
import { logWarn } from "../logger.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { resolveToolsMcpSessionContext } from "./agent-session-env.js";

export type ToolsBridgeServer = "plugin-tools" | "openclaw-tools";

type ToolsBridgeAuthority = Readonly<{
  server: ToolsBridgeServer;
  agentId: string;
  sessionKey: string;
}>;

type ToolsBridgeHost = {
  socketPath: string;
  authorities: Map<string, ToolsBridgeAuthority>;
  tokens: Map<string, string>;
};

const MAX_TOKEN_LINE_BYTES = 256;
let host: ToolsBridgeHost | undefined;

export function mintToolsBridgeMcpServer(params: {
  server: ToolsBridgeServer;
  agentId?: string;
  sessionKey: string;
}): { command: string; args: string[]; env: Array<{ name: string; value: string }> } {
  const context = resolveToolsMcpSessionContext({
    agentSessionKey: params.sessionKey,
    agentId: params.agentId,
  });
  if (!context.sessionKey || !context.agentId) {
    throw new Error("OpenClaw tools bridge requires a session owner");
  }
  const authority = {
    server: params.server,
    agentId: context.agentId,
    sessionKey: context.sessionKey,
  };
  const bridge = ensureToolsBridgeHost();
  const key = JSON.stringify([authority.server, authority.agentId, authority.sessionKey]);
  let token = bridge.tokens.get(key);
  if (!token) {
    token = randomBytes(32).toString("hex");
    bridge.tokens.set(key, token);
    bridge.authorities.set(token, authority);
  }
  const shim = resolveRuntimeProcessEntrypointUrl("toolsBridgeShim");
  const env = {
    ...resolveRuntimeWorkerEnv(shim, {}),
    OPENCLAW_TOOLS_BRIDGE_SOCKET: bridge.socketPath,
    OPENCLAW_TOOLS_BRIDGE_TOKEN: token,
  };
  return {
    command: process.execPath,
    args: resolveRuntimeWorkerArgv(shim),
    env: Object.entries(env).flatMap(([name, value]) =>
      value === undefined ? [] : [{ name, value }],
    ),
  };
}

function ensureToolsBridgeHost(): ToolsBridgeHost {
  if (host) {
    return host;
  }
  const directory =
    process.platform === "win32"
      ? undefined
      : fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-tools-"));
  const socketPath = directory
    ? path.join(directory, "bridge.sock")
    : `\\\\.\\pipe\\openclaw-tools-${randomBytes(16).toString("hex")}`;
  const authorities = new Map<string, ToolsBridgeAuthority>();
  runInDetachedAsyncContext(() => {
    const server = net.createServer((socket) => {
      void serveToolsBridgeConnection(socket, authorities);
    });
    server.on("error", (error) => {
      logWarn(`openclaw tools bridge: ${formatErrorMessage(error)}`);
    });
    server.listen(socketPath, () => {
      if (directory) {
        fs.chmodSync(socketPath, 0o600);
      }
    });
    server.unref();
  });
  if (directory) {
    process.once("exit", () => fs.rmSync(directory, { recursive: true, force: true }));
  }
  host = { socketPath, authorities, tokens: new Map() };
  return host;
}

function readToolsBridgeToken(socket: net.Socket): Promise<string | undefined> {
  return new Promise((resolve) => {
    let buffered = Buffer.alloc(0);
    const finish = (token: string | undefined) => {
      socket.off("data", onData);
      socket.off("close", onClose);
      resolve(token);
    };
    const onClose = () => finish(undefined);
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf(10);
      if (end < 0) {
        if (buffered.length > MAX_TOKEN_LINE_BYTES) {
          finish(undefined);
        }
        return;
      }
      socket.pause();
      finish(buffered.subarray(0, end).toString("utf8"));
      const rest = buffered.subarray(end + 1);
      if (rest.length > 0) {
        socket.unshift(rest);
      }
    };
    socket.on("data", onData);
    socket.once("close", onClose);
  });
}

async function serveToolsBridgeConnection(
  socket: net.Socket,
  authorities: ReadonlyMap<string, ToolsBridgeAuthority>,
): Promise<void> {
  socket.on("error", () => socket.destroy());
  const token = await readToolsBridgeToken(socket);
  const authority = token === undefined ? undefined : authorities.get(token);
  if (!authority) {
    socket.destroy();
    return;
  }
  try {
    const [server, { StdioServerTransport }] = await Promise.all([
      createToolsBridgeMcpServer(authority),
      import("@modelcontextprotocol/server/stdio"),
    ]);
    server.onclose = () => socket.destroy();
    await server.connect(new StdioServerTransport(socket, socket));
    socket.resume();
  } catch (error) {
    logWarn(`openclaw tools bridge (${authority.server}): ${formatErrorMessage(error)}`);
    socket.destroy();
  }
}

async function createToolsBridgeMcpServer(authority: ToolsBridgeAuthority) {
  const [{ getRuntimeConfig }, { createToolsMcpServer }] = await Promise.all([
    import("../config/config.js"),
    import("./tools-stdio-server.js"),
  ]);
  const config = getRuntimeConfig();
  if (authority.server === "plugin-tools") {
    const { resolveSessionPluginToolsForMcp } = await import("./plugin-tools-serve.js");
    return createToolsMcpServer({
      name: "openclaw-plugin-tools",
      tools: await resolveSessionPluginToolsForMcp({ config, ...authority }),
    });
  }
  const { resolveOpenClawToolsForMcp } = await import("./openclaw-tools-serve.js");
  return createToolsMcpServer({
    name: "openclaw-tools",
    tools: await resolveOpenClawToolsForMcp({
      config,
      agentId: authority.agentId,
      agentSessionKey: authority.sessionKey,
      selection: ["cron"],
    }),
  });
}
