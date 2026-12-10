// Resolves configured secret inputs and fallback values without leaking values.
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { getConfigResolutionFacts, resolveConfigSecretRef } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  findStartupMaintenanceRequiredError,
  type StartupMaintenanceRequiredError,
} from "../infra/startup-maintenance-required.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import { secretRefKey } from "../secrets/ref-contract.js";
import {
  describeSecretResolutionOperatorDiagnostic,
  describeSecretResolutionOperatorRecovery,
  isSecretResolutionError,
} from "../secrets/resolve-errors.js";
import { formatConcreteConfigPath, tokenizeConcreteConfigPath } from "../shared/dot-path.js";
import { isSupportedGatewaySecretInputPath } from "./secret-input-paths.js";

export type SecretInputUnresolvedReasonStyle = "generic" | "detailed"; // pragma: allowlist secret
type ConfiguredSecretInputSource =
  | "config"
  | "secretRef" // pragma: allowlist secret
  | "fallback";

function buildUnresolvedReason(params: {
  path: string;
  style: SecretInputUnresolvedReasonStyle;
  kind: "unresolved" | "non-string" | "empty";
  refLabel: string;
}): string {
  if (params.style !== "generic" && params.kind === "non-string") {
    return `${params.path} SecretRef resolved to a non-string value.`;
  }
  if (params.style !== "generic" && params.kind === "empty") {
    return `${params.path} SecretRef resolved to an empty value.`;
  }
  return `${params.path} SecretRef is unresolved (${params.refLabel}).`;
}

type ConfiguredSecretInputParams = {
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  value: unknown;
  path: string;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
  unresolvedReasonStyle?: SecretInputUnresolvedReasonStyle;
};

async function resolveConfiguredSecretInput(params: ConfiguredSecretInputParams): Promise<{
  refConfigured: boolean;
  value?: string;
  unresolvedRefReason?: string;
  unresolvedRefCode?: "SECRET_REF_REDACTED_VALUE";
  unresolvedRefError?: StartupMaintenanceRequiredError;
}> {
  const style = params.unresolvedReasonStyle ?? "generic";
  let configPath = params.path;
  if (typeof params.value === "string" && getConfigResolutionFacts(params.config) !== null) {
    try {
      configPath = formatConcreteConfigPath(
        tokenizeConcreteConfigPath(configPath).tokens,
        params.config,
      );
    } catch {
      // The public helper also accepts diagnostic labels that are not configuration paths.
    }
  }
  const ref = resolveConfigSecretRef({
    config: params.config,
    path: configPath,
    value: params.value,
    defaults: params.config.secrets?.defaults,
  });
  if (!ref) {
    return { refConfigured: false, value: normalizeOptionalString(params.value) };
  }

  const refLabel = `${ref.source}:${ref.provider}:${ref.id}`;
  try {
    const { resolveSecretRefValues } = await import("../secrets/resolve.js");
    const resolved = await resolveSecretRefValues([ref], {
      config: params.config,
      env: params.env,
      ...(params.manifestRegistry ? { manifestRegistry: params.manifestRegistry } : {}),
    });
    const resolvedValue = resolved.get(secretRefKey(ref));
    const trimmed = normalizeOptionalString(resolvedValue);
    if (!trimmed) {
      return {
        refConfigured: true,
        unresolvedRefReason: buildUnresolvedReason({
          path: params.path,
          style,
          kind: typeof resolvedValue === "string" ? "empty" : "non-string",
          refLabel,
        }),
      };
    }
    return { refConfigured: true, value: trimmed };
  } catch (error) {
    // Gateway credential paths report the state database refusal itself only in detailed mode.
    // Plugin paths and generic callers keep the existing generic sentence and SDK behavior.
    const maintenanceError =
      style === "detailed" && isSupportedGatewaySecretInputPath(params.path)
        ? findStartupMaintenanceRequiredError(error)
        : undefined;
    if (maintenanceError) {
      return {
        refConfigured: true,
        unresolvedRefReason: maintenanceError.message,
        unresolvedRefError: maintenanceError,
      };
    }
    const redactedValue =
      isSecretResolutionError(error) && error.code === "SECRET_REF_REDACTED_VALUE";
    const operatorDiagnostic =
      style === "detailed" || redactedValue
        ? describeSecretResolutionOperatorDiagnostic(error)
        : undefined;
    const operatorRecovery =
      style === "detailed" || redactedValue
        ? describeSecretResolutionOperatorRecovery(error)
        : undefined;
    const unresolvedReason = buildUnresolvedReason({
      path: params.path,
      style,
      kind: "unresolved",
      refLabel,
    });
    const operatorDetail = [operatorDiagnostic, operatorRecovery].filter(Boolean).join(". ");
    return {
      refConfigured: true,
      ...(redactedValue ? { unresolvedRefCode: "SECRET_REF_REDACTED_VALUE" as const } : {}),
      unresolvedRefReason: operatorDetail
        ? `${unresolvedReason} ${operatorDetail}.`
        : unresolvedReason,
    };
  }
}

export async function resolveCanonicalConfiguredSecretInputString(
  params: ConfiguredSecretInputParams,
): Promise<{
  value?: string;
  unresolvedRefReason?: string;
  unresolvedRefCode?: "SECRET_REF_REDACTED_VALUE";
}> {
  const {
    refConfigured: _refConfigured,
    unresolvedRefError: _unresolvedRefError,
    ...resolved
  } = await resolveConfiguredSecretInput(params);
  return resolved;
}

export async function resolveCanonicalConfiguredSecretInputWithFallback(
  params: ConfiguredSecretInputParams & {
    readFallback?: () => string | undefined;
  },
): Promise<{
  value?: string;
  source?: ConfiguredSecretInputSource;
  unresolvedRefReason?: string;
  unresolvedRefCode?: "SECRET_REF_REDACTED_VALUE";
  secretRefConfigured: boolean;
}> {
  const resolved = await resolveConfiguredSecretInput(params);
  if (!resolved.refConfigured) {
    const value = resolved.value || normalizeOptionalString(params.readFallback?.());
    return value
      ? { value, source: resolved.value ? "config" : "fallback", secretRefConfigured: false }
      : { secretRefConfigured: false };
  }

  if (resolved.value) {
    return {
      value: resolved.value,
      source: "secretRef",
      secretRefConfigured: true,
    };
  }

  return {
    unresolvedRefReason: resolved.unresolvedRefReason,
    ...(resolved.unresolvedRefCode ? { unresolvedRefCode: resolved.unresolvedRefCode } : {}),
    secretRefConfigured: true,
  };
}

export async function resolveCanonicalRequiredConfiguredSecretRefInputString(
  params: ConfiguredSecretInputParams,
): Promise<string | undefined> {
  const resolved = await resolveConfiguredSecretInput(params);
  if (!resolved.refConfigured) {
    return undefined;
  }
  if (resolved.value) {
    return resolved.value;
  }
  if (resolved.unresolvedRefError) {
    throw resolved.unresolvedRefError;
  }
  throw new Error(resolved.unresolvedRefReason ?? `${params.path} resolved to an empty value.`);
}
