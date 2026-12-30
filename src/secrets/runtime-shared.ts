import { resolveConfigSecretRef } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  coerceSecretRef,
  isLegacySecretRefWithoutProvider,
  type SecretRef,
} from "../config/types.secrets.js";
import { resolveUpdateRehearsalRoot } from "../infra/update-rehearsal-paths.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import { secretRefKey } from "./ref-contract.js";
import type { SecretRefResolveCache } from "./resolve-types.js";
import type { SecretAssignmentDisposition, SecretOwnerKind } from "./runtime-degraded-state.js";
import {
  canonicalizeSecretRefsForOwnerContract,
  digestSecretOwnerContract,
} from "./runtime-owner-contract.js";
import type { RuntimeWebDiagnosticCode } from "./runtime-web-tools.types.js";
import { isExpectedResolvedSecretValue } from "./secret-value.js";
import { isRecord } from "./shared.js";

export type SecretResolverWarningCode =
  | RuntimeWebDiagnosticCode
  | "SECRETS_REF_OVERRIDES_PLAINTEXT"
  | "SECRETS_REF_IGNORED_INACTIVE_SURFACE"
  | "SECRETS_OWNER_UNAVAILABLE";

export type SecretResolverWarning = {
  code: SecretResolverWarningCode;
  path: string;
  message: string;
};

export type SecretAssignment = {
  ref: SecretRef;
  path: string;
  expected: "string" | "string-or-object";
  ownerKind: SecretOwnerKind;
  ownerId: string;
  requiredForGateway: boolean;
  disposition: SecretAssignmentDisposition;
  isolateAnyFailure?: boolean;
  ownerContractDigest?: string;
  apply: (value: unknown) => void;
  applyUnavailable?: () => void;
};

type SecretAssignmentValidationFailure = Pick<
  SecretAssignment,
  "ownerKind" | "ownerId" | "expected"
> & {
  refKey: string;
};

class SecretAssignmentValidationError extends Error {
  readonly failures: SecretAssignmentValidationFailure[];

  constructor(params: { failures: SecretAssignmentValidationFailure[]; error: Error }) {
    super(params.error.message, { cause: params.error });
    this.name = "SecretAssignmentValidationError";
    this.failures = params.failures.map((failure) => ({ ...failure }));
  }
}

export function getSecretAssignmentValidationFailures(
  error: unknown,
): SecretAssignmentValidationFailure[] {
  if (!(error instanceof SecretAssignmentValidationError)) {
    return [];
  }
  return error.failures.map((failure) => ({ ...failure }));
}

export type SecretAssignmentOwner = Pick<
  SecretAssignment,
  "ownerKind" | "ownerId" | "requiredForGateway" | "disposition" | "isolateAnyFailure"
> & {
  contract?: unknown;
};

export type ResolverContext = {
  assertCurrent?: () => void;
  sourceConfig: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  cache: SecretRefResolveCache;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
  managedSyntheticAuthProviders?: ReadonlySet<string>;
  warnings: SecretResolverWarning[];
  warningKeys: Set<string>;
  assignments: SecretAssignment[];
};

export type SecretDefaults = NonNullable<OpenClawConfig["secrets"]>["defaults"];

export function createResolverContext(params: {
  assertCurrent?: () => void;
  sourceConfig: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
}): ResolverContext {
  return {
    assertCurrent: params.assertCurrent,
    sourceConfig: params.sourceConfig,
    env: params.env,
    cache: {},
    ...(params.manifestRegistry ? { manifestRegistry: params.manifestRegistry } : {}),
    warnings: [],
    warningKeys: new Set(),
    assignments: [],
  };
}

export function pushAssignment(context: ResolverContext, assignment: SecretAssignment): void {
  context.assignments.push(assignment);
}

export function pushWarning(context: ResolverContext, warning: SecretResolverWarning): void {
  const warningKey = `${warning.code}:${warning.path}:${warning.message}`;
  if (context.warningKeys.has(warningKey)) {
    return;
  }
  context.warningKeys.add(warningKey);
  context.warnings.push(warning);
}

export function pushInactiveSurfaceWarning(params: {
  context: ResolverContext;
  path: string;
  details?: string;
}): void {
  pushWarning(params.context, {
    code: "SECRETS_REF_IGNORED_INACTIVE_SURFACE",
    path: params.path,
    message:
      params.details && params.details.trim().length > 0
        ? `${params.path}: ${params.details}`
        : `${params.path}: secret ref is configured on an inactive surface; skipping resolution until it becomes active.`,
  });
}

export function collectCanonicalSecretInputAssignment(params: {
  value: unknown;
  path: string;
  expected: SecretAssignment["expected"];
  defaults: SecretDefaults | undefined;
  context: ResolverContext;
  active?: boolean;
  inactiveReason?: string;
  owner?: SecretAssignmentOwner;
  apply: (value: unknown) => void;
  applyUnavailable?: () => void;
}): void {
  if (params.active !== false && isLegacySecretRefWithoutProvider(params.value)) {
    throw new Error(`${params.path}: SecretRef requires a provider; run openclaw doctor --fix.`);
  }
  const ref = resolveConfigSecretRef({
    config: params.context.sourceConfig,
    path: params.path,
    value: params.value,
    defaults: params.defaults,
  });
  if (!ref) {
    return;
  }
  if (params.active === false) {
    pushInactiveSurfaceWarning({
      context: params.context,
      path: params.path,
      details: params.inactiveReason,
    });
    return;
  }
  pushAssignment(params.context, {
    ref,
    path: params.path,
    expected: params.expected,
    ownerKind:
      params.owner?.ownerKind ??
      (resolveUpdateRehearsalRoot(params.context.env) ? "capability" : "unknown"),
    ownerId: params.owner?.ownerId ?? params.path,
    requiredForGateway: params.owner?.requiredForGateway ?? false,
    disposition: params.owner?.disposition ?? "isolate",
    ...(params.owner?.isolateAnyFailure ? { isolateAnyFailure: true } : {}),
    ...(params.owner?.contract !== undefined
      ? {
          ownerContractDigest: digestSecretOwnerContract(
            canonicalizeSecretRefsForOwnerContract(params.owner.contract, params.defaults),
          ),
        }
      : {}),
    apply: params.apply,
    ...(params.applyUnavailable ? { applyUnavailable: params.applyUnavailable } : {}),
  });
}

export function collectSecretInputAssignment(
  params: Parameters<typeof collectCanonicalSecretInputAssignment>[0],
): void {
  collectCanonicalSecretInputAssignment({
    ...params,
    value: isLegacySecretRefWithoutProvider(params.value)
      ? coerceSecretRef(params.value, params.defaults)
      : params.value,
  });
}

export function createConfigSecretInputCollector({
  defaults,
  context,
}: {
  defaults: SecretDefaults | undefined;
  context: ResolverContext;
}) {
  return (
    target: Record<string, unknown>,
    key: string,
    path: string,
    options: Pick<
      Parameters<typeof collectCanonicalSecretInputAssignment>[0],
      "active" | "inactiveReason" | "owner"
    > = {},
  ): void => {
    collectCanonicalSecretInputAssignment({
      ...options,
      value: target[key],
      path,
      expected: "string",
      defaults,
      context,
      apply: (value) => {
        target[key] = value;
      },
    });
  };
}

export function applyResolvedAssignments(params: {
  assignments: SecretAssignment[];
  resolved: Map<string, unknown>;
}): void {
  const values: unknown[] = [];
  const failures: SecretAssignmentValidationFailure[] = [];
  let firstValidationError: Error | undefined;
  for (const assignment of params.assignments) {
    const key = secretRefKey(assignment.ref);
    if (!params.resolved.has(key)) {
      throw new Error(`Secret reference "${key}" resolved to no value.`);
    }
    const value = params.resolved.get(key);
    if (!isExpectedResolvedSecretValue(value, assignment.expected)) {
      firstValidationError ??= new Error(
        assignment.expected === "string"
          ? `${assignment.path} resolved to a non-string or empty value.`
          : `${assignment.path} resolved to an unsupported value type.`,
      );
      failures.push({
        ownerKind: assignment.ownerKind,
        ownerId: assignment.ownerId,
        expected: assignment.expected,
        refKey: key,
      });
    }
    values.push(value);
  }
  if (firstValidationError) {
    throw new SecretAssignmentValidationError({ error: firstValidationError, failures });
  }
  for (const [index, assignment] of params.assignments.entries()) {
    assignment.apply(values[index]);
  }
}

export function hasOwnProperty(record: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(record, key);
}

export function isEnabledFlag(value: unknown): boolean {
  if (!isRecord(value)) {
    return true;
  }
  return value.enabled !== false;
}

export function isChannelAccountEffectivelyEnabled(
  channel: Record<string, unknown>,
  account: Record<string, unknown>,
): boolean {
  return isEnabledFlag(channel) && isEnabledFlag(account);
}
