import { containsEnvVarReference } from "../config/env-substitution.js";
import { hasUnresolvedConfigPath, getAuthoredConfigSecretRef } from "../config/resolution-facts.js";
import { SSH_MACHINE_CREDENTIALS } from "../config/ssh-machine-credentials.js";
import type { GatewayNodesConfig } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { coerceSecretRef } from "../config/types.secrets.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { appendConfigPathSegment } from "../shared/dot-path.js";

const MAX_ASKPASS_BYTES = 1023;
const OPENSSH_KEY_MAGIC = "openssh-key-v1\0";

export type ExecMachine = {
  name: string;
  unresolvedCredentials?: readonly (typeof SSH_MACHINE_CREDENTIALS)[number][];
  settings: NonNullable<GatewayNodesConfig["ssh"]>[string];
};

export function sshMachineFromConfig(
  config: OpenClawConfig,
  name: string,
  settings: ExecMachine["settings"],
): ExecMachine {
  const path = appendConfigPathSegment("gateway.nodes.ssh", name);
  const unresolvedCredentials = SSH_MACHINE_CREDENTIALS.filter((key) => {
    const field = path + "." + key;
    return (
      hasUnresolvedConfigPath(config, field) || getAuthoredConfigSecretRef(config, field) !== null
    );
  });
  return { name, settings, unresolvedCredentials };
}

export type SshMachineCredentials = Partial<
  Record<(typeof SSH_MACHINE_CREDENTIALS)[number], string>
>;

export class SshMachineCredentialError extends Error {
  constructor(name: string, detail: string) {
    super(`SSH machine "${name}" can’t sign in: ${detail}`);
    this.name = "SshMachineCredentialError";
  }
}

function isEncryptedPrivateKey(identityData: string): boolean {
  const pem = identityData.replace(/^\uFEFF/, "").replace(/\\[rn]/g, "\n");
  if (/^(?:-----BEGIN |Proc-Type:).*ENCRYPTED/m.test(pem)) {
    return true;
  }
  const key = Buffer.from(pem.replace(/-----[^-]+-----/g, ""), "base64");
  const cipherOffset = OPENSSH_KEY_MAGIC.length + 4;
  if (key.length < cipherOffset || !key.toString("latin1").startsWith(OPENSSH_KEY_MAGIC)) {
    return false;
  }
  const cipherEnd = cipherOffset + key.readUInt32BE(OPENSSH_KEY_MAGIC.length);
  return key.toString("latin1", cipherOffset, cipherEnd) !== "none";
}

export function resolveSshMachineCredentials(
  machine: ExecMachine,
): SshMachineCredentials | undefined {
  const credentials: SshMachineCredentials = {};
  for (const key of SSH_MACHINE_CREDENTIALS) {
    const value = machine.settings[key];
    if (value === undefined) {
      continue;
    }
    const configPath = `${appendConfigPathSegment("gateway.nodes.ssh", machine.name)}.${key}`;
    if (
      typeof value !== "string" ||
      !value.trim() ||
      (machine.unresolvedCredentials?.includes(key) ??
        (containsEnvVarReference(value) || coerceSecretRef(value)))
    ) {
      throw new SshMachineCredentialError(
        machine.name,
        `${configPath} is unavailable. Check the saved value or SecretRef, then run "openclaw secrets reload".`,
      );
    }
    registerSecretValueForRedaction(value);
    if (key === "identityData") {
      credentials[key] = value;
      continue;
    }
    const line = value.replace(/\r?\n$/, "");
    if (/[\0\r\n]/.test(line) || Buffer.byteLength(line) > MAX_ASKPASS_BYTES) {
      throw new SshMachineCredentialError(
        machine.name,
        `${configPath} must be one line of at most ${MAX_ASKPASS_BYTES} bytes.`,
      );
    }
    registerSecretValueForRedaction(line);
    credentials[key] = line;
  }
  const { identityData, identityPassphrase, password } = credentials;
  if (identityPassphrase !== undefined && !identityData) {
    throw new SshMachineCredentialError(
      machine.name,
      "a key passphrase is saved without a private key. Add the key or remove the passphrase.",
    );
  }
  if (identityData && identityPassphrase === undefined && isEncryptedPrivateKey(identityData)) {
    throw new SshMachineCredentialError(
      machine.name,
      "the private key is encrypted. Add its passphrase or use an unencrypted key.",
    );
  }
  if (process.platform === "win32" && (identityPassphrase ?? password) !== undefined) {
    throw new SshMachineCredentialError(
      machine.name,
      "passwords and key passphrases aren’t supported when OpenClaw runs on Windows. Use an unencrypted key or run OpenClaw in WSL2.",
    );
  }
  return identityData || password !== undefined ? credentials : undefined;
}
