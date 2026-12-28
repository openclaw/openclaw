import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { appendConfigPathSegment } from "../shared/dot-path.js";
import { containsEnvVarReference } from "./env-substitution.js";
import { REDACTED_SENTINEL } from "./redact-sentinel.js";
import { getResolvedConfigEnvSecretRef, getAuthoredConfigSecretRef } from "./resolution-facts.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "./types.openclaw.js";
import { coerceSecretRef, type SecretInput } from "./types.secrets.js";

export const SSH_MACHINE_CREDENTIALS = ["identityData", "identityPassphrase", "password"] as const;

export type SshDestination = { host: string; port: number; user: string };

export function sameSshDestination(a: SshDestination, b: SshDestination): boolean {
  return a.host === b.host && a.port === b.port && a.user === b.user;
}

function retainsCredential(saved: SecretInput, next: unknown, partial: boolean): boolean {
  if (next === undefined) {
    return partial;
  }
  if (next === null) {
    return false;
  }
  const ref = asNullableRecord(next);
  if (
    next === REDACTED_SENTINEL ||
    (typeof next === "string" && next === saved && containsEnvVarReference(next)) ||
    (ref && (typeof ref.id !== "string" || ref.id === REDACTED_SENTINEL))
  ) {
    return true;
  }
  const before = coerceSecretRef(saved);
  if (!before) {
    return false;
  }
  const after = coerceSecretRef(partial && ref ? { ...before, ...ref } : next);
  return (
    after?.source === before.source &&
    after.id === before.id &&
    (before.source === "env" || after.provider === before.provider)
  );
}

function submittedSshMachines(submitted: unknown) {
  const gateway = asNullableRecord(asNullableRecord(submitted)?.gateway);
  return asNullableRecord(asNullableRecord(gateway?.nodes)?.ssh);
}

export function sshMachinesWithSubmittedLiterals(submitted: unknown) {
  const names = new Set<string>();
  for (const [name, machine] of Object.entries(submittedSshMachines(submitted) ?? {})) {
    const settings = asNullableRecord(machine);
    if (
      SSH_MACHINE_CREDENTIALS.some((field) => {
        const value = settings?.[field];
        return (
          typeof value === "string" &&
          value !== REDACTED_SENTINEL &&
          !containsEnvVarReference(value)
        );
      })
    ) {
      names.add(name);
    }
  }
  return names;
}

export function findSshMachineWithMovedCredential(params: {
  submitted: unknown;
  effective: OpenClawConfig;
  snapshot: Pick<ConfigFileSnapshot, "config" | "authoredConfig" | "sourceConfig">;
  partial?: boolean;
  external?: boolean;
  verified?: ReadonlyMap<string, SshDestination>;
}): string | undefined {
  const machines = submittedSshMachines(params.submitted);
  const effective = params.effective.gateway?.nodes?.ssh;
  if (!effective) {
    return undefined;
  }
  const { config, authoredConfig, sourceConfig } = params.snapshot;
  const authored = (authoredConfig ?? sourceConfig).gateway?.nodes?.ssh;
  for (const [name, saved] of Object.entries(config.gateway?.nodes?.ssh ?? {})) {
    const next = asNullableRecord(machines?.[name]);
    const destination = effective[name];
    const verified = params.verified?.get(name);
    if (
      !destination ||
      sameSshDestination(destination, saved) ||
      (verified && sameSshDestination(verified, destination))
    ) {
      continue;
    }
    for (const field of SSH_MACHINE_CREDENTIALS) {
      const path = `${appendConfigPathSegment("gateway.nodes.ssh", name)}.${field}`;
      const credential = authored?.[name]?.[field] ?? saved[field];
      if (credential === undefined) {
        continue;
      }
      const priorRef =
        getResolvedConfigEnvSecretRef(sourceConfig, path) ??
        getAuthoredConfigSecretRef(sourceConfig, path);
      if (
        (params.external &&
          typeof saved[field] === "string" &&
          saved[field] === destination[field]) ||
        retainsCredential(priorRef ?? credential, next?.[field], params.partial === true)
      ) {
        return name;
      }
    }
  }
  return undefined;
}

export function movedSshCredentialMessage(name: string) {
  return `To change the address, port, or username of SSH machine "${name}", replace or remove each saved password, private key and passphrase. To reuse a reference, save a new machine.`;
}
