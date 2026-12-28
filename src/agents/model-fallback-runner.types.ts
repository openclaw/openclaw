import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { AdmittedRunOperatorAuthority } from "./admitted-run-context.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import type {
  ModelFallbackErrorHandler,
  ModelFallbackResultClassifier,
  ModelFallbackRunFn,
  ModelFallbackRuntimeContext,
  ModelFallbackStepHandler,
} from "./model-fallback-attempt.js";
import type {
  FallbackAttempt,
  ModelFallbackCandidate,
  ModelFallbackRouteResolution,
} from "./model-fallback.types.js";
import type { ModelManifestNormalizationContext } from "./model-ref-shared.js";
import type { SessionSuspensionParams } from "./session-suspension.js";

export type RunWithModelFallbackParams<T> = ModelFallbackRuntimeContext & {
  cfg: OpenClawConfig | undefined;
  provider: string;
  model: string;
  runId?: string;
  sessionId?: string;
  stickySessionFallback?: boolean;
  stickyRefusalFallback?: boolean;
  userLockedAuthProfileId?: string;
  resolveCandidatePin?: (
    candidate: ModelFallbackCandidate,
    auth?: { store: AuthProfileStore; cfg: OpenClawConfig | undefined },
    remaining?: readonly ModelFallbackCandidate[],
  ) => string | null | undefined;
  onAttemptFailure?: (
    attempt: FallbackAttempt,
    error: unknown,
    pin?: string,
  ) => "retry" | "stop" | undefined;
  resolveConfiguredAuthProfileId?: (provider: string, model: string) => string | undefined;
  prepareCandidateChain?: (candidates: readonly ModelFallbackCandidate[]) => Promise<void> | void;
  lane?: string;
  agentDir?: string;
  fallbacksOverride?: string[];
  requestedRouteResolution?: ModelFallbackRouteResolution;
  requestedProfileId?: string;
  run: ModelFallbackRunFn<T>;
  onError?: ModelFallbackErrorHandler;
  onFallbackStep?: ModelFallbackStepHandler;
  startsOver?: () => Promise<boolean>;
  classifyResult?: ModelFallbackResultClassifier<T>;
  canFallbackAfterError?: (
    attempt: Parameters<ModelFallbackErrorHandler>[0],
  ) => boolean | Promise<boolean>;
  mergeExhaustedResult?: (params: { latestResult: T; preferredResult: T }) => T;
  skipAuthProfileRuntime?: boolean;
  abortSignal?: AbortSignal;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  onCliSlotSuspension?: (suspension: SessionSuspensionParams) => void;
} & ModelManifestNormalizationContext;
