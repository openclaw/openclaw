import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { z } from "zod";
import {
  DEFAULT_SECRET_PROVIDER_ALIAS,
  ENV_SECRET_REF_ID_RE,
  isSecretRef,
  secretRefKey,
  type SecretInput,
  type SecretRef,
  type SecretRefSource,
} from "../secrets/ref-contract.js";
import type { SecretProviderSchema, SecretsConfigSchema } from "./zod-schema.core.js";
export {
  DEFAULT_SECRET_PROVIDER_ALIAS,
  ENV_SECRET_REF_ID_RE,
  isSecretRef,
  isValidEnvSecretRefId,
  type SecretInput,
  type SecretRef,
  type SecretRefSource,
} from "../secrets/ref-contract.js";
export const LEGACY_SECRETREF_ENV_MARKER_PREFIX = "secretref-env:"; // pragma: allowlist secret

export const LEGACY_DOUBLE_UNDERSCORE_ENV_MARKER_PREFIX = "__env__:"; // pragma: allowlist secret
const ENV_SECRET_TEMPLATE_RE = /^\$\{([A-Z][A-Z0-9_]{0,127})\}$/;
const ENV_SECRET_SHORTHAND_RE = /^\$([A-Z][A-Z0-9_]{0,127})$/;
export type SecretInputStringResolutionMode = "strict" | "inspect";
export type SecretInputStringResolution =
  | { status: "available"; value: string; ref: null }
  | { status: "configured_unavailable"; value: undefined; ref: SecretRef }
  | { status: "missing"; value: undefined; ref: null };
type SecretDefaults = SecretsConfig["defaults"];

export function isLegacySecretRefWithoutProvider(
  value: unknown,
): value is { source: SecretRefSource; id: string } {
  if (!isRecord(value)) {
    return false;
  }
  return (
    (value.source === "env" ||
      value.source === "file" ||
      value.source === "exec" ||
      value.source === "store") &&
    typeof value.id === "string" &&
    value.id.trim().length > 0 &&
    value.provider === undefined
  );
}

export function hasLegacySecretRefExtraFields(value: unknown): boolean {
  return (
    isLegacySecretRefWithoutProvider(value) &&
    Object.keys(value).some((key) => key !== "source" && key !== "provider" && key !== "id")
  );
}

export function parseEnvTemplateSecretRef(
  value: unknown,
  provider = DEFAULT_SECRET_PROVIDER_ALIAS,
): SecretRef | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  const match = ENV_SECRET_TEMPLATE_RE.exec(trimmed) ?? ENV_SECRET_SHORTHAND_RE.exec(trimmed);
  if (!match) {
    return null;
  }
  return {
    source: "env",
    provider: provider.trim() || DEFAULT_SECRET_PROVIDER_ALIAS,
    id: expectDefined(match[1], "types.secrets regex capture 1"),
  };
}

export function isLegacySecretRefEnvMarker(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const trimmed = value.trim();
  return (
    trimmed.startsWith(LEGACY_SECRETREF_ENV_MARKER_PREFIX) ||
    trimmed.startsWith(LEGACY_DOUBLE_UNDERSCORE_ENV_MARKER_PREFIX)
  );
}

export function parseLegacySecretRefEnvMarker(
  value: unknown,
  provider = DEFAULT_SECRET_PROVIDER_ALIAS,
): SecretRef | null {
  if (!isLegacySecretRefEnvMarker(value)) {
    return null;
  }
  const trimmed = value.trim();
  const prefix = trimmed.startsWith(LEGACY_SECRETREF_ENV_MARKER_PREFIX)
    ? LEGACY_SECRETREF_ENV_MARKER_PREFIX
    : LEGACY_DOUBLE_UNDERSCORE_ENV_MARKER_PREFIX;
  const id = trimmed.slice(prefix.length);
  if (!ENV_SECRET_REF_ID_RE.test(id)) {
    return null;
  }
  return {
    source: "env",
    provider: provider.trim() || DEFAULT_SECRET_PROVIDER_ALIAS,
    id,
  };
}

export function parseSecretRef(value: unknown, defaults?: SecretDefaults): SecretRef | null {
  return isSecretRef(value) ? value : parseEnvTemplateSecretRef(value, defaults?.env);
}

export function coerceSecretRef(value: unknown, defaults?: SecretDefaults): SecretRef | null {
  if (isLegacySecretRefWithoutProvider(value)) {
    const provider = defaults?.[value.source] ?? DEFAULT_SECRET_PROVIDER_ALIAS;
    return {
      source: value.source,
      provider,
      id: value.id,
    };
  }
  return parseSecretRef(value, defaults);
}

export function hasConfiguredSecretInput(value: unknown, defaults?: SecretDefaults): boolean {
  if (normalizeSecretInputString(value)) {
    return true;
  }
  return coerceSecretRef(value, defaults) !== null;
}

export function normalizeSecretInputString(value: unknown): string | undefined {
  return normalizeOptionalString(value);
}

export function normalizeRequiredSecretInput(value: unknown, path: string): SecretInput {
  const input = parseSecretRef(value) ?? normalizeSecretInputString(value);
  if (!input) {
    throw new Error(`invalid ${path}: expected a non-empty SecretInput`);
  }
  return input;
}

export class UnresolvedSecretInputError extends Error {
  readonly path: string;
  readonly ref: SecretRef;

  constructor(params: { path: string; ref: SecretRef }) {
    super(
      `${params.path}: unresolved SecretRef "${secretRefKey(params.ref)}". Resolve this command against an active gateway runtime snapshot before reading it.`,
    );
    this.name = "UnresolvedSecretInputError";
    this.path = params.path;
    this.ref = params.ref;
  }
}

export function isUnresolvedSecretInputError(value: unknown): value is UnresolvedSecretInputError {
  return value instanceof UnresolvedSecretInputError;
}

export function assertSecretInputResolved(
  params: Omit<Parameters<typeof resolveSecretInputString>[0], "mode">,
): void {
  const { ref } = resolveSecretInputRef(params);
  if (!ref) {
    return;
  }
  throw new UnresolvedSecretInputError({ path: params.path, ref });
}

export function resolveSecretInputString(params: {
  value: unknown;
  refValue?: unknown;
  defaults?: SecretDefaults;
  path: string;
  mode?: SecretInputStringResolutionMode;
}): SecretInputStringResolution {
  const { explicitRef, ref } = resolveSecretInputRef(params);
  const normalized = normalizeSecretInputString(params.value);
  if (normalized && !explicitRef) {
    return {
      status: "available",
      value: normalized,
      ref: null,
    };
  }
  if (!ref) {
    return {
      status: "missing",
      value: undefined,
      ref: null,
    };
  }
  if ((params.mode ?? "strict") === "strict") {
    throw new UnresolvedSecretInputError({ path: params.path, ref });
  }
  return {
    status: "configured_unavailable",
    value: undefined,
    ref,
  };
}

export function normalizeResolvedSecretInputString(
  params: Parameters<typeof assertSecretInputResolved>[0],
): string | undefined {
  return resolveSecretInputString({
    ...params,
    mode: "strict",
  }).value;
}

export function resolveSecretInputRef(params: {
  value: unknown;
  refValue?: unknown;
  defaults?: SecretDefaults;
}): {
  explicitRef: SecretRef | null;
  inlineRef: SecretRef | null;
  ref: SecretRef | null;
} {
  const explicitRef = coerceSecretRef(params.refValue, params.defaults);
  const inlineRef = explicitRef ? null : coerceSecretRef(params.value, params.defaults);
  return {
    explicitRef,
    inlineRef,
    ref: explicitRef ?? inlineRef,
  };
}

export type SecretProviderConfig = z.input<typeof SecretProviderSchema>;

export type FileSecretProviderConfig = Extract<SecretProviderConfig, { source: "file" }>;

export type ExecSecretProviderConfig = Extract<SecretProviderConfig, { source: "exec" }>;

export type ManualExecSecretProviderConfig = Extract<ExecSecretProviderConfig, { command: string }>;

export type PluginIntegrationSecretProviderConfig = Exclude<
  ExecSecretProviderConfig,
  ManualExecSecretProviderConfig
>;

export type SecretsConfig = NonNullable<z.input<typeof SecretsConfigSchema>>;
