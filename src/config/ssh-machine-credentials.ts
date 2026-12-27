import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { containsEnvVarReference } from "./env-substitution.js";
import { REDACTED_SENTINEL } from "./redact-sentinel.js";
import type { ConfigFileSnapshot } from "./types.openclaw.js";
import { coerceSecretRef, type SecretInput } from "./types.secrets.js";

export const SSH_MACHINE_CREDENTIALS = ["identityData", "identityPassphrase", "password"] as const;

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

export function findSshMachineWithMovedCredential(params: {
  submitted: unknown;
  snapshot: Pick<ConfigFileSnapshot, "config" | "authoredConfig" | "sourceConfig">;
  partial?: boolean;
}): string | undefined {
  const gateway = asNullableRecord(asNullableRecord(params.submitted)?.gateway);
  const machines = asNullableRecord(asNullableRecord(gateway?.nodes)?.ssh);
  if (!machines) {
    return undefined;
  }
  const { config, authoredConfig, sourceConfig } = params.snapshot;
  const authored = (authoredConfig ?? sourceConfig).gateway?.nodes?.ssh;
  for (const [name, saved] of Object.entries(config.gateway?.nodes?.ssh ?? {})) {
    const next = asNullableRecord(machines[name]);
    if (
      !next ||
      !(["host", "user", "port"] as const).some(
        (key) => next[key] !== undefined && next[key] !== saved[key],
      )
    ) {
      continue;
    }
    for (const field of SSH_MACHINE_CREDENTIALS) {
      const credential = authored?.[name]?.[field] ?? saved[field];
      if (
        credential !== undefined &&
        retainsCredential(credential, next[field], params.partial === true)
      ) {
        return name;
      }
    }
  }
  return undefined;
}
