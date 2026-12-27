import path from "node:path";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import {
  ErrorCodes,
  errorShape,
  type ModelsProbeResult,
  validateModelsProbeBatchParams,
  validateModelsProbeParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import {
  type AuthProbeResult,
  type AuthProbeReasonCode,
  type AuthProbeStatus,
  redactAuthProbeError,
  runAuthProbes,
} from "../../commands/models/list.probe.js";
import { resolveChatModelRefs } from "../../commands/models/list.probe.models.js";
import { broadcastChatMetadataChanged } from "../server-chat-metadata-lifecycle.js";
import { formatForLog } from "../ws-log.js";
import { resolveModelAuthAgentScope } from "./model-auth-agent-scope.js";
import type { GatewayRequestContext, GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

const DEFAULT_TIMEOUT_MS = 20_000;
const MIN_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 60_000;
const PROBE_CONCURRENCY = 2;

const STATUS_PRIORITY: readonly AuthProbeStatus[] = [
  "auth",
  "billing",
  "rate_limit",
  "timeout",
  "format",
  "no_model",
  "unknown",
  "skipped",
];

const PROBE_ERROR_MESSAGES: Record<Exclude<AuthProbeStatus, "ok" | "skipped">, string> = {
  auth: "Authentication failed.",
  rate_limit: "The provider rate limit was reached.",
  billing: "The provider reported a billing problem.",
  timeout: "The connection timed out.",
  format: "The provider rejected the model or request format.",
  unknown: "The connection check failed.",
  no_model: "No model is available for this provider.",
};

function safeProbeError(status: AuthProbeStatus): string | undefined {
  return status === "ok" || status === "skipped" ? undefined : PROBE_ERROR_MESSAGES[status];
}

const PROBE_REASON_MESSAGES: Partial<Record<AuthProbeReasonCode, string>> = {
  excluded_by_auth_order:
    "The provider order excludes this account. Choose a listed account or use “Clear custom order” if shown.",
  model_not_confirmed:
    "The provider did not confirm that the checked model replied. Check the model and provider settings, then retry.",
  no_visible_text:
    "The provider returned no visible text. If you set a token limit for this check, raise or remove it, then retry.",
  usage_limit_reached:
    "You’ve used this account’s plan allowance. Wait for it to reset or choose another account.",
  missing_credential:
    "This credential is missing. Add it or remove the stale configuration, then retry.",
  expired: "This credential has expired. Sign in again or replace it, then retry.",
  refresh_failed: "This sign-in could not be refreshed. Sign in again from Models, then retry.",
  invalid_expires:
    "This credential has invalid expiry metadata. Sign in again or replace it, then retry.",
  unresolved_ref:
    "The configured credential could not be resolved. Update or remove it, then retry.",
  ineligible_profile:
    "This profile is not compatible with the provider configuration. Choose another profile, then retry.",
  no_model: "No model is available for this provider. Configure a model, then retry.",
};

function safeProbeTargetLabel(result: AuthProbeResult): string {
  const owner =
    result.source === "profile"
      ? `Profile ${result.label}`
      : result.source === "models.json"
        ? result.label === "config"
          ? "Configured credential"
          : "Provider configuration"
        : `Environment credential (${result.label})`;
  return result.model ? `${owner} · ${result.model}` : owner;
}

function safeProbeTargetError(result: AuthProbeResult): string | undefined {
  if (result.status === "ok") {
    return undefined;
  }
  return (
    (result.reasonCode && PROBE_REASON_MESSAGES[result.reasonCode]) ?? safeProbeError(result.status)
  );
}

function selectRollupStatus(results: AuthProbeResult[]): AuthProbeStatus {
  if (results.some((result) => result.status === "ok")) {
    return "ok";
  }
  return (
    STATUS_PRIORITY.find((status) => results.some((result) => result.status === status)) ??
    "unknown"
  );
}

function broadcastSetupKeyRecovered(context: GatewayRequestContext, agentId: string): void {
  broadcastChatMetadataChanged(context, {
    agentId,
    authChanged: true,
    modelCatalogChanged: true,
    commandsChanged: false,
  });
}

function mapProbeResult(provider: string, results: AuthProbeResult[]): ModelsProbeResult {
  const status = selectRollupStatus(results);
  const statusResults = results.filter((result) => result.status === status);
  const latencyMs = statusResults
    .map((result) => result.latencyMs)
    .filter((value): value is number => typeof value === "number")
    .toSorted((left, right) => left - right)[0];
  const reason = statusResults[0]?.reasonCode;
  const error =
    (reason === "excluded_by_auth_order" ||
      reason === "model_not_confirmed" ||
      reason === "no_visible_text" ||
      reason === "usage_limit_reached") &&
    results.every((result) => result.reasonCode === reason)
      ? PROBE_REASON_MESSAGES[reason]
      : safeProbeError(status);
  return {
    provider,
    status,
    ...(latencyMs !== undefined ? { latencyMs } : {}),
    ...(error ? { error } : {}),
    results: results.map((result) => {
      const targetError = safeProbeTargetError(result);
      return {
        ...(result.profileId ? { profileId: result.profileId } : {}),
        label: safeProbeTargetLabel(result),
        status: result.status,
        ...(result.latencyMs !== undefined ? { latencyMs: result.latencyMs } : {}),
        ...(targetError ? { error: targetError } : {}),
      };
    }),
  };
}

export const modelsProbeHandlers: GatewayRequestHandlers = {
  "models.probeBatch": async ({ params, respond, context }) => {
    if (!assertValidParams(params, validateModelsProbeBatchParams, "models.probeBatch", respond)) {
      return;
    }
    const { agentId: requestedAgentId, agentDir, providers, modelCandidates, ...options } = params;
    try {
      const cfg = context.getRuntimeConfig();
      const scope = resolveModelAuthAgentScope(cfg, requestedAgentId);
      if (!scope.ok) {
        respond(false, undefined, scope.error);
        return;
      }
      if (path.resolve(agentDir) !== path.resolve(scope.agentDir)) {
        const details = { agentDir: scope.agentDir };
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "The Gateway uses another sign-in folder.", {
            details,
          }),
        );
        return;
      }
      const summary = await runAuthProbes({
        cfg,
        agentId: scope.agentId,
        agentDir: scope.agentDir,
        workspaceDir: resolveAgentWorkspaceDir(cfg, scope.agentId),
        providers,
        modelCandidates,
        onSetupKeyRecovered: () => broadcastSetupKeyRecovered(context, scope.agentId),
        options,
      });
      const results = summary.results.map((result) => ({
        ...result,
        error: safeProbeTargetError(result),
      }));
      respond(true, { ...summary, results }, undefined);
    } catch (error) {
      context.logGateway.warn("Model connection check failed.", {
        event: "models_probe_failed",
        error: redactAuthProbeError(formatForLog(error)),
      });
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.UNAVAILABLE,
          "The Gateway could not run the check. Run openclaw logs to see why, then retry.",
        ),
      );
    }
  },
  "models.probe": async ({ params, respond, context }) => {
    if (!assertValidParams(params, validateModelsProbeParams, "models.probe", respond)) {
      return;
    }
    const provider = normalizeProviderId(params.provider);
    const profileId = params.profileId?.trim();
    if (!provider || (params.profileId !== undefined && !profileId)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "provider and profileId must not be blank"),
      );
      return;
    }
    const timeoutMs = Math.min(
      MAX_TIMEOUT_MS,
      Math.max(MIN_TIMEOUT_MS, params.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    );
    try {
      const cfg = context.getRuntimeConfig();
      const scope = resolveModelAuthAgentScope(cfg, params.agentId);
      if (!scope.ok) {
        respond(false, undefined, scope.error);
        return;
      }
      const workspaceDir = resolveAgentWorkspaceDir(cfg, scope.agentId);
      const summary = await runAuthProbes({
        cfg,
        agentId: scope.agentId,
        agentDir: scope.agentDir,
        workspaceDir,
        providers: [provider],
        modelCandidates: resolveChatModelRefs(cfg, scope.agentId),
        onSetupKeyRecovered: () => broadcastSetupKeyRecovered(context, scope.agentId),
        options: {
          provider,
          ...(profileId ? { profileIds: [profileId] } : {}),
          ...(!profileId ? { includeDirectKeys: true } : {}),
          selectedProfileApi:
            profileId && provider === "anthropic" ? "anthropic-messages" : undefined,
          timeoutMs,
          concurrency: PROBE_CONCURRENCY,
        },
      });
      const result = mapProbeResult(provider, summary.results);
      if (result.results.length === 0) {
        result.error = "No check targets are available for this provider.";
      }
      respond(true, result, undefined);
    } catch (error) {
      context.logGateway.warn("Model connection check failed.", {
        event: "models_probe_failed",
        provider,
        timeoutMs,
        error: redactAuthProbeError(formatForLog(error)),
      });
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, "Connection check failed."));
    }
  },
};
