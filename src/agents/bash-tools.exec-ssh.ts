import type { GatewayNodesConfig } from "../config/types.gateway.js";
import { formatHostForUrl } from "../infra/net/hostname.js";
import { resolveSshClient } from "../infra/ssh-client.js";
import {
  buildRemoteCommand,
  createSshSandboxSessionFromSettings,
  disposeSshSandboxSession,
  runSshSandboxCommand,
} from "./sandbox/ssh.js";

export type ExecMachine = {
  name: string;
  settings: NonNullable<GatewayNodesConfig["ssh"]>[string];
};

export async function runSshMachineCommand(params: {
  machine: ExecMachine;
  argv: string[];
  timeoutMs: number;
  signal?: AbortSignal;
}) {
  const command = resolveSshClient();
  if (!command) {
    throw new Error("OpenClaw couldn’t find the SSH client on this computer.");
  }
  const timeout = params.timeoutMs > 0 ? AbortSignal.timeout(params.timeoutMs) : undefined;
  const { user, host, port } = params.machine.settings;
  const session = await createSshSandboxSessionFromSettings({
    target: `${user}@${formatHostForUrl(host)}:${port}`,
    command,
    strictHostKeyChecking: true,
    updateHostKeys: false,
  });
  try {
    const { code, stdout, stderr } = await runSshSandboxCommand({
      session,
      remoteCommand: buildRemoteCommand(params.argv),
      allowFailure: true,
      signal:
        timeout && params.signal
          ? AbortSignal.any([timeout, params.signal])
          : (timeout ?? params.signal),
    });
    const errorOutput = stderr.toString("utf8");
    if (code === 255) {
      return {
        success: false,
        exitCode: null,
        hostKeyFailed: errorOutput.includes("Host key verification failed"),
      };
    }
    return {
      success: code === 0,
      exitCode: code,
      stdout: stdout.toString("utf8"),
      stderr: errorOutput,
    };
  } catch (error) {
    if (!timeout?.aborted || params.signal?.aborted) {
      throw error;
    }
    return { success: false, timedOut: true };
  } finally {
    await disposeSshSandboxSession(session);
  }
}
