/** Launch contract for the turn loopback stdio bridge; free of MCP SDK imports. */
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { resolvePackageRuntimeProcessEntrypointUrl } from "../infra/runtime-process-package-url.js";
import { resolveRuntimeWorkerArgv } from "../infra/runtime-worker-url.js";

// The same names CLI backends use for the loopback bearer and capture key.
const TOKEN_ENV = "OPENCLAW_MCP_TOKEN";
const CAPTURE_KEY_ENV = "OPENCLAW_MCP_CLI_CAPTURE_KEY";
const CAPTURE_KEY_HEADER = "x-openclaw-cli-capture-key";

/** Stdio launch that reaches the same per-turn server as `url` with `headers`. */
export function buildLoopbackStdioBridgeLaunch(loopback: {
  url: string;
  headers: Readonly<Record<string, string>>;
}) {
  const token = loopback.headers.Authorization?.replace(/^Bearer /u, "");
  if (!token) {
    throw new Error("OpenClaw tools: the turn loopback has no bearer");
  }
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
    args: Object.freeze([
      ...resolveRuntimeWorkerArgv(
        resolvePackageRuntimeProcessEntrypointUrl("mcpLoopbackStdioBridge", packageRoot),
      ),
      loopback.url,
    ]),
    env: Object.freeze({
      [TOKEN_ENV]: token,
      [CAPTURE_KEY_ENV]: loopback.headers[CAPTURE_KEY_HEADER] ?? "",
    }),
  });
}

/** Reads the target a bridge launched by {@link buildLoopbackStdioBridgeLaunch} forwards to. */
export function readLoopbackStdioBridgeTarget(argv: readonly string[], env: NodeJS.ProcessEnv) {
  const url = argv.at(-1)?.trim();
  const token = env[TOKEN_ENV]?.trim();
  if (!url || !URL.canParse(url) || !token) {
    throw new Error("OpenClaw tools are unavailable: this server was started without a turn.");
  }
  return {
    url: new URL(url),
    headers: {
      Authorization: `Bearer ${token}`,
      [CAPTURE_KEY_HEADER]: env[CAPTURE_KEY_ENV] ?? "",
    },
  };
}
