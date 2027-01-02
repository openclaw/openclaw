import { bindOperatorModelExecution } from "../agents/admitted-run-context.js";
import { resolveDecisionModelSetting } from "../agents/decision-model-setting.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import { normalizeModelRef } from "../agents/model-selection-normalize.js";
import { getRuntimeConfig } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { captureAmbientGatewayOperatorAuthority } from "../gateway/operator-invocation-authority.js";
import { getProcessGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-state.js";
import {
  capturePluginLifecycleAuthority,
  capturePluginRegistryLifecycleEpoch,
  capturePluginRegistryLifecycleSignal,
  getPluginRegistryResourceOwner,
} from "../plugins/registry-lifecycle.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { getPluginRegistryState } from "../plugins/runtime-state.js";
import { getPluginRegistryForContext } from "../plugins/runtime/gateway-request-scope.js";
import {
  assertAllowedCompletionModel,
  resolvePluginLlmPolicy,
} from "../plugins/runtime/runtime-model-policy.js";
import { modelKey } from "../shared/model-key.js";
import { completeDecisionEvaluation, type DecisionEvaluation } from "./completion.js";
import { DecisionContractError } from "./contract-error.js";
import { logDecisionEvaluation } from "./diagnostics.js";
import type {
  DecisionEvaluateOptions,
  DecisionEvaluateOptionsV2,
  DecisionPreparation,
} from "./execution-types.js";
import type { PreparedDecisionBillingFacts } from "./host-billing.js";
import type { DecisionOutcome, DecisionOutcomeV2 } from "./host-outcomes.js";
import { validateDecisionBatchV2 } from "./input-validation.js";
import type { DecisionBatchResultV2, DecisionBatchV2 } from "./types-v2.js";
import type { DecisionBatch } from "./types.js";
import { validateDecisionBatch } from "./validation.js";

export async function evaluateDecision(
  batch: DecisionBatch,
  options: DecisionEvaluateOptions,
  preparation?: DecisionPreparation,
): Promise<DecisionOutcome> {
  return evaluateDecisionInRegistry(
    batch,
    options,
    getPluginRegistryForContext(),
    getRuntimeConfig(),
    undefined,
    undefined,
    undefined,
    preparation,
  );
}

export function evaluateDecisionV2(
  batch: DecisionBatchV2,
  options: DecisionEvaluateOptionsV2,
): Promise<DecisionOutcomeV2> {
  return evaluateDecisionV2InRegistry(
    batch,
    options,
    getPluginRegistryForContext(),
    getRuntimeConfig(),
  );
}

export async function evaluateDecisionInRegistry(
  ...args: Parameters<typeof evaluateDecisionOperation>
): Promise<DecisionOutcome> {
  const [batch, inputOptions, ...context] = args;
  const options = { ...inputOptions };
  const evaluation = await evaluateDecisionOperation(batch, options, ...context);
  options.signal.throwIfAborted();
  return completeDecisionEvaluation(evaluation);
}

export async function evaluateDecisionV2InRegistry(
  ...args: Parameters<typeof evaluateDecisionV2Operation>
): Promise<DecisionOutcomeV2> {
  const [batch, inputOptions, ...context] = args;
  const options = { ...inputOptions };
  const evaluation = await evaluateDecisionV2Operation(batch, options, ...context);
  options.signal.throwIfAborted();
  return completeDecisionEvaluation(evaluation);
}

export function evaluateDecisionOperation(
  batch: DecisionBatch,
  options: DecisionEvaluateOptions,
  registry: PluginRegistry | null | undefined,
  config: OpenClawConfig,
  consumerId?: string,
  isAdmissible?: () => boolean,
  canDispatch?: () => boolean,
  preparation?: DecisionPreparation,
): Promise<DecisionEvaluation<DecisionOutcome>> {
  return evaluateVersion(
    batch,
    options,
    registry,
    config,
    1,
    consumerId,
    isAdmissible,
    canDispatch,
    preparation,
  ) as Promise<DecisionEvaluation<DecisionOutcome>>; // SAFETY: V1 dispatch validates and returns the paired V1 outcome.
}

export function evaluateDecisionV2Operation(
  batch: DecisionBatchV2,
  options: DecisionEvaluateOptionsV2,
  registry: PluginRegistry | null | undefined,
  config: OpenClawConfig,
  consumerId?: string,
  isAdmissible?: () => boolean,
  canDispatch?: () => boolean,
  preparation?: DecisionPreparation,
): Promise<DecisionEvaluation<DecisionOutcomeV2>> {
  return evaluateVersion(
    batch,
    options,
    registry,
    config,
    2,
    consumerId,
    isAdmissible,
    canDispatch,
    preparation,
  ) as Promise<DecisionEvaluation<DecisionOutcomeV2>>; // SAFETY: V2 dispatch validates and returns the paired V2 outcome.
}

async function evaluateVersion(
  batch: DecisionBatch | DecisionBatchV2,
  inputOptions: DecisionEvaluateOptionsV2,
  registry: PluginRegistry | null | undefined,
  config: OpenClawConfig,
  version: 1 | 2,
  consumerId?: string,
  isAdmissible?: () => boolean,
  canDispatch?: () => boolean,
  preparation?: DecisionPreparation,
): Promise<DecisionEvaluation> {
  const options = { ...inputOptions };
  if (
    !inputOptions ||
    (options.agentId !== undefined &&
      (typeof options.agentId !== "string" || !options.agentId.trim())) ||
    typeof options.purpose !== "string" ||
    !options.purpose ||
    options.purpose.length > 128 ||
    (options.priority !== undefined &&
      options.priority !== "requested" &&
      options.priority !== "optional") ||
    typeof options.rubricVersion !== "string" ||
    !options.rubricVersion ||
    options.rubricVersion.length > 128 ||
    !Number.isFinite(options.timeoutMs) ||
    options.timeoutMs <= 0 ||
    !(options.signal instanceof AbortSignal) ||
    (options.assertCurrent !== undefined && typeof options.assertCurrent !== "function") ||
    (options.reasoning !== undefined && !["auto", "off", "on"].includes(options.reasoning))
  ) {
    throw new DecisionContractError();
  }
  options.signal.throwIfAborted();
  const callerAuthority = options.assertCurrent;
  callerAuthority?.();
  const admissible = callerAuthority
    ? () => {
        callerAuthority();
        return isAdmissible ? isAdmissible() : true;
      }
    : isAdmissible;
  const started = performance.now();
  const skipped = (outcome: DecisionOutcome | DecisionOutcomeV2): DecisionEvaluation => {
    logDecisionEvaluation({ options, facts: { dispatched: false }, started, outcome });
    return { outcome };
  };
  if (!(version === 1 ? validateDecisionBatch(batch) : validateDecisionBatchV2(batch))) {
    return skipped({ status: "unavailable", reason: "unsupported-input" });
  }
  const pluginPolicy = resolvePluginLlmPolicy(config, consumerId);
  const selected = resolveDecisionModelSetting(config, options.agentId);
  if (!selected) {
    return skipped({ status: "unavailable", reason: "disabled" });
  }
  if (config.plugins?.enabled === false) {
    return skipped({ status: "unavailable", reason: "disabled" });
  }
  const entry = registry?.decisionProviders.find(
    (candidate) => candidate.host.provider.id === selected.provider,
  );
  if (!entry || !registry) {
    return skipped({ status: "unavailable", reason: "not-configured" });
  }
  if (config.plugins?.entries?.[entry.pluginId]?.enabled === false) {
    return skipped(entry.host.unavailable("disabled"));
  }
  let submitted: DecisionBatch | DecisionBatchV2;
  try {
    submitted = structuredClone(batch);
  } catch {
    throw new DecisionContractError();
  }
  const model = normalizeModelRef(
    selected.provider,
    splitTrailingAuthProfile(selected.model).model,
    {
      allowPluginNormalization: false,
      manifestPlugins: getProcessGatewayPluginMetadataSnapshot() ?? [],
    },
  );
  const rootCaller =
    getPluginRegistryResourceOwner(registry) === getPluginRegistryState()?.activeRegistry;
  const authority = rootCaller
    ? undefined
    : capturePluginLifecycleAuthority(registry, undefined, { scopedRuntime: true });
  const lifetime = rootCaller
    ? undefined
    : capturePluginRegistryLifecycleSignal(
        registry,
        capturePluginRegistryLifecycleEpoch(registry),
        { scopedRuntime: true },
      );
  let capturedOperator:
    | Awaited<ReturnType<typeof captureAmbientGatewayOperatorAuthority>>
    | undefined;
  let modelExecution: ReturnType<typeof bindOperatorModelExecution>;
  try {
    capturedOperator = await captureAmbientGatewayOperatorAuthority({
      missingBindingError: () =>
        new Error("Decision evaluation requires its current Gateway binding."),
    });
    modelExecution = bindOperatorModelExecution(capturedOperator.authority, model);
    assertAllowedCompletionModel({
      resolvedModelRef: modelKey(model.provider, model.model),
      pluginPolicyId: consumerId,
      pluginPolicy,
    });
    const modelSignal = modelExecution
      ? AbortSignal.any([options.signal, modelExecution.signal])
      : options.signal;
    const assertCurrent = () => {
      callerAuthority?.();
      capturedOperator?.assertInvocationCurrent?.();
      modelExecution?.assertCurrent();
      modelSignal.throwIfAborted();
    };
    assertCurrent();
    let signal = modelSignal;
    if (!rootCaller) {
      if (!authority?.() || !lifetime) {
        throw new Error("Decision consumer authority closed.");
      }
      signal = AbortSignal.any([modelSignal, lifetime]);
      signal.throwIfAborted();
    }
    if ((canDispatch && !canDispatch()) || (admissible && !admissible())) {
      return skipped({ status: "unavailable", reason: "disabled" });
    }
    const timeoutMs = options.timeoutMs - (performance.now() - started);
    if (timeoutMs <= 0) {
      return skipped(entry.host.unavailable("deadline"));
    }
    let preparedBilling: PreparedDecisionBillingFacts | undefined;
    let rawUsage: DecisionBatchResultV2["usage"];
    const onPreparedBilling = (facts: PreparedDecisionBillingFacts) => {
      preparedBilling = facts;
    };
    const result = await entry.host.evaluate(
      submitted,
      { ...options, timeoutMs, signal },
      selected.model,
      config,
      registry,
      version,
      consumerId,
      admissible,
      onPreparedBilling,
      preparation,
      (usage) => {
        rawUsage = usage;
      },
    );
    if (!rootCaller) {
      signal.throwIfAborted();
    }
    assertCurrent();
    if (!rootCaller && !authority?.()) {
      throw new Error("Decision consumer authority closed.");
    }
    return {
      outcome: result,
      usageFacts: {
        cfg: config,
        hostPluginId: consumerId,
        target: {
          provider: selected.provider,
          model: splitTrailingAuthProfile(selected.model).model,
          agentId: options.agentId,
        },
        preparedBilling,
        rawUsage,
      },
    };
  } finally {
    modelExecution?.release();
    capturedOperator?.release?.();
  }
}
