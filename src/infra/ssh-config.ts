import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { resolveSshClient } from "./ssh-client.js";
import type { SshParsedTarget } from "./ssh-tunnel.js";
import { parseTcpPort } from "./tcp-port.js";

const SSH_CONFIG_OUTPUT_MAX_CHARS = 64 * 1024;

export type SshResolvedConfig = {
  user?: string;
  host?: string;
  port?: number;
  identityFiles: string[];
};

function parseSshConfigOutput(output: string): SshResolvedConfig {
  const result: SshResolvedConfig = { identityFiles: [] };
  const lines = output.split("\n");
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    const separator = line.search(/\s/);
    if (separator < 0) {
      continue;
    }
    const key = line.slice(0, separator);
    const value = line.slice(separator + 1).trim();
    if (!value) {
      continue;
    }
    switch (key) {
      case "user":
        result.user = value;
        break;
      case "hostname":
        result.host = value;
        break;
      case "port":
        result.port = parseTcpPort(value) ?? undefined;
        break;
      case "identityfile":
        if (value !== "none") {
          result.identityFiles.push(value);
        }
        break;
      default:
        break;
    }
  }
  return result;
}

export async function resolveSshConfig(
  target: SshParsedTarget,
  opts: {
    identity?: string;
    timeoutMs?: number;
    explicitPort?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<SshResolvedConfig | null> {
  const sshPath = resolveSshClient();
  if (!sshPath) {
    return null;
  }
  const args = ["-G"];
  if (target.port > 0 && (target.port !== 22 || opts.explicitPort)) {
    args.push("-p", String(target.port));
  }
  if (opts.identity?.trim()) {
    args.push("-i", opts.identity.trim());
  }
  const userHost = target.user ? `${target.user}@${target.host}` : target.host;
  args.push("--", userHost);

  try {
    const result = await runCommandWithTimeout([sshPath, ...args], {
      maxOutputBytes: SSH_CONFIG_OUTPUT_MAX_CHARS,
      outputCapture: "head",
      terminateOnOutputLimit: true,
      timeoutMs: Math.max(200, opts.timeoutMs ?? resolveTimeoutMs("infra.ssh-config", 800)),
      signal: opts.signal,
    });
    if (result.code !== 0 || result.termination !== "exit" || !result.stdout.trim()) {
      return null;
    }
    return parseSshConfigOutput(result.stdout);
  } catch {
    return null;
  }
}
