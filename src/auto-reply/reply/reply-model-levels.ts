import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import type { PreparedCandidateModelProfile } from "../../agents/model-profile.types.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { createLazyPromise } from "../../shared/lazy-promise.js";
import { normalizeThinkLevel, type ReasoningLevel, type ThinkLevel } from "../thinking.js";
import type { InlineDirectives } from "./directive-handling.parse.js";
import type { createModelSelectionState } from "./model-selection.js";
import { assertReplyPreprocessingActive } from "./reply-preprocessing-abort.js";

export type ReplyModelLevelResolver = (
  preparedModelProfile?: PreparedCandidateModelProfile,
) => Promise<{
  resolvedThinkLevel: ThinkLevel | undefined;
  resolvedReasoningLevel: ReasoningLevel;
  thinkingExplicit?: boolean;
  preparedModelProfile?: PreparedCandidateModelProfile;
  preparedThinkingCatalog?: ModelCatalogEntry[];
}>;

export function createReplyModelLevelResolver(params: {
  selection: {
    provider: string;
    /** Undefined with no model: defaults resolve to off. */
    model: string | undefined;
    agentRuntime?: string | null;
    thinkLevel?: ThinkLevel;
    thinkingExplicit: boolean;
    reasoningLevel: ReasoningLevel;
    reasoningExplicit: boolean;
  };
  abortSignal?: AbortSignal;
  modelState: Pick<
    Awaited<ReturnType<typeof createModelSelectionState>>,
    | "resolveDefaultThinkingLevel"
    | "resolveDefaultReasoningLevel"
    | "resolvePreparedThinkingDefault"
  >;
}): ReplyModelLevelResolver {
  const { selection, modelState, abortSignal } = params;
  const createResolver = (preparedModelProfile?: PreparedCandidateModelProfile) =>
    createLazyPromise(
      async () => {
        assertReplyPreprocessingActive(abortSignal);
        const { provider, model, agentRuntime } = selection;
        const modelSelection = model ? { provider, model, agentRuntime } : undefined;
        const preparedDefault =
          selection.thinkLevel === undefined && modelSelection && preparedModelProfile
            ? await racePromiseWithAbortSignal(
                modelState.resolvePreparedThinkingDefault(modelSelection, preparedModelProfile),
                abortSignal,
              )
            : undefined;
        const resolvedThinkLevel =
          selection.thinkLevel ??
          preparedDefault?.level ??
          (await racePromiseWithAbortSignal(
            modelState.resolveDefaultThinkingLevel(modelSelection),
            abortSignal,
          ));
        // Shared catalog discovery may continue, but the canceled reply cannot use it.
        assertReplyPreprocessingActive(abortSignal);
        const resolvedReasoningLevel =
          !selection.reasoningExplicit &&
          selection.reasoningLevel === "off" &&
          resolvedThinkLevel === "off" &&
          !selection.thinkingExplicit
            ? await racePromiseWithAbortSignal(
                modelState.resolveDefaultReasoningLevel(modelSelection),
                abortSignal,
              )
            : selection.reasoningLevel;
        return {
          resolvedThinkLevel,
          resolvedReasoningLevel,
          thinkingExplicit: selection.thinkingExplicit,
          ...(preparedDefault && {
            preparedModelProfile: preparedDefault.preparedModelProfile,
            preparedThinkingCatalog: preparedDefault.preparedThinkingCatalog,
          }),
        };
      },
      { cacheRejections: true },
    );
  const resolvers = new Map<
    PreparedCandidateModelProfile | undefined,
    ReturnType<typeof createResolver>
  >();
  return async (preparedModelProfile) => {
    assertReplyPreprocessingActive(abortSignal);
    const resolveLevels =
      resolvers.get(preparedModelProfile) ?? createResolver(preparedModelProfile);
    resolvers.set(preparedModelProfile, resolveLevels);
    const levels = await resolveLevels();
    assertReplyPreprocessingActive(abortSignal);
    return levels;
  };
}

/** Recompute model defaults for a primary probe while retaining explicit turn/session levels. */
export async function createReplyProbeModelLevelResolver(params: {
  modelState: Awaited<ReturnType<typeof createModelSelectionState>>;
  abortSignal?: AbortSignal;
  previous: ReplyModelLevelResolver;
  directives: Pick<InlineDirectives, "thinkLevel" | "clearThinkLevel" | "reasoningLevel">;
  sessionEntry: Pick<SessionEntry, "thinkingLevel" | "reasoningLevel">;
  thinkingLevelOverride?: string;
  configuredThinkingDefault?: ThinkLevel;
  hasConfiguredReasoningDefault: boolean;
}): Promise<ReplyModelLevelResolver> {
  assertReplyPreprocessingActive(params.abortSignal);
  const hasTurnOrSessionThinkLevel =
    normalizeThinkLevel(params.thinkingLevelOverride) !== undefined ||
    params.directives.thinkLevel !== undefined ||
    (!params.directives.clearThinkLevel && params.sessionEntry.thinkingLevel !== undefined);
  const hasExplicitThinkLevel =
    hasTurnOrSessionThinkLevel ||
    params.configuredThinkingDefault !== undefined ||
    params.modelState.hasConfiguredThinkingDefault === true;
  const hasExplicitReasoningLevel =
    params.directives.reasoningLevel !== undefined ||
    params.sessionEntry.reasoningLevel != null ||
    params.hasConfiguredReasoningDefault;
  const previous =
    hasTurnOrSessionThinkLevel || hasExplicitReasoningLevel ? await params.previous() : undefined;
  assertReplyPreprocessingActive(params.abortSignal);
  return createReplyModelLevelResolver({
    modelState: params.modelState,
    abortSignal: params.abortSignal,
    selection: {
      provider: params.modelState.provider,
      model: params.modelState.model,
      thinkLevel: hasTurnOrSessionThinkLevel ? previous?.resolvedThinkLevel : undefined,
      thinkingExplicit: hasExplicitThinkLevel,
      reasoningLevel: hasExplicitReasoningLevel ? previous!.resolvedReasoningLevel : "off",
      reasoningExplicit: hasExplicitReasoningLevel,
    },
  });
}
