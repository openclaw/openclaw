import type { ExecToolConfig } from "../config/types.tools.js";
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
  settings: NonNullable<ExecToolConfig["machines"]>[string];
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
    const hostKeyFailed = code === 255 && errorOutput.includes("Host key verification failed");
    if (code === 255 && !hostKeyFailed) {
      throw new Error(
        "SSH couldn’t confirm the command’s exit status. Check the machine before retrying.",
      );
    }
    return {
      success: code === 0,
      exitCode: hostKeyFailed ? null : code,
      stdout: stdout.toString("utf8"),
      hostKeyFailed,
      stderr: hostKeyFailed
        ? "SSH host key verification failed. Check the saved host key before retrying."
        : errorOutput,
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
