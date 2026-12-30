import {
  createRunEntryCandidatePlanner,
  resolveRunEntryCandidateRoute,
  type RunEntryCandidatePlan,
  type RunEntryCandidateRoute,
} from "../../agents/embedded-agent-runner/run-entry-runtime.js";
import type { runEmbeddedAgentEntry } from "../../agents/embedded-agent-runner/run-entry.js";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";

type TestFallbackResult = {
  outcome?: "completed" | "exhausted";
  result: EmbeddedAgentRunResult;
  provider: string;
  model: string;
  attempts: unknown[];
};

type TestFallbackRunner = (params: {
  provider: string;
  model: string;
  runCandidate: (provider: string, model: string) => Promise<EmbeddedAgentRunResult>;
}) => Promise<TestFallbackResult>;

type RunEntryParams = Parameters<typeof runEmbeddedAgentEntry<EmbeddedAgentRunResult>>[0];

type TestRunEntryParams = Pick<
  RunEntryParams,
  "selection" | "thinking" | "identity" | "harness"
> & {
  onAcceptedTerminal?: () => void | (() => void) | Promise<void | (() => void)>;
  runCandidate: (
    provider: string,
    model: string,
    options: {
      agentHarnessRuntimeOverride: string | undefined;
      route: RunEntryCandidateRoute;
      plan: RunEntryCandidatePlan;
      isFallbackRetry: boolean;
      modelRoutingProvenance: {
        requestedProvider: string;
        requestedModel: string;
        stage: "initial";
      };
      contextEngineLogicalTurnLease: object;
      onContextEngineTurnCandidate: () => void;
    },
  ) => Promise<EmbeddedAgentRunResult>;
};

const testDatabase = {
  db: { isOpen: true },
  agentId: "main",
  path: "/tmp/openclaw-agent-runner-test.sqlite",
};

export function createCurrentTestDatabaseEntry<T>(entry: T) {
  return {
    entry,
    databaseClaim: {
      database: testDatabase,
      identity: "agent-runner-test-database",
      isCurrent: () => true,
      assertCurrent: () => {},
      release: () => {},
    },
  };
}

export function isContinuationChainPatch(patch: object | null): boolean {
  return Boolean(
    patch &&
    [
      "continuationChainCount",
      "continuationChainStartedAt",
      "continuationChainTokens",
      "continuationChainId",
    ].some((key) => Object.hasOwn(patch, key)),
  );
}

export function createSuccessfulEmbeddedAgentEntryMock(
  getRunWithModelFallback: () => TestFallbackRunner,
) {
  return async (params: TestRunEntryParams) => {
    const { provider, model } = params.selection;
    // Candidates get the real entry's plan and route, as upstream's run-entry planner builds them.
    const planCandidate = createRunEntryCandidatePlanner({
      cfg: params.selection.cfg,
      requested: params.selection,
      agentId: params.identity.agentId,
      sessionKey: params.harness.sessionKey,
      sessionEntry: params.selection.sessionEntry,
      thinking: params.thinking,
    });
    const fallback = await getRunWithModelFallback()({
      provider,
      model,
      runCandidate: async (nextProvider, nextModel) => {
        const agentHarnessRuntimeOverride = params.harness.resolveRuntimeOverride(
          nextProvider,
          nextModel,
        );
        return params.runCandidate(nextProvider, nextModel, {
          agentHarnessRuntimeOverride,
          route: resolveRunEntryCandidateRoute({
            config: params.selection.cfg,
            provider: nextProvider,
            model: nextModel,
            agentId: params.identity.agentId,
            sessionRuntimeOverride: agentHarnessRuntimeOverride,
            pinnedHarnessId: params.selection.pinnedHarnessId,
          }),
          plan: await planCandidate(nextProvider, nextModel, agentHarnessRuntimeOverride),
          isFallbackRetry: false,
          modelRoutingProvenance: {
            requestedProvider: provider,
            requestedModel: model,
            stage: "initial",
          },
          contextEngineLogicalTurnLease: {},
          onContextEngineTurnCandidate: () => {},
        });
      },
    });
    const releaseAcceptedTerminalWork = await params.onAcceptedTerminal?.();
    try {
      return {
        ...fallback,
        outcome: "completed" as const,
        terminal: {
          outcome: { reason: "completed" as const, status: "ok" as const },
          metadata: {},
        },
        settleSessionOverride: async () => {},
      };
    } finally {
      releaseAcceptedTerminalWork?.();
    }
  };
}
