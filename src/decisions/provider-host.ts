import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  getConfiguredDecisionProviderIds,
  resolveDecisionModelSetting,
} from "../agents/decision-model-setting.js";
import {
  isRecordedModelFallbackStop,
  recordModelFallbackStop,
} from "../agents/model-fallback-stop.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import { createRuntimeConfigReader } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginEntryConfig } from "../config/types.plugins.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import type { PluginProviderRegistration } from "../plugins/provider-plugin.types.js";
import type { PluginRecord, PluginRegistry } from "../plugins/registry-types.js";
import { getActiveSecretsRuntimeSnapshotRevisionState } from "../secrets/runtime-state.js";
import { createDeferredCore } from "../shared/deferred.js";
import { supportsDecisionRequirements, type DecisionRouteFacts } from "./capabilities.js";
import { decisionBatchV1ToV2, decisionBatchV2ToV1, decisionResultV1ToV2 } from "./compatibility.js";
import { DecisionContractError } from "./contract-error.js";
import {
  decisionDebugEnabled,
  logDecisionEvaluation,
  type DecisionEvaluationFacts,
} from "./diagnostics.js";
import type {
  DecisionEvaluateOptionsV2,
  DecisionPreparation,
  PrepareDecisionState,
} from "./execution-types.js";
import type { PreparedDecisionBillingFacts } from "./host-billing.js";
import type { DecisionOutcome, DecisionOutcomeV2, UnavailableReason } from "./host-outcomes.js";
import type { DecisionReasoning } from "./input-types.js";
import type { ProviderFailureReason } from "./provider-outcomes.js";
import type { DecisionProviderV2, DecisionProviderV1 } from "./provider-types.js";
import type { DecisionBatchResultV2, DecisionBatchV2 } from "./types-v2.js";
import type { DecisionBatch } from "./types.js";
import { validateDecisionBatch, validateDecisionResult } from "./validation.js";

type Options = DecisionEvaluateOptionsV2;
type Batch = DecisionBatch | DecisionBatchV2;
type Outcome = DecisionOutcome | DecisionOutcomeV2;

function projectV1Result(batch: DecisionBatch, native: DecisionBatchResultV2) {
  if (
    Object.values(native.answers).some(
      (answer) => answer.type === "boolean" && answer.answer === null,
    )
  ) {
    return undefined;
  }
  const result = {
    model: native.model,
    answers: Object.fromEntries(
      Object.entries(native.answers).map(([id, answer]) => [
        id,
        answer.type === "boolean"
          ? { type: answer.type, probabilityTrue: answer.probabilityTrue }
          : answer.type === "choice" || answer.type === "score"
            ? {
                type: answer.type,
                ...(answer.type === "choice" ? { choice: answer.choice } : { score: answer.score }),
                probabilities: answer.probabilities,
                ...(answer.confidence != null ? { confidence: answer.confidence } : {}),
              }
            : answer,
      ]),
    ),
    ...(native.usage !== undefined
      ? {
          usage: {
            ...(native.usage.inputTokens !== undefined
              ? { inputTokens: native.usage.inputTokens }
              : {}),
            ...(native.usage.outputTokens !== undefined
              ? { outputTokens: native.usage.outputTokens }
              : {}),
          },
        }
      : {}),
  };
  return validateDecisionResult(batch, result) ? result : undefined;
}

export type DecisionProfileRoute = {
  config: OpenClawConfig;
  canonicalModelId: string;
  route?: DecisionRouteFacts;
  supportsReasoning: (reasoning: DecisionReasoning) => boolean;
};

async function prepareDecisionReasoning(
  providerId: string,
  options: Options,
  onProfileError: (error: Error) => void,
) {
  const [{ resolveModelProfileSelection }, { resolveBuiltInModelProfile }] = await Promise.all([
    import("../agents/model-profile-selection.js"),
    import("../agents/model-profiles/built-in.js"),
  ]);
  return (candidate: DecisionProfileRoute) => {
    try {
      const profile = resolveBuiltInModelProfile(
        {
          task: "decision",
          runtime: "embedded",
          providerId,
          canonicalModelId: candidate.canonicalModelId,
        },
        {
          ...resolveModelProfileSelection(candidate.config, options.agentId),
          supportsRequirements: (requirements) =>
            supportsDecisionRequirements(requirements, candidate.route),
        },
      );
      if (options.reasoning !== undefined) {
        return options.reasoning;
      }
      const reasoning = profile.behavior?.reasoning;
      if (reasoning !== undefined && !candidate.supportsReasoning(reasoning)) {
        const error = new Error(
          `The selected decision route does not support model profile ${profile.profileId} reasoning "${reasoning}" for this input.`,
        );
        recordModelFallbackStop(error);
        throw error;
      }
      return reasoning;
    } catch (error) {
      if (error instanceof Error) {
        onProfileError(error);
      }
      throw error;
    }
  };
}

const FAILURE_REASONS = new Set<ProviderFailureReason>([
  "credentials-unavailable",
  "authentication",
  "rate-limited",
  "transport",
  "unsupported-input",
  "invalid-response",
]);
const MAX_CONCURRENT = 4;
const COOLDOWN_MS = 10_000;
const MAX_RETRY_AFTER_MS = 60_000;

class DecisionConsumerClosedError extends Error {
  constructor() {
    super("Decision consumer authority closed.");
  }
}

type Health = {
  id: string;
  secretRevision: number;
  config: PluginEntryConfig | undefined;
  failures: number;
  openUntil: number;
  trial: boolean;
  lastSuccessAt?: number;
};

export class DecisionProviderHost {
  private retired = false;
  private reloadPause?: object;
  private health?: Health;
  private readonly pending = new Map<
    AbortController,
    { consumerId?: string; done: Promise<void> }
  >();
  private readonly reasons: Partial<Record<UnavailableReason, number>> = {};
  private successCount = 0;
  private totalLatencyMs = 0;
  private inputTokens = 0;
  private outputTokens = 0;

  constructor(
    readonly provider: DecisionProviderV1 | DecisionProviderV2,
    readonly record: PluginRecord,
    private readonly registration?: PluginProviderRegistration,
  ) {}

  private generation(config: OpenClawConfig): Health {
    const secretRevision = getActiveSecretsRuntimeSnapshotRevisionState();
    const providerConfig = config.plugins?.entries?.[this.record.id];
    if (
      !this.health ||
      this.health.secretRevision !== secretRevision ||
      !isDeepStrictEqual(this.health.config, providerConfig)
    ) {
      this.health = {
        id: randomUUID(),
        secretRevision,
        config: providerConfig,
        failures: 0,
        openUntil: 0,
        trial: false,
      };
    }
    return this.health;
  }

  unavailable(reason: UnavailableReason): DecisionOutcome {
    this.reasons[reason] = (this.reasons[reason] ?? 0) + 1;
    return { status: "unavailable", reason };
  }

  pauseForReload(changedConsumerIds: ReadonlySet<string> = new Set()) {
    const token = {};
    this.reloadPause = token;
    for (const [controller, request] of this.pending) {
      controller.abort(
        request.consumerId !== undefined && changedConsumerIds.has(request.consumerId)
          ? new DecisionConsumerClosedError()
          : "decision-provider-retired",
      );
    }
    const assertResumable = () => {
      const instance = getPluginInstance(this.record);
      if (
        this.reloadPause !== token ||
        this.retired ||
        this.pending.size > 0 ||
        !instance?.acceptingCalls ||
        instance.owner?.revoked ||
        instance.lifecycle.signal.aborted
      ) {
        throw new Error("Decision reload admission cannot safely resume.");
      }
    };
    return {
      settled: Promise.all([...this.pending.values()].map((request) => request.done)),
      assertResumable,
      resume: () => {
        assertResumable();
        if (this.health) {
          this.health = { ...this.health, id: randomUUID(), trial: false };
        }
        this.reloadPause = undefined;
      },
    };
  }

  retire(): void {
    this.retired = true;
    for (const controller of this.pending.keys()) {
      controller.abort("decision-provider-retired");
    }
  }

  cancelConsumer(pluginId: string): void {
    for (const [controller, request] of this.pending) {
      if (request.consumerId === pluginId) {
        controller.abort(new DecisionConsumerClosedError());
      }
    }
  }

  async stop(): Promise<void> {
    this.retire();
    await Promise.all([...this.pending.values()].map((request) => request.done));
  }

  private ready(): boolean | undefined {
    if (this.provider.contractVersion === 2) {
      return undefined;
    }
    try {
      if (this.provider.isReady === undefined) {
        return undefined;
      }
      const available = this.provider.isReady();
      if (typeof available !== "boolean") {
        throw new DecisionContractError();
      }
      return available;
    } catch {
      throw new DecisionContractError();
    }
  }

  inspect(config: OpenClawConfig) {
    const health = this.generation(config);
    const instance = getPluginInstance(this.record);
    const configured = getConfiguredDecisionProviderIds(config).includes(this.provider.id);
    const enabled =
      config.plugins?.enabled !== false &&
      config.plugins?.entries?.[this.record.id]?.enabled !== false;
    const admitted = !this.retired && !this.reloadPause && instance?.acceptingCalls === true;
    const readiness =
      this.provider.contractVersion === 1
        ? admitted && instance.run(() => this.ready())
        : undefined;
    return {
      providerId: this.provider.id,
      pluginId: this.record.id,
      configured,
      ...(this.provider.contractVersion === 1 ? { credentialReady: readiness === true } : {}),
      callable:
        configured &&
        enabled &&
        admitted &&
        readiness !== false &&
        !health.trial &&
        health.openUntil <= performance.now() &&
        this.pending.size < MAX_CONCURRENT,
      runtimeGeneration: health.id,
      recentSuccessAt: health.lastSuccessAt,
      activeRequests: this.pending.size,
      successCount: this.successCount,
      totalLatencyMs: this.totalLatencyMs,
      usage: { inputTokens: this.inputTokens, outputTokens: this.outputTokens },
      reasons: { ...this.reasons },
    };
  }

  async evaluate(
    submitted: Batch,
    options: Options,
    model: string,
    config: OpenClawConfig,
    registry: PluginRegistry,
    version: 1 | 2,
    consumerId?: string,
    isAdmissible?: () => boolean,
    onPreparedBilling?: (facts: PreparedDecisionBillingFacts) => void,
    preparation?: DecisionPreparation,
    onResultUsage?: (usage: DecisionBatchResultV2["usage"]) => void,
  ): Promise<Outcome> {
    const evaluationStarted = performance.now();
    const facts: DecisionEvaluationFacts = { dispatched: false };
    let evaluationOutcome: Outcome | undefined;
    const evaluateRequest = async (): Promise<Outcome> => {
      options.signal.throwIfAborted();
      const instance = getPluginInstance(this.record);
      if (
        this.retired ||
        this.reloadPause ||
        !instance?.acceptingCalls ||
        instance.owner?.revoked
      ) {
        return this.unavailable("retiring");
      }
      if (decisionDebugEnabled()) {
        facts.questionCount = Object.keys(submitted.questions).length;
        facts.jsonInputBytes = Buffer.byteLength(JSON.stringify(submitted));
      }
      const health = this.generation(config);
      const readConfig = createRuntimeConfigReader(config);
      if (instance.runInRegistry(registry, () => this.ready()) === false) {
        return this.unavailable("credentials-unavailable");
      }
      if (health.openUntil > performance.now() || health.trial) {
        return this.unavailable("circuit-open");
      }
      const limit = options.priority === "optional" ? MAX_CONCURRENT - 1 : MAX_CONCURRENT;
      if (this.pending.size >= limit) {
        return this.unavailable("overloaded");
      }
      const halfOpen = health.openUntil > 0;
      if (halfOpen) {
        health.trial = true;
      }
      const controller = new AbortController();
      const signal = AbortSignal.any([options.signal, controller.signal]);
      const started = performance.now();
      const budget = Math.min(options.timeoutMs, 30_000);
      const deadlineMonotonicMs = started + budget;
      const timer = setTimeout(() => controller.abort("decision-deadline"), budget);
      const { promise: done, resolve: settle } = createDeferredCore();
      this.pending.set(controller, { consumerId, done });
      let observedInterruption: Outcome | undefined;
      let admissionError: { error: unknown } | undefined;
      let preparationError: { error: unknown; source: "state" | "profile" } | undefined;
      const interrupted = (): Outcome | undefined => {
        options.signal.throwIfAborted();
        if (controller.signal.reason instanceof DecisionConsumerClosedError) {
          throw controller.signal.reason;
        }
        if (admissionError) {
          throw admissionError.error;
        }
        if (observedInterruption) {
          return observedInterruption;
        }
        if (
          this.retired ||
          instance.owner?.revoked ||
          controller.signal.reason === "decision-provider-retired"
        ) {
          return this.unavailable("retiring");
        }
        if (
          controller.signal.reason === "decision-deadline" ||
          performance.now() >= deadlineMonotonicMs
        ) {
          return this.unavailable("deadline");
        }
        try {
          if (isAdmissible && !isAdmissible()) {
            return this.unavailable("disabled");
          }
        } catch (error) {
          admissionError = { error };
          throw error;
        }
        const currentConfig = readConfig();
        const selection = resolveDecisionModelSetting(currentConfig, options.agentId);
        if (
          getActiveSecretsRuntimeSnapshotRevisionState() !== health.secretRevision ||
          this.health !== health ||
          currentConfig.plugins?.enabled === false ||
          !isDeepStrictEqual(currentConfig.plugins?.entries?.[this.record.id], health.config) ||
          selection?.provider !== this.provider.id ||
          selection.model !== model
        ) {
          return this.unavailable("retiring");
        }
        return undefined;
      };
      try {
        let outcome;
        const provider = this.provider;
        const v1Batch =
          version === 1
            ? (submitted as DecisionBatch) // SAFETY: The V1 entry point supplies a V1 batch for version 1.
            : provider.contractVersion === 1
              ? decisionBatchV2ToV1(
                  submitted as DecisionBatchV2, // SAFETY: The V2 entry point supplies a V2 batch for version 2.
                )
              : undefined;
        const v2Batch =
          version === 2
            ? (submitted as DecisionBatchV2) // SAFETY: The V2 entry point supplies a V2 batch for version 2.
            : provider.contractVersion === 2
              ? decisionBatchV1ToV2(
                  submitted as DecisionBatch, // SAFETY: The V1 entry point supplies a V1 batch for version 1.
                )
              : undefined;
        if (
          (provider.contractVersion === 1 &&
            (!v1Batch || (options.reasoning !== undefined && options.reasoning !== "auto"))) ||
          (provider.contractVersion === 2 && !v2Batch)
        ) {
          return this.unavailable("unsupported-input");
        }
        const offeredV1 =
          (version === 1 || provider.contractVersion === 1) && v1Batch
            ? version === 1
              ? { ...v1Batch, questions: structuredClone(v1Batch.questions) }
              : structuredClone(v1Batch)
            : undefined;
        const admissible = () => {
          observedInterruption ??= interrupted();
          return observedInterruption === undefined;
        };
        const prepareState = preparation?.prepareState;
        const prepare: PrepareDecisionState | undefined =
          prepareState &&
          (async (limits, preparationSignal) => {
            try {
              const state = await prepareState(limits, preparationSignal);
              if (state !== undefined && decisionDebugEnabled()) {
                facts.jsonInputBytes = Buffer.byteLength(JSON.stringify({ ...submitted, state }));
              }
              return state;
            } catch (error) {
              preparationError = { error, source: "state" };
              throw error;
            }
          });
        try {
          outcome = await instance.runInRegistry(
            registry,
            async () => {
              const resolveReasoning = await prepareDecisionReasoning(
                provider.id,
                options,
                (error) => {
                  facts.dispatched = false;
                  preparationError = { error, source: "profile" };
                },
              );
              if (provider.contractVersion === 1) {
                if (!admissible()) {
                  return { status: "unavailable", reason: "unsupported-input" } as const;
                }
                const state = prepare ? await prepare(undefined, signal) : v1Batch!.state;
                if (state === undefined) {
                  return { status: "unavailable", reason: "unsupported-input" } as const;
                }
                const prepared = prepare ? { ...v1Batch!, state } : v1Batch!;
                if (prepare && !validateDecisionBatch(prepared)) {
                  return { status: "unavailable", reason: "unsupported-input" } as const;
                }
                if (prepare && !admissible()) {
                  return { status: "unavailable", reason: "unsupported-input" } as const;
                }
                resolveReasoning({
                  config,
                  canonicalModelId: splitTrailingAuthProfile(model).model,
                  supportsReasoning: (reasoning) => reasoning === "auto",
                });
                facts.dispatched = true;
                return provider.evaluate(prepared, {
                  model,
                  ...(options.agentId ? { agentId: options.agentId } : {}),
                  signal,
                  deadlineMonotonicMs,
                  isAdmissible: admissible,
                });
              }
              if (!this.registration) {
                throw new DecisionContractError();
              }
              const { executePreparedDecision } = await import("../agents/decision-inference.js");
              if (!admissible()) {
                return { status: "unavailable" as const, reason: "unsupported-input" as const };
              }
              facts.dispatched = true;
              return executePreparedDecision({
                provider,
                registration: this.registration,
                batch: v2Batch!,
                modelId: model,
                config,
                options,
                signal,
                deadlineMonotonicMs,
                isAdmissible: admissible,
                resolveReasoning,
                onPreparedBilling,
                prepareState: prepare,
              });
            },
            { joinDisposal: false },
          );
        } catch {
          const stopped = interrupted();
          if (stopped) {
            return stopped;
          }
          if (
            preparationError?.source === "profile" &&
            preparation?.onProfileRejection === "unavailable" &&
            isRecordedModelFallbackStop(preparationError.error)
          ) {
            return this.unavailable("unsupported-input");
          }
          if (preparationError) {
            throw preparationError.error;
          }
          throw new DecisionContractError();
        }
        const stopped = interrupted();
        if (stopped) {
          return stopped;
        }
        if (outcome?.status === "ok") {
          const nativeResult = outcome.result;
          if (
            provider.contractVersion === 1 &&
            (!offeredV1 || !validateDecisionResult(offeredV1, nativeResult))
          ) {
            this.fail(health, "invalid-response");
            return this.unavailable("invalid-response");
          }
          const result =
            version === provider.contractVersion
              ? nativeResult
              : version === 1
                ? projectV1Result(offeredV1!, nativeResult)
                : decisionResultV1ToV2(
                    offeredV1!,
                    nativeResult as import("./types.js").DecisionBatchResult, // SAFETY: The provider V1 branch validated this native result against offeredV1.
                  );
          if (result || version === 1) {
            onResultUsage?.(structuredClone(nativeResult.usage));
            this.inputTokens += nativeResult.usage?.inputTokens ?? 0;
            this.outputTokens += nativeResult.usage?.outputTokens ?? 0;
          }
          if (!result) {
            return this.unavailable("unsupported-input");
          }
          health.failures = 0;
          health.openUntil = 0;
          health.lastSuccessAt = Date.now();
          this.successCount++;
          return {
            status: "ok",
            result: structuredClone(result),
            provenance: {
              providerId: this.provider.id,
              rubricVersion: options.rubricVersion,
              runtimeGeneration: health.id,
            },
          };
        }
        if (outcome?.status !== "unavailable") {
          throw new DecisionContractError();
        }
        const { reason, retryAfterMs } = outcome;
        if (!FAILURE_REASONS.has(reason)) {
          throw new DecisionContractError();
        }
        this.fail(health, reason, retryAfterMs);
        return this.unavailable(reason);
      } catch (error) {
        options.signal.throwIfAborted();
        if (controller.signal.reason instanceof DecisionConsumerClosedError) {
          throw controller.signal.reason;
        }
        if (admissionError) {
          throw admissionError.error;
        }
        if (preparationError) {
          throw preparationError.error;
        }
        if (error instanceof DecisionContractError) {
          throw error;
        }
        throw new DecisionContractError();
      } finally {
        clearTimeout(timer);
        this.pending.delete(controller);
        if (halfOpen) {
          health.trial = false;
        }
        this.totalLatencyMs += performance.now() - started;
        settle();
      }
    };
    try {
      evaluationOutcome = await evaluateRequest();
      return evaluationOutcome;
    } finally {
      logDecisionEvaluation({
        options,
        providerId: this.provider.id,
        model,
        facts,
        started: evaluationStarted,
        outcome: evaluationOutcome,
      });
    }
  }

  private fail(health: Health, reason: ProviderFailureReason, retryAfterMs?: number): void {
    if (
      reason === "authentication" ||
      reason === "unsupported-input" ||
      reason === "credentials-unavailable"
    ) {
      return;
    }
    health.failures++;
    const retryAfter =
      typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs)
        ? Math.max(0, Math.min(retryAfterMs, MAX_RETRY_AFTER_MS))
        : 0;
    if (health.failures >= 3 || retryAfter > 0) {
      health.openUntil = performance.now() + Math.max(COOLDOWN_MS, retryAfter);
    }
  }
}
