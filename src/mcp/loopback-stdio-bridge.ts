/**
 * Stdio transport for one turn's OpenClaw MCP loopback. It holds no authority:
 * every message goes to the Gateway server named by the host, which checks the
 * turn grant carried in the headers it was given.
 */
import { pathToFileURL } from "node:url";
import {
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  StreamableHTTPClientTransport,
  type JSONRPCMessage,
} from "@modelcontextprotocol/client";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { formatErrorMessage } from "../infra/errors.js";
import {
  OPENCLAW_MCP_LOOPBACK_HEADERS_ENV,
  OPENCLAW_MCP_LOOPBACK_URL_ENV,
} from "./loopback-stdio-bridge-config.js";

function readLoopbackTarget(env: NodeJS.ProcessEnv) {
  const url = env[OPENCLAW_MCP_LOOPBACK_URL_ENV]?.trim();
  const rawHeaders = env[OPENCLAW_MCP_LOOPBACK_HEADERS_ENV];
  if (!url || !rawHeaders) {
    throw new Error("OpenClaw tools are unavailable: this server was started without a turn.");
  }
  const parsed: unknown = JSON.parse(rawHeaders);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("OpenClaw tools are unavailable: invalid turn headers.");
  }
  const headers = Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  return { url: new URL(url), headers };
}

export async function serveLoopbackStdioBridge(env: NodeJS.ProcessEnv = process.env) {
  const target = readLoopbackTarget(env);
  const upstream = new StreamableHTTPClientTransport(target.url, {
    requestInit: { headers: target.headers },
  });
  const local = new StdioServerTransport();
  const initializeIds = new Set<string | number>();
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= Promise.allSettled([local.close(), upstream.close()]).then(() => undefined));
  const report = (error: Error) =>
    process.stderr.write(`openclaw loopback bridge: ${formatErrorMessage(error)}\n`);
  // The SDK transports expose callback properties rather than EventTarget listeners.
  // oxlint-disable-next-line unicorn/prefer-add-event-listener
  local.onmessage = (message: JSONRPCMessage) => {
    if (isJSONRPCRequest(message) && message.method === "initialize") {
      initializeIds.add(message.id);
    }
    upstream.send(message).catch(report);
  };
  // oxlint-disable-next-line unicorn/prefer-add-event-listener
  upstream.onmessage = (message: JSONRPCMessage) => {
    if (isJSONRPCResultResponse(message) && initializeIds.delete(message.id)) {
      const version = (message.result as { protocolVersion?: unknown }).protocolVersion;
      if (typeof version === "string") {
        upstream.setProtocolVersion(version);
      }
    }
    local.send(message).catch(report);
  };
  // oxlint-disable-next-line unicorn/prefer-add-event-listener
  local.onerror = report;
  // oxlint-disable-next-line unicorn/prefer-add-event-listener
  upstream.onerror = report;
  // oxlint-disable-next-line unicorn/prefer-add-event-listener
  local.onclose = () => void close();
  // oxlint-disable-next-line unicorn/prefer-add-event-listener
  upstream.onclose = () => void close();
  await upstream.start();
  await local.start();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  serveLoopbackStdioBridge().catch((error: unknown) => {
    process.stderr.write(`openclaw loopback bridge: ${formatErrorMessage(error)}\n`);
    process.exitCode = 1;
  });
}
