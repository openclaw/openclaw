import { resolveUsageTotalTokens, type NormalizedUsage } from "../../agents/usage.js";
import type { CronFailureNotificationDetail, CronRunErrorClassification } from "../types.js";
import type { CronCompletedPromptRun } from "./run.types.js";

export class CronTokenBudgetReachedError extends Error {
  override name = "CronTokenBudgetReachedError";
  readonly errorClassification: CronRunErrorClassification = {
    kind: "permanent",
    recovery: "occurrence",
  };

  readonly failureNotificationDetail: CronFailureNotificationDetail;

  constructor(
    readonly tokenBudget: number,
    observedTokens: number,
  ) {
    super(
      `This run used at least ${observedTokens.toLocaleString("en-US")} tokens and reached its token budget of ${tokenBudget.toLocaleString("en-US")}, so OpenClaw stopped it. To let it do more, raise the budget in this automation’s Advanced settings.`,
    );
    this.failureNotificationDetail = { kind: "token-budget", tokenBudget };
  }
}

export type CronRunTokenBudget = ReturnType<typeof createCronRunTokenBudget>;

export function createCronRunTokenBudget(params: {
  tokenBudget: number | undefined;
  stop: (error: CronTokenBudgetReachedError) => void;
}) {
  const { tokenBudget, stop } = params;
  if (!tokenBudget) {
    return undefined;
  }
  let liveTokens = 0;
  let liveTokensAtSettle = 0;
  let settledPrompts = 0;
  let settledTokens = 0;
  const observedTokens = () => settledTokens + liveTokens - liveTokensAtSettle;
  const noteStepStarted = () => {
    const observed = observedTokens();
    if (observed >= tokenBudget) {
      stop(new CronTokenBudgetReachedError(tokenBudget, observed));
    }
  };
  return {
    noteAgentEvent(event: { stream: string; data?: Record<string, unknown> }) {
      const totalTokens = event.stream === "usage" ? event.data?.totalTokens : undefined;
      if (typeof totalTokens === "number" && Number.isFinite(totalTokens)) {
        liveTokens = Math.max(liveTokens, totalTokens);
      }
    },
    notePromptsCompleted(runs: readonly CronCompletedPromptRun[]) {
      const reportedTokens = runs.slice(settledPrompts).reduce((sum, { runResult }) => {
        const agentMeta = runResult.meta?.agentMeta;
        const cli = runResult.meta?.executionTrace?.runner === "cli";
        const usage = cli ? (agentMeta?.diagnosticUsage ?? agentMeta?.usage) : agentMeta?.usage;
        return usage && (cli || usage.usageReport?.state !== "unavailable")
          ? sum + resolveUsageTotalTokens(usage)
          : sum;
      }, 0);
      settledTokens += Math.max(reportedTokens, liveTokens - liveTokensAtSettle);
      settledPrompts = runs.length;
      liveTokensAtSettle = liveTokens;
    },
    noteFailedCandidate(usage: NormalizedUsage | undefined) {
      if (usage) {
        settledTokens += resolveUsageTotalTokens(usage);
      }
    },
    noteCandidateStarted() {
      settledTokens += liveTokens - liveTokensAtSettle;
      liveTokensAtSettle = liveTokens;
      noteStepStarted();
    },
    noteStepStarted,
  };
}
