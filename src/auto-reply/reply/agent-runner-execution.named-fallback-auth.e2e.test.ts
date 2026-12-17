import { expect, it, onTestFinished, vi } from "vitest";
import * as runEntryRuntime from "../../agents/embedded-agent-runner/run-entry-runtime.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import {
  createFollowupRun,
  createMinimalRunAgentTurnParams,
  createRunResult,
  fallbackAttemptOptions,
  getExecuteAgentTurnForTest,
  runFallbackCandidate,
  setupAgentRunnerExecutionTestState,
  useProductionEmbeddedRunExecutionParamsForTest,
  type FallbackRunnerParams,
} from "./agent-runner-execution.test-support.js";

const state = await setupAgentRunnerExecutionTestState();
const provider = "reply-account-fixture";
const otherProvider = "reply-origin-fixture";
const accountA = `${provider}:a`;
const accountB = `${provider}:b`;

it.each([
  { source: "auto", primary: provider, selected: accountA, expected: accountB },
  { source: "user", primary: provider, selected: accountA, expected: accountA },
  {
    source: "user",
    primary: otherProvider,
    selected: `${otherProvider}:a`,
    expected: accountB,
  },
] as const)(
  "dispatches a named backup after a $source account from $primary without changing the session",
  async ({ source, primary, selected, expected }) => {
    await useProductionEmbeddedRunExecutionParamsForTest();
    const followup = createFollowupRun({
      provider: primary,
      model: "primary",
      authProfileId: selected,
      authProfileIdSource: source,
      thinkingCatalog: [primary, provider].flatMap((candidate) =>
        ["primary", "backup"].map((id) => ({
          provider: candidate,
          id,
          name: id,
          input: ["text" as const],
        })),
      ),
    });
    followup.run.config = {
      agents: {
        defaults: {
          model: { primary: `${primary}/primary`, fallbacks: [`${provider}/backup@${accountB}`] },
        },
      },
      models: {
        providers: Object.fromEntries(
          [provider, otherProvider].map((id) => [
            id,
            {
              api: "openai-completions",
              baseUrl: "https://reply-account-fixture.invalid/v1",
              models: ["primary", "backup"].map((model) => ({
                id: model,
                name: model,
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 16000,
                maxTokens: 1000,
              })),
            },
          ]),
        ),
      },
      auth: { order: { [provider]: [accountA, accountB] } },
    };
    const entry: SessionEntry = {
      sessionId: followup.run.sessionId,
      updatedAt: 1,
      authProfileOverride: selected,
      authProfileOverrideSource: source,
    };
    const originalEntry = structuredClone(entry);
    const route = vi.spyOn(runEntryRuntime, "resolveRunEntryCandidateRoute");
    onTestFinished(() => route.mockRestore());
    state.runWithModelFallbackMock.mockImplementationOnce((params: FallbackRunnerParams) =>
      runFallbackCandidate(params, provider, "backup", {
        ...fallbackAttemptOptions(params, "model_not_found"),
        configuredFallbackProfileId: accountB,
      }),
    );
    state.runEmbeddedAgentMock.mockResolvedValueOnce(createRunResult());
    const execute = await getExecuteAgentTurnForTest();
    const result = await execute({
      ...createMinimalRunAgentTurnParams({
        followupRun: followup,
        sessionCtx: { Provider: "webchat", Surface: "webchat", MessageSid: "synthetic-message" },
      }),
      getActiveSessionEntry: () => entry,
    });
    expect(result.kind).toBe("success");
    expect(state.runEmbeddedAgentMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        provider,
        model: "backup",
        authProfileId: expected,
        authProfileIdSource: "user",
      }),
    );
    expect(route).toHaveBeenCalledWith(
      expect.objectContaining({ provider, model: "backup", authProfileId: expected }),
    );
    expect(entry).toEqual(originalEntry);
    expect(followup.run.authProfileId).toBe(selected);
    expect(followup.run.authProfileIdSource).toBe(source);
  },
);
