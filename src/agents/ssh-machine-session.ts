import fs from "node:fs/promises";
import path from "node:path";
import { createRemoteShellSandboxSession } from "./sandbox/remote-shell-transport.js";
import {
  createSshSandboxSessionFromSettings,
  disposeSshSandboxSession,
  type SshSandboxSettings,
} from "./sandbox/ssh.js";
import type { SshMachineCredentials } from "./ssh-machine-credentials.js";

function sshEnvironment(credentials: SshMachineCredentials): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  if (process.platform === "win32") {
    for (const name of ["SystemRoot", "windir", "USERPROFILE"]) {
      const value = process.env[name];
      if (value && !Object.values(credentials).some((secret) => value.includes(secret))) {
        env[name] = value;
      }
    }
  }
  return env;
}

const ASKPASS_SCRIPT = `#!/bin/sh
prompt=\${1% }
case "$prompt" in "("*") "*) prompt=\${prompt#*") "} ;; esac
who=
case "$prompt" in
  "Enter passphrase for key "*) file=passphrase ;;
  [Pp]assword:) file=password ;;
  [Pp]assword" for "*:) file=password who=\${prompt#?assword for } ;;
  *"'s password:") file=password who=\${prompt%"'s password:"} ;;
  *) exit 1 ;;
esac
case "$who" in *[[:space:]]*) exit 1 ;; esac
exec cat "\${0%/*}/$file"
`;

function signInConfig(credentials: SshMachineCredentials, prompts: boolean): string {
  const { identityData, identityPassphrase, password } = credentials;
  const methods = [
    ...(identityData ? ["publickey"] : []),
    ...(password === undefined ? [] : ["password"]),
    ...(password === undefined || identityPassphrase !== undefined ? [] : ["keyboard-interactive"]),
  ];
  return [
    `BatchMode ${prompts ? "no" : "yes"}`,
    `PreferredAuthentications ${methods.join(",")}`,
    `PubkeyAuthentication ${identityData ? "yes" : "no"}`,
    `KbdInteractiveAuthentication ${methods.includes("keyboard-interactive") ? "yes" : "no"}`,
    "IdentityAgent none",
    "NumberOfPasswordPrompts 1",
    "LogLevel VERBOSE",
    "",
  ].join("\n");
}

export async function createSshMachineSession(
  settings: SshSandboxSettings,
  credentials: SshMachineCredentials,
  assertCurrent?: () => void,
) {
  const session = await createSshSandboxSessionFromSettings({
    ...settings,
    identityData: credentials.identityData,
  });
  const dir = path.dirname(session.configPath);
  const clientLog = path.join(dir, "client.log");
  const dispose = () => disposeSshSandboxSession(session);
  try {
    const secrets = [
      ["passphrase", credentials.identityPassphrase],
      ["password", credentials.password],
    ] as const;
    const prompts = secrets.some(([, value]) => value !== undefined);
    for (const [filename, value] of secrets) {
      if (value !== undefined) {
        await fs.writeFile(path.join(dir, filename), `${value}\n`, { mode: 0o600 });
      }
    }
    const askpass = path.join(dir, "askpass");
    if (prompts) {
      await fs.writeFile(askpass, ASKPASS_SCRIPT, { mode: 0o700 });
    }
    const config = await fs.readFile(session.configPath, "utf8");
    await fs.writeFile(session.configPath, signInConfig(credentials, prompts) + config);
    const shell = createRemoteShellSandboxSession({
      assertCurrent,
      buildCommand: ({ remoteCommand }) => ({
        argv: [
          session.command,
          "-F",
          session.configPath,
          "-E",
          clientLog,
          "-T",
          "-o",
          "RequestTTY=no",
          session.host,
          remoteCommand,
        ],
        env: {
          ...sshEnvironment(credentials),
          ...(prompts ? { SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: "force" } : {}),
        },
      }),
    });
    return {
      runCommand: (params: Parameters<typeof shell.runCommand>[0]) => shell.runCommand(params),
      readClientLog: () => fs.readFile(clientLog, "utf8").catch(() => ""),
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
