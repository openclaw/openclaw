import { registerTurnObject } from "../../infra/turn-object-census.js";
import { AsyncContext } from "../../shared/async-context.js";
import type {
  EmbeddedRunAttemptParams,
  EmbeddedRunAttemptResult,
} from "../embedded-agent-runner/run/types.js";
import type { ContextEngineTurnRuntimeContext } from "./context-engine-turn-outbox.js";

type AssemblyTarget = {
  sessionId: string;
  sessionKey?: string;
  provider?: string | null;
  modelId?: string | null;
};

export type ContextEngineAssemblySnapshot = AssemblyTarget & {
  tokenBudget?: number;
};

type AssemblyAttempt = { snapshot?: ContextEngineAssemblySnapshot };
const assemblyAttempt = new AsyncContext<AssemblyAttempt>(
  Symbol.for("openclaw.contextEngineAssemblyAttempt"),
);

export async function runWithContextEngineAssemblyAttempt<T>(run: () => Promise<T>) {
  const attempt: AssemblyAttempt = {};
  registerTurnObject("turn_async_store", attempt);
  const result = await assemblyAttempt.run(attempt, run);
  return { result, assembly: attempt.snapshot };
}

export function clearContextEngineAssemblySnapshot(): void {
  const attempt = assemblyAttempt.getStore();
  if (attempt) {
    attempt.snapshot = undefined;
  }
}

export function recordContextEngineAssemblySnapshot(snapshot: ContextEngineAssemblySnapshot): void {
  const attempt = assemblyAttempt.getStore();
  if (attempt) {
    attempt.snapshot = snapshot;
  }
}

export function readContextEngineAssemblyBudget(
  target: AssemblyTarget,
  snapshot: ContextEngineAssemblySnapshot | null | undefined = assemblyAttempt.getStore()?.snapshot,
): number | undefined {
  if (
    !snapshot ||
    snapshot.sessionId !== target.sessionId ||
    snapshot.sessionKey !== target.sessionKey ||
    snapshot.provider !== target.provider ||
    snapshot.modelId !== target.modelId
  ) {
    return undefined;
  }
  return snapshot.tokenBudget;
}

function resolveVerifiedModelContextWindow(
  info: EmbeddedRunAttemptParams["contextWindowInfo"],
): number | undefined {
  if (!info || (info.source !== "model" && info.source !== "modelsConfig")) {
    return undefined;
  }
  const tokens = info.referenceTokens ?? info.tokens;
  return typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0
    ? Math.floor(tokens)
    : undefined;
}

export function resolveContextEngineCompletionRuntimeContext(
  params: Pick<
    EmbeddedRunAttemptParams,
    | "provider"
    | "modelId"
    | "sessionKey"
    | "contextTokenBudget"
    | "modelContextWindow"
    | "authoredContextTokenCap"
    | "contextWindowInfo"
  >,
  result: EmbeddedRunAttemptResult,
  nativeSession: boolean,
  assembly: ContextEngineAssemblySnapshot | undefined,
): ContextEngineTurnRuntimeContext {
  const acceptedModel = result.runtimeModelSelection ?? {
    provider: params.provider,
    model: params.modelId,
  };
  const sameModel =
    acceptedModel.provider === params.provider && acceptedModel.model === params.modelId;
  const assemblyBudget = readContextEngineAssemblyBudget(
    {
      sessionId: result.sessionIdUsed,
      sessionKey: params.sessionKey,
      provider: acceptedModel.provider,
      modelId: acceptedModel.model,
    },
    assembly ?? null,
  );
  const promptCache = result.promptCache ? { promptCache: result.promptCache } : {};
  const reportedContextTokens =
    result.contextTokensSource === "runtime" || result.contextTokensSource === "runtime-configured"
      ? result.contextTokens
      : undefined;
  const verifiedModelContextWindow = resolveVerifiedModelContextWindow(params.contextWindowInfo);
  if (result.runtimeModelSelection && (nativeSession || !sameModel)) {
    const modelContextWindow =
      reportedContextTokens ?? (sameModel ? verifiedModelContextWindow : undefined);
    return {
      provider: acceptedModel.provider,
      modelId: acceptedModel.model,
      ...(modelContextWindow === undefined ? {} : { modelContextWindow }),
      ...(assemblyBudget === undefined && reportedContextTokens === undefined
        ? {}
        : { tokenBudget: assemblyBudget ?? reportedContextTokens }),
      ...promptCache,
    };
  }
  const fallbackModelContextWindow = verifiedModelContextWindow ?? params.modelContextWindow;
  return {
    provider: params.provider,
    modelId: params.modelId,
    modelContextWindow:
      result.runtimeModelSelection || params.contextTokenBudget === undefined
        ? (reportedContextTokens ?? fallbackModelContextWindow)
        : fallbackModelContextWindow,
    tokenBudget:
      assemblyBudget ??
      params.contextTokenBudget ??
      reportedContextTokens ??
      params.authoredContextTokenCap,
    ...promptCache,
  };
}
