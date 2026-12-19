import "vitest";

type CodexHistoryFallbackRuntime = {
  buildExternalRunFailureReply: (
    ...args: Parameters<
      typeof import("../../src/auto-reply/reply/agent-runner-failure-reply.js").buildExternalRunFailureReply
    >
  ) => Promise<
    ReturnType<
      typeof import("../../src/auto-reply/reply/agent-runner-failure-reply.js").buildExternalRunFailureReply
    >
  >;
  runWithModelFallback: typeof import("../../src/agents/model-fallback-runner.js").runWithModelFallback;
};

export type CodexAttemptRuntime = {
  readWorkerPools: typeof import("../../src/infra/worker-cpu.js").getTrackedWorkerPoolSnapshot;
  start: () => Promise<void>;
  stop: () => Promise<void>;
};

declare module "vitest" {
  export interface TestContext {
    codexAttemptRuntime?: CodexAttemptRuntime;
    codexHistoryFallback?: CodexHistoryFallbackRuntime;
  }
}
