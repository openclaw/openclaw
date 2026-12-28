import { ENV_SECRET_REF_ID_RE } from "../config/types.secrets.js";
import type { SecretStoreExecEnvironment } from "../secrets/store/secret-store.js";
import { ToolInputError } from "./tools/common.js";

export const EXEC_SECRETS_MAX = 32;

export function parseExecSecretsParam(value: unknown): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || !value.every((name) => typeof name === "string")) {
    throw new ToolInputError("exec secrets must be an array of stored entry names");
  }
  if (value.length > EXEC_SECRETS_MAX) {
    throw new ToolInputError(`exec secrets accepts at most ${EXEC_SECRETS_MAX} names`);
  }
  const names = [...new Set<string>(value)];
  if (names.some((name) => !ENV_SECRET_REF_ID_RE.test(name))) {
    throw new ToolInputError(
      "exec secrets entries must be stored entry names such as SERVICE_API_KEY, not values",
    );
  }
  return names;
}

export function hasStoredSecretEntries(
  storeEnv: SecretStoreExecEnvironment,
  names: readonly string[],
): boolean {
  return names.every((name) => storeEnv.entries?.some((entry) => entry.name === name));
}

export function selectExecStoreEntries(params: {
  storeEnv: SecretStoreExecEnvironment;
  requested: readonly string[];
  lateEntries?: SecretStoreExecEnvironment["entries"];
  proxyDeclined: boolean;
}) {
  const env = { ...params.storeEnv.env };
  const secretSentinels = { ...params.storeEnv.secretSentinels };
  const secretEgressBindings = [...(params.storeEnv.secretEgressBindings ?? [])];
  for (const name of params.requested) {
    const named = (candidate: { name: string }) => candidate.name === name;
    const entry = params.storeEnv.entries?.find(named) ?? params.lateEntries?.find(named);
    if (!entry) {
      throw new ToolInputError(
        `exec secrets: no stored secret or env entry named ${name} reaches this command. The secrets tool (action list) shows the stored names; without that tool, ask the operator.`,
      );
    }
    if (entry.kind === "env") {
      env[name] = entry.value ?? "";
      continue;
    }
    if (params.proxyDeclined) {
      throw new ToolInputError(
        `exec secretProxy=false gives the command no protected secrets. Drop ${name} from secrets or drop secretProxy.`,
      );
    }
    if (!entry.sentinel) {
      throw new ToolInputError(
        `exec secrets: ${name} is a protected secret and needs the secret egress proxy, which is not running (secrets.egressProxy.enabled).`,
      );
    }
    if (entry.allowedHosts.length === 0) {
      throw new ToolInputError(
        `exec secrets: ${name} has no allowed hosts, so it would never be substituted. Set them first: openclaw secrets store set ${name} --allow-host <host>`,
      );
    }
    secretSentinels[name] = entry.sentinel;
    const binding = { name, sentinel: entry.sentinel, allowedHosts: entry.allowedHosts };
    const index = secretEgressBindings.findIndex((existing) => existing.name === name);
    secretEgressBindings.splice(index < 0 ? secretEgressBindings.length : index, 1, binding);
  }
  return {
    env: Object.keys(env).length > 0 ? env : undefined,
    secretSentinels: Object.keys(secretSentinels).length > 0 ? secretSentinels : undefined,
    secretEgressBindings,
    // An entry with no allowed hosts (a config SecretRef) is never delivered, so it opts nothing out.
    withholdsProtected:
      params.storeEnv.entries?.some(
        (entry) =>
          entry.kind === "secret" &&
          entry.injection === "on-request" &&
          entry.allowedHosts.length > 0,
      ) === true,
  };
}
