import type { CompleteSimpleFn, StreamFn, Usage } from "@openclaw/llm-core";

export interface AgentCoreRuntimeDeps {
  streamSimple: StreamFn;
  completeSimple: CompleteSimpleFn;
  runStream?: <T>(stream: ReturnType<StreamFn>, consume: () => T) => T;
  isLocalError?: (error: unknown) => boolean;
  logToolError?: (message: string) => void;
}

export type AgentCoreStreamRuntimeDeps = Pick<
  AgentCoreRuntimeDeps,
  "streamSimple" | "runStream" | "isLocalError" | "logToolError"
>;
export type AgentCoreCompletionRuntimeDeps = Pick<
  AgentCoreRuntimeDeps,
  "completeSimple" | "runStream"
> & {
  internalUsageSink?: (usage: Usage) => void;
};

function missingRuntimeDep(name: keyof AgentCoreRuntimeDeps): Error {
  return new Error(
    `@openclaw/agent-core runtime dependency "${name}" is not configured. Pass an AgentCoreRuntimeDeps instance or a streamFn explicitly.`,
  );
}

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

export function runAgentCoreStream<T>(
  stream: ReturnType<StreamFn>,
  consume: () => T,
  runtime?: Pick<AgentCoreRuntimeDeps, "runStream">,
): T {
  return runtime?.runStream ? runtime.runStream(stream, consume) : consume();
}

export async function consumeAgentCoreStream(
  stream: ReturnType<StreamFn>,
  runtime?: Pick<AgentCoreRuntimeDeps, "runStream">,
  onEvent?: () => void,
) {
  return await runAgentCoreStream(
    stream,
    async () => {
      const response = await stream;
      for await (const _ of response) {
        onEvent?.();
      }
      return response.result();
    },
    runtime,
  );
}

export function resolveAgentCoreCompleteFn(
  runtime: AgentCoreCompletionRuntimeDeps | undefined,
): CompleteSimpleFn {
  if (runtime?.completeSimple) {
    return runtime.completeSimple;
  }
  throw missingRuntimeDep("completeSimple");
}
