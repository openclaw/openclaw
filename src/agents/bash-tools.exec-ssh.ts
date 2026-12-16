import { resolveSshClient } from "../infra/ssh-client.js";
import {
  buildRemoteCommand,
  createSshSandboxSessionFromSettings,
  disposeSshSandboxSession,
  runSshSandboxCommand,
  type SshSandboxSettings,
} from "./sandbox/ssh.js";

export type ExecMachine = {
  name: string;
  settings: Pick<
    SshSandboxSettings,
    "target" | "identityFile" | "certificateFile" | "knownHostsFile"
  >;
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
  const session = await createSshSandboxSessionFromSettings({
    ...params.machine.settings,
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
    return {
      success: code === 0,
      exitCode: code,
      stdout: stdout.toString("utf8"),
      stderr:
        code === 255 && errorOutput.includes("Host key verification failed")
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
