import { resolveTimeoutSeconds } from "../config/timeout-defaults.js";
import { runUtf8CommandWithTimeout } from "../process/exec.js";

export type NodeIdentityProbeParams = {
  user: string;
  host: string;
  identity?: string;
  timeoutMs: number;
};

export type NodeIdentityProbeResult =
  | { status: "ok"; stdout: string }
  | { status: "failed"; code: number | null; stderr: string }
  | { status: "timeout" }
  | { status: "spawn-error"; message: string };

const MAX_PROBE_OUTPUT_BYTES = 64 * 1024;

const REMOTE_IDENTITY_COMMAND = "sh -lc 'openclaw node identity --json'";

export async function runNodeIdentityProbe(
  params: NodeIdentityProbeParams,
): Promise<NodeIdentityProbeResult> {
  const args = [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=" + resolveTimeoutSeconds("gateway.node-pairing.ssh.connect", 5),
    "-o",
    "NumberOfPasswordPrompts=0",
    "-o",
    "PreferredAuthentications=publickey",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "UpdateHostKeys=no",
    "-a",
    "-x",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ForwardX11=no",
    "-o",
    "ForwardX11Trusted=no",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ExitOnForwardFailure=yes",
    "-p",
    "22",
  ];
  if (params.identity?.trim()) {
    args.push("-i", params.identity.trim(), "-o", "IdentitiesOnly=yes");
  }
  args.push("--", `${params.user}@${params.host}`, REMOTE_IDENTITY_COMMAND);

  try {
    const result = await runUtf8CommandWithTimeout(["ssh", ...args], {
      maxOutputBytes: MAX_PROBE_OUTPUT_BYTES,
      outputCapture: "head",
      timeoutMs: Math.max(250, params.timeoutMs),
    });
    if (result.termination === "timeout") {
      return { status: "timeout" };
    }
    if (result.code === 0) {
      return { status: "ok", stdout: result.stdout };
    }
    return { status: "failed", code: result.code, stderr: result.stderr };
  } catch (error) {
    return {
      status: "spawn-error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
