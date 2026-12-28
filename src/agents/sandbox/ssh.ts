import fs from "node:fs/promises";
import path from "node:path";
import { parseSshTarget } from "../../infra/ssh-tunnel.js";
import { resolvePreferredOpenClawTmpDir } from "../../infra/tmp-openclaw-dir.js";
import { resolveUserPath } from "../../utils.js";
import type { SandboxBackendCommandResult } from "./backend-handle.types.js";
import { registerSandboxPublicGuidance } from "./public-guidance.js";
import {
  createRemoteShellSandboxSession,
  type RemoteShellSandboxSession,
} from "./remote-shell-transport.js";
import { sanitizeEnvVars } from "./sanitize-env-vars.js";
import type { SandboxSshConfig } from "./types.js";

export type SshSandboxSettings = Omit<SandboxSshConfig, "target" | "workspaceRoot"> & {
  target: string;
};

export type SshSandboxSession = {
  command: string;
  configPath: string;
  host: string;
  assertCurrent?: () => void;
  prepareCurrent?: () => Promise<void>;
};

export type RunSshSandboxCommandParams = Parameters<RemoteShellSandboxSession["runCommand"]>[0] & {
  session: SshSandboxSession;
};

function normalizeInlineSshMaterial(contents: string, filename: string): string {
  const withoutBom = contents.replace(/^\uFEFF/, "");
  const normalizedNewlines = withoutBom.replace(/\r\n?/g, "\n");
  const normalizedEscapedNewlines = normalizedNewlines
    .replace(/\\r\\n/g, "\\n")
    .replace(/\\r/g, "\\n");
  const expanded =
    filename === "identity" || filename === "certificate.pub"
      ? normalizedEscapedNewlines.replace(/\\n/g, "\n")
      : normalizedEscapedNewlines;
  return expanded.endsWith("\n") ? expanded : `${expanded}\n`;
}

const SSH_IDENTITY_REMEDY =
  "SSH sandbox failed to load the configured identity. The private key contents may be malformed (for example CRLF or escaped newlines). Prefer identityFile when possible.";

function isSshIdentityLoadFailure(diagnostic: string): boolean {
  return (
    diagnostic.includes("error in libcrypto") &&
    (diagnostic.includes('Load key "') || diagnostic.includes("Permission denied (publickey)"))
  );
}

function buildSshFailureMessage(stderr: string, exitCode: number): string {
  const trimmed = stderr.trim();
  if (isSshIdentityLoadFailure(trimmed)) {
    return `${trimmed}\n${SSH_IDENTITY_REMEDY}`;
  }
  return trimmed || `ssh exited with code ${exitCode}`;
}

export async function createSshSandboxSessionFromConfigText(params: {
  configText: string;
  host?: string;
  command?: string;
}): Promise<SshSandboxSession> {
  const host = params.host?.trim() || parseSshConfigHost(params.configText);
  if (!host) {
    throw new Error("Failed to parse SSH config output.");
  }
  return await createSshSandboxSession(
    params.command?.trim() || "ssh",
    host,
    () => params.configText,
  );
}

export async function createSshSandboxSessionFromSettings(
  settings: SshSandboxSettings,
): Promise<SshSandboxSession> {
  const parsed = parseSshTarget(settings.target);
  if (!parsed) {
    throw new Error(`Invalid sandbox SSH target: ${settings.target}`);
  }

  try {
    return await createSshSandboxSession(
      settings.command.trim() || "ssh",
      "openclaw-sandbox",
      async (configDir) => {
        const materializedIdentity = settings.identityData
          ? await writeSecretMaterial(configDir, "identity", settings.identityData)
          : undefined;
        const materializedCertificate = settings.certificateData
          ? await writeSecretMaterial(configDir, "certificate.pub", settings.certificateData)
          : undefined;
        const materializedKnownHosts = settings.knownHostsData
          ? await writeSecretMaterial(configDir, "known_hosts", settings.knownHostsData)
          : undefined;
        const identityFile =
          materializedIdentity ?? resolveOptionalLocalPath(settings.identityFile);
        const certificateFile =
          materializedCertificate ?? resolveOptionalLocalPath(settings.certificateFile);
        const knownHostsFile =
          materializedKnownHosts ?? resolveOptionalLocalPath(settings.knownHostsFile);
        assertSshConfigLineValue(identityFile, "identityFile");
        assertSshConfigLineValue(certificateFile, "certificateFile");
        assertSshConfigLineValue(knownHostsFile, "knownHostsFile");
        const lines = [
          "Host openclaw-sandbox",
          `  HostName ${parsed.host}`,
          `  Port ${parsed.port}`,
          "  BatchMode yes",
          "  ConnectTimeout 5",
          "  ServerAliveInterval 15",
          "  ServerAliveCountMax 3",
          `  StrictHostKeyChecking ${settings.strictHostKeyChecking ? "yes" : "no"}`,
          `  UpdateHostKeys ${settings.updateHostKeys ? "yes" : "no"}`,
        ];
        if (parsed.user) {
          lines.push(`  User ${parsed.user}`);
        }
        if (knownHostsFile) {
          lines.push(`  UserKnownHostsFile ${quoteSshConfigPath(knownHostsFile)}`);
        } else if (!settings.strictHostKeyChecking) {
          lines.push("  UserKnownHostsFile /dev/null");
        }
        if (identityFile) {
          lines.push(`  IdentityFile ${quoteSshConfigPath(identityFile)}`);
        }
        if (certificateFile) {
          lines.push(`  CertificateFile ${quoteSshConfigPath(certificateFile)}`);
        }
        if (identityFile || certificateFile) {
          lines.push("  IdentitiesOnly yes");
        }
        return `${lines.join("\n")}\n`;
      },
    );
  } catch (error) {
    if (error instanceof Error && "code" in error) {
      if (error.code === "ENOSPC") {
        Object.assign(error, { sshFailure: "SANDBOX_SSH_TEMP_STORAGE" });
      } else if (error.code === "EACCES" || error.code === "EPERM") {
        Object.assign(error, { sshFailure: "SANDBOX_SSH_TEMP_ACCESS" });
      }
    }
    throw error;
  }
}

export async function disposeSshSandboxSession(session: SshSandboxSession): Promise<void> {
  await fs.rm(path.dirname(session.configPath), { recursive: true, force: true });
}

function commandSession(session: SshSandboxSession): RemoteShellSandboxSession {
  return createRemoteShellSandboxSession({
    buildCommand: ({ remoteCommand, tty }) => ({
      argv: [
        session.command,
        "-F",
        session.configPath,
        ...(tty ? ["-tt", "-o", "RequestTTY=force"] : ["-T", "-o", "RequestTTY=no"]),
        session.host,
        remoteCommand,
      ],
      env: sanitizeEnvVars(process.env).allowed,
    }),
    assertCurrent: session.assertCurrent,
    prepareCurrent: session.prepareCurrent,
    formatFailure: buildSshFailureMessage,
  });
}

type SshDiagnosis = {
  /** SSH transport diagnosis, when available. Do not infer it from a guest exit code. */
  sshConnectionReason?: "dns" | "refused" | "timeout" | "routing";
  sshFailure?:
    | "SANDBOX_SSH_IDENTITY"
    | "SANDBOX_SSH_AUTH"
    | "SANDBOX_SSH_HOST_KEY"
    | "SANDBOX_SSH_CONNECTION";
};
function classifySshFailure(stderr: Buffer): SshDiagnosis["sshFailure"] {
  const diagnostic = stderr.toString("utf8");
  if (
    /host key verification failed|remote host identification has changed|no .*host key is known/i.test(
      diagnostic,
    )
  ) {
    return "SANDBOX_SSH_HOST_KEY";
  }
  if (isSshIdentityLoadFailure(diagnostic)) {
    return "SANDBOX_SSH_IDENTITY";
  }
  if (
    /permission denied \((?:publickey|password|keyboard-interactive|gssapi|hostbased)|^received disconnect from .*too many authentication failures|^ssh: no supported authentication methods/i.test(
      diagnostic,
    )
  ) {
    return "SANDBOX_SSH_AUTH";
  }
  return sshConnectionReason(stderr) ? "SANDBOX_SSH_CONNECTION" : undefined;
}

function sshConnectionReason(stderr: Buffer): SshDiagnosis["sshConnectionReason"] {
  const diagnostic = stderr.toString("utf8");
  if (/^ssh: could not resolve hostname /im.test(diagnostic)) {
    return "dns";
  }
  const transport = diagnostic
    .split(/\r?\n/)
    .find((line) =>
      /^(?:ssh: connect to host .+ port [0-9]+: |connection timed out during banner exchange)/i.test(
        line,
      ),
    );
  if (!transport) {
    return undefined;
  }
  if (/connection refused/i.test(transport)) {
    return "refused";
  }
  if (
    /connection timed out|operation timed out|connection timeout|timed out during/i.test(transport)
  ) {
    return "timeout";
  }
  if (
    /no route to host|network is unreachable|host is unreachable|network unreachable/i.test(
      transport,
    )
  ) {
    return "routing";
  }
  return undefined;
}

const connectionGuidance = {
  dns: "Sandbox SSH could not resolve the hostname. Check the configured host and DNS.",
  refused: "Sandbox SSH connection refused. Check the SSH service and configured port.",
  timeout: "Sandbox SSH connection timed out. Check host availability and firewall rules.",
  routing: "Sandbox SSH destination unreachable. Check network connectivity and routing.",
};

/** Static public remedies for diagnosed SSH failures. */
function sshFailureGuidance(code: unknown, reason: unknown): string | undefined {
  switch (code) {
    case "SANDBOX_SSH_HOST_KEY":
      return "Sandbox SSH host verification failed. Ask the operator to verify the host fingerprint and trusted host keys.";
    case "SANDBOX_SSH_AUTH":
      return "Sandbox SSH authentication failed. Ask the operator to check the SSH user and authorized key.";
    case "SANDBOX_SSH_IDENTITY":
      return SSH_IDENTITY_REMEDY;
    case "SANDBOX_SSH_CONNECTION":
      switch (reason) {
        case "dns":
        case "refused":
        case "timeout":
        case "routing":
          return connectionGuidance[reason];
        default:
          return "Sandbox connection failed. Retry or ask the operator to check connectivity.";
      }
    default:
      return undefined;
  }
}

export async function runSshSandboxCommand(
  params: RunSshSandboxCommandParams,
): Promise<SandboxBackendCommandResult> {
  if (!("diagnoseTransport" in params && params.diagnoseTransport)) {
    return commandSession(params.session).runCommand(params);
  }
  const result = await commandSession(params.session)
    .runCommand(params)
    .catch((cause: unknown) => {
      if (
        !params.signal?.aborted &&
        cause instanceof Error &&
        "code" in cause &&
        (cause.code === "ENOENT" || cause.code === "EACCES" || cause.code === "EPERM")
      ) {
        throw Object.assign(cause, { sshFailure: "SANDBOX_SSH_LAUNCH" });
      }
      if (
        cause instanceof Error &&
        "code" in cause &&
        cause.code === 255 &&
        "stderr" in cause &&
        Buffer.isBuffer(cause.stderr)
      ) {
        const code = classifySshFailure(cause.stderr);
        if (!code) {
          throw cause;
        }
        const reason = sshConnectionReason(cause.stderr);
        const remedy = sshFailureGuidance(code, reason);
        if (!remedy) {
          throw cause;
        }
        throw registerSandboxPublicGuidance(
          Object.assign(new Error(remedy, { cause }), {
            code: cause.code,
            stdout: "stdout" in cause ? cause.stdout : undefined,
            stderr: cause.stderr,
            sshFailure: code,
            sshConnectionReason: reason,
          }),
          remedy,
        );
      }
      throw cause;
    });
  const sshFailure = result.code === 255 ? classifySshFailure(result.stderr) : undefined;
  const reason = sshFailure ? sshConnectionReason(result.stderr) : undefined;
  const remedy = sshFailureGuidance(sshFailure, reason);
  return remedy
    ? registerSandboxPublicGuidance({ ...result, sshFailure, sshConnectionReason: reason }, remedy)
    : result;
}

export async function prepareSshSandboxExec(
  params: Parameters<RemoteShellSandboxSession["prepareExec"]>[0] & { session: SshSandboxSession },
): Promise<{ argv: string[]; cleanup: () => Promise<void> }> {
  const prepared = await commandSession(params.session).prepareExec(params);
  return { argv: prepared.argv, cleanup: prepared.cleanup };
}

export async function uploadDirectoryToSshTarget(
  params: Parameters<RemoteShellSandboxSession["uploadDirectory"]>[0] & {
    session: SshSandboxSession;
  },
): Promise<void> {
  return commandSession(params.session).uploadDirectory(params);
}

function parseSshConfigHost(configText: string): string | null {
  const hostMatch = configText.match(/^\s*Host\s+(\S+)/m);
  return hostMatch?.[1]?.trim() || null;
}

async function createSshSandboxSession(
  command: string,
  host: string,
  buildConfigText: (configDir: string) => string | Promise<string>,
): Promise<SshSandboxSession> {
  const configDir = await fs.mkdtemp(
    path.join(path.resolve(resolvePreferredOpenClawTmpDir()), "openclaw-sandbox-ssh-"),
  );
  const configPath = path.join(configDir, "config");
  try {
    await writePrivateFile(configPath, await buildConfigText(configDir));
    return { command, configPath, host };
  } catch (error) {
    await fs.rm(configDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

function assertSshConfigLineValue(value: string | undefined, field: string): void {
  if (value && /[\r\n"]/.test(value)) {
    throw new Error(`SSH sandbox ${field} must not contain line breaks or double quotes.`);
  }
}

function quoteSshConfigPath(value: string): string {
  return /\s/.test(value) ? `"${value}"` : value;
}

function resolveOptionalLocalPath(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? resolveUserPath(trimmed) : undefined;
}

async function writeSecretMaterial(
  dir: string,
  filename: string,
  contents: string,
): Promise<string> {
  const pathname = path.join(dir, filename);
  await writePrivateFile(pathname, normalizeInlineSshMaterial(contents, filename));
  return pathname;
}

async function writePrivateFile(pathname: string, contents: string): Promise<void> {
  await fs.writeFile(pathname, contents, { encoding: "utf8", mode: 0o600 });
  await fs.chmod(pathname, 0o600);
}

export {
  shellEscape,
  buildRemoteCommand,
  buildExecRemoteCommand,
  buildValidatedExecRemoteCommand,
  buildRemoteWorkdirValidationCommand,
} from "./remote-shell-command.js";
