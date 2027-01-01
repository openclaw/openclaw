import { formatHostForUrl } from "../infra/net/hostname.js";
import { resolveSshClient } from "../infra/ssh-client.js";
import {
  buildRemoteCommand,
  createSshSandboxSessionFromSettings,
  disposeSshSandboxSession,
  runSshSandboxCommand,
} from "./sandbox/ssh.js";
import {
  resolveSshMachineCredentials,
  SshMachineCredentialError,
  type ExecMachine,
} from "./ssh-machine-credentials.js";
import { createSshMachineSession } from "./ssh-machine-session.js";

type SessionSettings = Parameters<typeof createSshSandboxSessionFromSettings>[0];

async function openSession(
  settings: SessionSettings,
  machine: ExecMachine,
  assertCurrent?: () => void,
) {
  const credentials = resolveSshMachineCredentials(machine);
  if (credentials) {
    return createSshMachineSession(settings, credentials, assertCurrent);
  }
  const session = await createSshSandboxSessionFromSettings(settings);
  session.assertCurrent = assertCurrent;
  return {
    runCommand: (params: Omit<Parameters<typeof runSshSandboxCommand>[0], "session">) =>
      runSshSandboxCommand({ ...params, session }),
    readClientLog: undefined,
    dispose: () => disposeSshSandboxSession(session),
  };
}

export async function runSshMachineCommand(params: {
  machine: ExecMachine;
  argv: string[];
  timeoutMs: number;
  signal?: AbortSignal;
  assertCurrent?: () => void;
}) {
  const command = resolveSshClient();
  if (!command) {
    throw new Error("OpenClaw couldn’t find the SSH client on this computer.");
  }
  const timeout = params.timeoutMs > 0 ? AbortSignal.timeout(params.timeoutMs) : undefined;
  const { user, host, port } = params.machine.settings;
  const session = await openSession(
    {
      target: `${user}@${formatHostForUrl(host)}:${port}`,
      command,
      strictHostKeyChecking: true,
      updateHostKeys: false,
    },
    params.machine,
    params.assertCurrent,
  );
  try {
    const { code, stdout, stderr } = await session.runCommand({
      remoteCommand: buildRemoteCommand(params.argv),
      allowFailure: true,
      signal:
        timeout && params.signal
          ? AbortSignal.any([timeout, params.signal])
          : (timeout ?? params.signal),
    });
    const errorOutput = stderr.toString("utf8");
    if (code === 255) {
      const clientLog = await session.readClientLog?.();
      if (clientLog !== undefined && !/^Authenticated to /m.test(clientLog)) {
        if (/^ssh_askpass: exec\(/m.test(clientLog)) {
          throw new SshMachineCredentialError(
            params.machine.name,
            "OpenClaw couldn’t run its sign-in helper. Its temporary directory must allow programs to run. The command did not run.",
          );
        }
        if (/: Permission denied \([^)]*\)\.\s*$/.test(clientLog)) {
          throw new SshMachineCredentialError(
            params.machine.name,
            /^Load key /m.test(clientLog)
              ? "the saved private key could not be read. Save a valid private key. The command did not run."
              : "the machine rejected the saved password or key. The command did not run.",
          );
        }
      }
      return {
        success: false,
        exitCode: null,
        hostKeyFailed: (clientLog ?? errorOutput).includes("Host key verification failed"),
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
    await session.dispose();
  }
}
