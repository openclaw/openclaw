import type { CompleteSimpleFn, StreamFn, Usage } from "@openclaw/llm-core";

/** Runtime functions injected by host packages so agent-core stays provider-agnostic. */
export interface AgentCoreRuntimeDeps {
  /** Streaming completion implementation used for normal agent turns. */
  streamSimple: StreamFn;
  /** Non-streaming completion implementation used by summarization helpers. */
  completeSimple: CompleteSimpleFn;
  /** Keep host stream ownership through iteration and decorated terminal work. */
  runStream?: <T>(stream: ReturnType<StreamFn>, consume: () => T) => T;
  /** Local host failures must propagate without synthesizing a provider response. */
  isLocalError?: (error: unknown) => boolean;
}

/** Runtime dependency subset required by streaming agent loops. */
export type AgentCoreStreamRuntimeDeps = Pick<
  AgentCoreRuntimeDeps,
  "streamSimple" | "runStream" | "isLocalError"
>;
/** Runtime dependency subset required by summarization helpers. */
export type AgentCoreCompletionRuntimeDeps = Pick<
  AgentCoreRuntimeDeps,
  "completeSimple" | "runStream"
> & {
  /** Internal host sink for usage from auxiliary model completions. */
  internalUsageSink?: (usage: Usage) => void;
  /** Internal cold-summary sizing for the serving window and measured input density. */
  internalSummaryInputBudget?: { contextWindow?: number; inputScale: number };
};

function missingRuntimeDep(name: keyof AgentCoreRuntimeDeps): Error {
  return new Error(
    `@openclaw/agent-core runtime dependency "${name}" is not configured. Pass an AgentCoreRuntimeDeps instance or a streamFn explicitly.`,
  );
}

/** Resolve the stream function, preferring an explicit override over injected runtime deps. */
export function resolveAgentCoreStreamFn(
  runtime: AgentCoreStreamRuntimeDeps | undefined,
  streamFn?: StreamFn,
): StreamFn {
  if (streamFn) {
    return streamFn;
  }
  if (runtime?.streamSimple) {
    return runtime.streamSimple;
  }
  throw missingRuntimeDep("streamSimple");
}

/** Standalone runtimes consume directly; hosts may retain their exact stream owner. */
export function runAgentCoreStream<T>(
  stream: ReturnType<StreamFn>,
  consume: () => T,
  runtime?: Pick<AgentCoreRuntimeDeps, "runStream">,
): T {
  return runtime?.runStream ? runtime.runStream(stream, consume) : consume();
}

/** Drain a host-decorated stream before reading its final assistant message. */
export async function consumeAgentCoreStream(
  stream: ReturnType<StreamFn>,
  runtime?: Pick<AgentCoreRuntimeDeps, "runStream">,
) {
  return await runAgentCoreStream(
    stream,
    async () => {
      const response = await stream;
      for await (const _ of response) {
        // drain
      }
      return response.result();
    },
    runtime,
  );
}

/** Resolve the completion function used by non-streaming helper flows. */
export function resolveAgentCoreCompleteFn(
  runtime: AgentCoreCompletionRuntimeDeps | undefined,
): CompleteSimpleFn {
  if (runtime?.completeSimple) {
    return runtime.completeSimple;
  }
  throw missingRuntimeDep("completeSimple");
}
