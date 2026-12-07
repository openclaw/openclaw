import { expect, it } from "vitest";
import { FailoverError } from "../../agents/failover-error.js";
import {
  createMinimalRunAgentTurnParams,
  getExecuteAgentTurnForTest,
  initialFallbackAttemptOptions,
  runFallbackCandidate,
  setupAgentRunnerExecutionTestState,
  type FallbackRunnerParams,
} from "./agent-runner-execution.test-support.js";

// Account-specific failover: the fallback runner hands the candidate's named account to the
// attempt (proven end to end in src/agents/model-fallback.chain-entries.test.ts). The chat
// attempt path must then run the candidate as that account instead of keeping the original
// run's auth selection.
const state = await setupAgentRunnerExecutionTestState();

const authFailure = (provider: string, model: string) =>
  new FailoverError("account failed", { reason: "auth", provider, model });

it("pins a fallback candidate's named account on the embedded chat attempt", async () => {
  state.runWithModelFallbackMock.mockImplementation((params: FallbackRunnerParams) =>
    runFallbackCandidate(params, "anthropic", "claude-opus-5-5", {
      ...initialFallbackAttemptOptions(params),
      authProfileId: "anthropic:work",
    }),
  );
  const seen: Array<{ authProfileId?: string; authProfileIdSource?: string }> = [];
  state.runEmbeddedAgentMock.mockImplementation(
    async (params: { authProfileId?: string; authProfileIdSource?: string }) => {
      seen.push({
        authProfileId: params.authProfileId,
        authProfileIdSource: params.authProfileIdSource,
      });
      throw authFailure("anthropic", "claude-opus-5-5");
    },
  );

  const executeAgentTurn = await getExecuteAgentTurnForTest();
  await executeAgentTurn(createMinimalRunAgentTurnParams());

  expect(seen).toEqual([{ authProfileId: "anthropic:work", authProfileIdSource: "user" }]);
});

it("keeps the run's own account when the candidate names none", async () => {
  state.runWithModelFallbackMock.mockImplementation((params: FallbackRunnerParams) =>
    runFallbackCandidate(params, "anthropic", "claude-opus-5-5"),
  );
  const seen: Array<string | undefined> = [];
  state.runEmbeddedAgentMock.mockImplementation(async (params: { authProfileId?: string }) => {
    seen.push(params.authProfileId);
    throw authFailure("anthropic", "claude-opus-5-5");
  });

  const executeAgentTurn = await getExecuteAgentTurnForTest();
  await executeAgentTurn(createMinimalRunAgentTurnParams());

  expect(seen).toEqual([undefined]);
});
