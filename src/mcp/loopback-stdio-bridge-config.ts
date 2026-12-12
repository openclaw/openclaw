/** Launch contract for the turn loopback stdio bridge; free of MCP SDK imports. */
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { resolvePackageRuntimeProcessEntrypointUrl } from "../infra/runtime-process-package-url.js";
import { resolveRuntimeWorkerArgv } from "../infra/runtime-worker-url.js";

export const OPENCLAW_MCP_LOOPBACK_URL_ENV = "OPENCLAW_MCP_LOOPBACK_URL";
export const OPENCLAW_MCP_LOOPBACK_HEADERS_ENV = "OPENCLAW_MCP_LOOPBACK_HEADERS";

/** Stdio launch that reaches the same per-turn server as `url` with `headers`. */
export function buildLoopbackStdioBridgeLaunch(loopback: {
  url: string;
  headers: Readonly<Record<string, string>>;
}) {
  const packageRoot = resolveOpenClawPackageRootSync({
    argv1: process.argv[1],
    moduleUrl: import.meta.url,
    cwd: process.cwd(),
  });
  if (!packageRoot) {
    throw new Error("OpenClaw tools: could not resolve the OpenClaw package root");
  }
  return Object.freeze({
    command: process.execPath,
    args: Object.freeze(
      resolveRuntimeWorkerArgv(
        resolvePackageRuntimeProcessEntrypointUrl("mcpLoopbackStdioBridge", packageRoot),
      ),
    ),
    env: Object.freeze({
      [OPENCLAW_MCP_LOOPBACK_URL_ENV]: loopback.url,
      [OPENCLAW_MCP_LOOPBACK_HEADERS_ENV]: JSON.stringify(loopback.headers),
    }),
  });
}
