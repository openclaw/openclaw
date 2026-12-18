import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { captureMemoryAgentReadTarget } from "./memory-agent-database.js";
import type { Quotations } from "./memory-forget-content.js";
import type { ForgetIndexPlan, ForgetIndexReadInput } from "./memory-forget-index-task.js";

const loadMemoryCpuWorkerRuntime = createLazyRuntimeModule(
  () => import("./memory/manager-cpu-worker-runtime.js"),
);

export async function planMemoryIndex(
  params: {
    changedPaths: ReadonlySet<string>;
    removedPaths: ReadonlySet<string>;
    sessionIds: ReadonlySet<string>;
    excludedSessionIds: ReadonlySet<string>;
    entryKeys: ReadonlySet<string>;
    corpusSnippets: ReadonlySet<string>;
    quotations: Quotations;
  },
  options: Parameters<typeof captureMemoryAgentReadTarget>[0],
): Promise<ForgetIndexPlan> {
  const request: ForgetIndexReadInput = {
    kind: "forget-index-plan",
    ...captureMemoryAgentReadTarget(options),
    changedPaths: [...params.changedPaths],
    removedPaths: [...params.removedPaths],
    sessionIds: [...params.sessionIds],
    excludedSessionIds: [...params.excludedSessionIds],
    entryKeys: [...params.entryKeys],
    corpusSnippets: [...params.corpusSnippets],
    quotations: Array.from(params.quotations, ([length, hashes]) => [length, [...hashes]] as const),
  };
  const { runMemoryForgetIndexPlan } = await loadMemoryCpuWorkerRuntime();
  return runMemoryForgetIndexPlan(request);
}
