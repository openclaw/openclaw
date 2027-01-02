import { isDeepStrictEqual } from "node:util";
import { truncateCodePoints } from "@openclaw/normalization-core/code-points";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { getRuntimeConfig } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  sanitizeExecApprovalDisplayText,
  sanitizeExecApprovalWarningText,
} from "../infra/exec-approval-text-sanitize.js";
import { resolveCanonicalPluginApprovalRequestAllowedDecisions } from "../infra/plugin-approval-canonical-decisions.js";
import {
  PLUGIN_APPROVAL_DESCRIPTION_MAX_LENGTH,
  PLUGIN_APPROVAL_TITLE_MAX_LENGTH,
  resolvePluginApprovalTimeoutMs,
} from "../infra/plugin-approvals.js";
import { isPlainObject } from "../utils.js";
import { cloneHookIsolationValue } from "./hook-isolation.js";
import type {
  PluginHookBeforeToolCallEvent,
  PluginHookBeforeToolCallResult,
  PluginHookToolContext,
  PluginHookToolInputKind,
  PluginHookToolKind,
  PluginToolMatcher,
} from "./hook-types.js";
import { getPluginSessionExtensionState } from "./host-hook-state.js";
import type { PluginJsonValue, PluginTrustedToolPolicyRegistration } from "./host-hooks.js";
import type {
  PluginRegistry,
  PluginTrustedToolPolicyRegistryRegistration,
} from "./registry-types.js";
import { getActivePluginRegistry } from "./runtime.js";
import {
  createPluginToolMatcherScope,
  normalizePluginToolMatcher,
  type PluginToolMatcherScope,
} from "./tool-hook-matcher.js";

type TrustedPolicyRegistration = PluginTrustedToolPolicyRegistryRegistration;
type TrustedToolPolicyRegistry =
  | { trustedToolPolicies?: PluginRegistry["trustedToolPolicies"] }
  | null
  | undefined;

type TrustedToolPolicyDiagnosticEntry = {
  id: string;
  pluginId: string;
  pluginName?: string;
};

export function hasTrustedToolPolicies(
  registry: TrustedToolPolicyRegistry = getActivePluginRegistry(),
): boolean {
  return copyTrustedPolicyRegistrations(registry).some(
    (registration) => !isProcessExecTrustedPolicyRegistration(registration),
  );
}

function isProcessExecTrustedPolicyRegistration(registration: TrustedPolicyRegistration): boolean {
  try {
    return registration.policy?.target === "process.exec";
  } catch {
    return false;
  }
}

function unreadableTrustedPolicyRegistration(): TrustedPolicyRegistration {
  return {
    pluginId: "unknown-plugin",
    source: "runtime",
    get policy(): PluginTrustedToolPolicyRegistration {
      throw new Error("trusted policy registration is unreadable");
    },
  };
}

function copyTrustedPolicyRegistrations(
  registry: TrustedToolPolicyRegistry,
): TrustedPolicyRegistration[] {
  try {
    const policies: unknown = registry?.trustedToolPolicies;
    if (!policies) {
      return [];
    }
    return Array.isArray(policies)
      ? policies.map((policy) => policy)
      : [unreadableTrustedPolicyRegistration()];
  } catch {
    return [unreadableTrustedPolicyRegistration()];
  }
}

function readTrustedPolicyPluginString(
  registration: TrustedPolicyRegistration,
  key: "pluginId" | "pluginName",
): string | undefined {
  try {
    const value = registration[key];
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}

function trustedPolicyDiagnosticPluginId(registration: TrustedPolicyRegistration): string {
  return readTrustedPolicyPluginString(registration, "pluginId") ?? "unknown-plugin";
}

function readTrustedPolicy(
  registration: TrustedPolicyRegistration,
): PluginTrustedToolPolicyRegistration | undefined {
  try {
    const policy = registration.policy;
    if (!policy || policy.target === "process.exec") {
      return undefined;
    }
    return typeof policy.evaluate === "function" ? policy : undefined;
  } catch {
    return undefined;
  }
}

function readTrustedPolicyMatcher(
  policy: PluginTrustedToolPolicyRegistration,
): PluginToolMatcher | null | undefined {
  try {
    return normalizePluginToolMatcher(policy.matcher);
  } catch {
    return null;
  }
}

export function getTrustedToolPolicyMatcherScope(
  registry: TrustedToolPolicyRegistry = getActivePluginRegistry(),
): PluginToolMatcherScope | undefined {
  return createPluginToolMatcherScope(
    copyTrustedPolicyRegistrations(registry)
      .filter((registration) => !isProcessExecTrustedPolicyRegistration(registration))
      .map((registration) => {
        const policy = readTrustedPolicy(registration);
        if (!policy) {
          return undefined;
        }
        const matcher = readTrustedPolicyMatcher(policy);
        return matcher ?? undefined;
      }),
  );
}

function readTrustedPolicyId(registration: TrustedPolicyRegistration): string {
  const fallback = trustedPolicyDiagnosticPluginId(registration);
  const policy = readTrustedPolicy(registration);
  if (!policy) {
    return fallback;
  }
  try {
    const id = policy.id;
    return typeof id === "string" && id.trim() ? id.trim() : fallback;
  } catch {
    return fallback;
  }
}

function trustedPolicyDefaultBlockReason(registration: TrustedPolicyRegistration): string {
  return `blocked by ${readTrustedPolicyId(registration)}`;
}

const APPROVAL_SEVERITY_RANK: Record<"info" | "warning" | "critical", number> = {
  info: 0,
  warning: 1,
  critical: 2,
};

type TrustedToolApprovalRequest = NonNullable<PluginHookBeforeToolCallResult["requireApproval"]>;

function clampApprovalText(value: string, maxLength: number): string {
  const trimmed = value.trim();
  if (Array.from(trimmed).length <= maxLength) {
    return trimmed;
  }
  return `${truncateCodePoints(trimmed, Math.max(1, maxLength - 1))}…`;
}

const MIN_POLICY_REASON_LENGTH = 6;

function describePolicyApprovals(approvals: TrustedToolApprovalRequest[]): string {
  const budget = Math.floor((PLUGIN_APPROVAL_DESCRIPTION_MAX_LENGTH + 1) / approvals.length) - 1;
  return approvals
    .map((approval, index) => {
      const title = sanitizeExecApprovalDisplayText(approval.title).trim();
      const description = sanitizeExecApprovalWarningText(approval.description).trim();
      const label =
        index === 0 || !title || description.includes(title)
          ? ""
          : clampApprovalText(
              title,
              Math.min(PLUGIN_APPROVAL_TITLE_MAX_LENGTH, Math.floor((budget - 2) / 2)),
            ) + ": ";
      return label + clampApprovalText(description, budget - Array.from(label).length);
    })
    .join("\n");
}

function mergeTrustedToolPolicyApprovals(
  current: TrustedToolApprovalRequest,
  incoming: TrustedToolApprovalRequest,
): TrustedToolApprovalRequest {
  const currentTitle = clampApprovalText(
    sanitizeExecApprovalDisplayText(current.title),
    PLUGIN_APPROVAL_TITLE_MAX_LENGTH,
  );
  const severity =
    current.severity && incoming.severity
      ? APPROVAL_SEVERITY_RANK[incoming.severity] > APPROVAL_SEVERITY_RANK[current.severity]
        ? incoming.severity
        : current.severity
      : (current.severity ?? incoming.severity);

  const timeoutMs = Math.min(
    resolvePluginApprovalTimeoutMs(current.timeoutMs),
    resolvePluginApprovalTimeoutMs(incoming.timeoutMs),
  );

  const currentDecisions = resolveCanonicalPluginApprovalRequestAllowedDecisions({
    allowedDecisions: current.allowedDecisions,
  });
  const incomingDecisions = resolveCanonicalPluginApprovalRequestAllowedDecisions({
    allowedDecisions: incoming.allowedDecisions,
  });
  const incomingSet = new Set(incomingDecisions);
  const compatibleScope =
    current.pluginId === incoming.pluginId && isDeepStrictEqual(current.scope, incoming.scope);
  const intersection = currentDecisions.filter(
    (decision) => incomingSet.has(decision) && (decision !== "allow-always" || compatibleScope),
  );
  const allowedDecisions = intersection.length > 0 ? intersection : (["deny"] as const);

  const handlers = [current.onResolution, incoming.onResolution].filter(
    (handler): handler is NonNullable<TrustedToolApprovalRequest["onResolution"]> =>
      typeof handler === "function",
  );
  const onResolution =
    handlers.length > 0
      ? (resolution: Parameters<NonNullable<TrustedToolApprovalRequest["onResolution"]>>[0]) => {
          for (const handler of handlers) {
            try {
              void Promise.resolve(handler(resolution)).catch(() => undefined);
            } catch {
              continue;
            }
          }
        }
      : undefined;

  return {
    pluginId: current.pluginId === incoming.pluginId ? current.pluginId : "openclaw",
    ...(compatibleScope && current.scope ? { scope: current.scope } : {}),
    title: currentTitle,
    description: current.description,
    ...(severity ? { severity } : {}),
    timeoutMs,
    ...((current.timeoutReason ?? incoming.timeoutReason)
      ? { timeoutReason: current.timeoutReason ?? incoming.timeoutReason }
      : {}),
    allowedDecisions: [...allowedDecisions],
    ...(onResolution ? { onResolution } : {}),
  };
}

function trustedPolicyFailureResult(
  registration: TrustedPolicyRegistration,
  detail: string,
): PluginHookBeforeToolCallResult {
  return {
    block: true,
    blockReason: `${trustedPolicyDefaultBlockReason(registration)}: ${detail}`,
  };
}

export function getTrustedToolPolicyDiagnosticEntries(
  registry: TrustedToolPolicyRegistry = getActivePluginRegistry(),
): TrustedToolPolicyDiagnosticEntry[] {
  return copyTrustedPolicyRegistrations(registry).map((registration) => {
    const entry: TrustedToolPolicyDiagnosticEntry = {
      id: readTrustedPolicyId(registration),
      pluginId: trustedPolicyDiagnosticPluginId(registration),
    };
    const pluginName = readTrustedPolicyPluginString(registration, "pluginName");
    if (pluginName) {
      entry.pluginName = pluginName;
    }
    return entry;
  });
}

function normalizeDerivedEventFields(
  value: Pick<PluginHookBeforeToolCallEvent, "derivedPaths"> | undefined,
): Pick<PluginHookBeforeToolCallEvent, "derivedPaths"> {
  return Array.isArray(value?.derivedPaths)
    ? { derivedPaths: Object.freeze([...value.derivedPaths]) }
    : {};
}

function normalizeToolIdentity(
  value:
    | Pick<PluginHookBeforeToolCallEvent, "toolKind" | "toolInputKind">
    | Pick<PluginHookToolContext, "toolKind" | "toolInputKind">
    | undefined,
): { toolKind?: PluginHookToolKind; toolInputKind?: PluginHookToolInputKind } {
  return {
    ...(value?.toolKind && { toolKind: value.toolKind }),
    ...(value?.toolInputKind && { toolInputKind: value.toolInputKind }),
  };
}

export async function runTrustedToolPolicies(
  event: PluginHookBeforeToolCallEvent,
  ctx: PluginHookToolContext,
  options?: {
    config?: OpenClawConfig;
    deriveEvent?: (
      params: Record<string, unknown>,
    ) =>
      | Pick<PluginHookBeforeToolCallEvent, "derivedPaths">
      | Promise<Pick<PluginHookBeforeToolCallEvent, "derivedPaths">>;
    normalizeEvent?: (
      event: PluginHookBeforeToolCallEvent,
      ctx: PluginHookToolContext,
    ) =>
      | {
          params?: Record<string, unknown>;
          event?: Pick<PluginHookBeforeToolCallEvent, "toolKind" | "toolInputKind">;
          ctx?: Pick<PluginHookToolContext, "toolKind" | "toolInputKind">;
        }
      | undefined;
    registry?: TrustedToolPolicyRegistry;
  },
): Promise<PluginHookBeforeToolCallResult | undefined> {
  const policies = copyTrustedPolicyRegistrations(options?.registry ?? getActivePluginRegistry());
  let adjustedParams = event.params;
  let hasAdjustedParams = false;
  const approvals: TrustedToolApprovalRequest[] = [];
  let approval: PluginHookBeforeToolCallResult["requireApproval"];
  const sessionExtensionStateCache = new Map<string, Record<string, PluginJsonValue> | undefined>();
  let resolvedSessionConfig: OpenClawConfig | undefined = options?.config;
  let didResolveSessionConfig = Boolean(options?.config);
  const resolveSessionConfig = (): OpenClawConfig | undefined => {
    if (!didResolveSessionConfig) {
      didResolveSessionConfig = true;
      try {
        resolvedSessionConfig = getRuntimeConfig();
      } catch {
        resolvedSessionConfig = undefined;
      }
    }
    return resolvedSessionConfig;
  };
  const { derivedPaths, toolKind, toolInputKind, ...eventWithoutDerivedPaths } = event;
  const { toolKind: ctxToolKind, toolInputKind: ctxToolInputKind, ...ctxWithoutToolIdentity } = ctx;
  let currentDerivedEvent = normalizeDerivedEventFields({ derivedPaths });
  let currentEventToolIdentity = normalizeToolIdentity({ toolKind, toolInputKind });
  let currentContextToolIdentity = normalizeToolIdentity({
    toolKind: ctxToolKind,
    toolInputKind: ctxToolInputKind,
  });
  const buildEvent = (params: Record<string, unknown>): PluginHookBeforeToolCallEvent => ({
    ...eventWithoutDerivedPaths,
    params,
    ...currentEventToolIdentity,
    ...currentDerivedEvent,
  });
  for (const registration of policies) {
    if (isProcessExecTrustedPolicyRegistration(registration)) {
      continue;
    }
    const pluginId = readTrustedPolicyPluginString(registration, "pluginId");
    if (!pluginId) {
      return trustedPolicyFailureResult(registration, "policy owner is unreadable");
    }
    const policyCtx: PluginHookToolContext = {
      ...ctxWithoutToolIdentity,
      ...currentContextToolIdentity,
      // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- Plugin callers type JSON reads by namespace.
      getSessionExtension: <T extends PluginJsonValue = PluginJsonValue>(namespace: string) => {
        const normalizedNamespace = namespace.trim();
        const pluginState = sessionExtensionStateCache.get(pluginId);
        if (!normalizedNamespace || !pluginState) {
          return undefined;
        }
        return pluginState[normalizedNamespace] as T | undefined;
      },
    };
    const policy = readTrustedPolicy(registration);
    if (!policy) {
      return trustedPolicyFailureResult(registration, "policy is unreadable");
    }
    const matcher = readTrustedPolicyMatcher(policy);
    if (matcher === null) {
      return trustedPolicyFailureResult(registration, "policy matcher is unreadable");
    }
    if (matcher && !matcher.includes(normalizeLowercaseStringOrEmpty(event.toolName))) {
      continue;
    }

    let decision: Awaited<ReturnType<PluginTrustedToolPolicyRegistration["evaluate"]>>;
    try {
      if (!sessionExtensionStateCache.has(pluginId)) {
        const config = ctx.sessionKey ? resolveSessionConfig() : undefined;
        sessionExtensionStateCache.set(
          pluginId,
          config
            ? await getPluginSessionExtensionState({
                cfg: config,
                pluginId,
                sessionKey: ctx.sessionKey,
                agentId: ctx.agentId,
              })
            : undefined,
        );
      }
      const policyInputParams = approval
        ? cloneHookIsolationValue("before_tool_call", adjustedParams)
        : adjustedParams;
      decision = await policy.evaluate(buildEvent(policyInputParams), policyCtx);
    } catch {
      return trustedPolicyFailureResult(registration, "policy evaluation failed");
    }
    if (!decision) {
      continue;
    }
    try {
      if ("allow" in decision && decision.allow === false) {
        return {
          block: true,
          blockReason: decision.reason ?? trustedPolicyDefaultBlockReason(registration),
        };
      }
      if ("block" in decision && decision.block === true) {
        return {
          ...decision,
          blockReason: decision.blockReason ?? trustedPolicyDefaultBlockReason(registration),
        };
      }
      if ("params" in decision && isPlainObject(decision.params) && !approval) {
        const normalized = options?.normalizeEvent?.(buildEvent(decision.params), policyCtx);
        adjustedParams = normalized?.params ?? decision.params;
        if (normalized?.event) {
          currentEventToolIdentity = normalizeToolIdentity(normalized.event);
        }
        if (normalized?.ctx) {
          currentContextToolIdentity = normalizeToolIdentity(normalized.ctx);
        } else if (normalized?.event) {
          currentContextToolIdentity = normalizeToolIdentity(normalized.event);
        }
        hasAdjustedParams = true;
        currentDerivedEvent = normalizeDerivedEventFields(
          await options?.deriveEvent?.(adjustedParams),
        );
      }
      if ("requireApproval" in decision && isPlainObject(decision.requireApproval)) {
        const nextApproval = { ...decision.requireApproval, pluginId };
        if (
          typeof nextApproval.title !== "string" ||
          typeof nextApproval.description !== "string"
        ) {
          return trustedPolicyFailureResult(registration, "policy approval text is unreadable");
        }
        approvals.push(nextApproval);
        if (
          approvals.length * (MIN_POLICY_REASON_LENGTH + 1) - 1 >
          PLUGIN_APPROVAL_DESCRIPTION_MAX_LENGTH
        ) {
          return trustedPolicyFailureResult(registration, "too many reasons for one approval");
        }
        approval = approval
          ? mergeTrustedToolPolicyApprovals(approval, nextApproval)
          : nextApproval;
        if (hasAdjustedParams) {
          adjustedParams = cloneHookIsolationValue("before_tool_call", adjustedParams);
        }
      }
    } catch {
      ctx.abortSignal?.throwIfAborted();
      return trustedPolicyFailureResult(registration, "policy decision is unreadable");
    }
  }
  if (approval && approvals.length > 1) {
    approval = { ...approval, description: describePolicyApprovals(approvals) };
  }
  if (!hasAdjustedParams && !approval) {
    return undefined;
  }
  return {
    ...(hasAdjustedParams ? { params: adjustedParams } : {}),
    ...(approval ? { requireApproval: approval } : {}),
  };
}
