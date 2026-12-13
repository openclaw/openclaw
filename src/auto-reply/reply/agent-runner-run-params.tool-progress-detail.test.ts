import { describe, expect, it } from "vitest";
import {
  createOperationalRunInstanceRef,
  prepareAgentRunAdmission,
} from "../../agents/admitted-run-context.js";
import { createDeferredEmbeddedRunLifecycleManager } from "../../agents/embedded-agent-runner/run/deferred-lifecycle-owner.js";
import { prepareModelRunCapabilities } from "../../agents/model-catalog-lookup.js";
import { resolveBuiltInModelProfile } from "../../agents/model-profiles/built-in.js";
import type { AgentFallbackCandidateCommonParams } from "./agent-runner-fallback-cycle.types.js";
import { createAgentTurnPresentation } from "./agent-runner-presentation.js";
import { buildFallbackCandidateTurnParams } from "./agent-runner-run-params.js";
import { createAgentTurnTimingTracker } from "./agent-runner-turn-timing.js";
import { createReplyMediaContext } from "./reply-media-paths.js";

const runId = "tool-progress-detail-run";

function buildTurn(toolProgressDetail: "explain" | "raw" | undefined) {
  return {
    toolProgressDetail,
    commandBody: "print greeting",
    followupRun: {
      run: {
        config: {},
        provider: "claude-cli",
        model: "claude-opus-4-8",
        agentId: "main",
        agentDir: "/tmp/openclaw-agent",
        workspaceDir: "/tmp/openclaw-workspace",
        sessionId: "tool-progress-detail-session",
        sessionFile: "/tmp/openclaw-session.jsonl",
        timeoutMs: 60_000,
        blockReplyBreak: "text_end",
      },
      media: undefined,
    },
  };
}

function buildParams(
  toolProgressDetail: "explain" | "raw" | undefined,
): AgentFallbackCandidateCommonParams {
  const turn = buildTurn(toolProgressDetail);
  const preparedModelProfile = resolveBuiltInModelProfile({
    runtime: "embedded",
    task: "chat",
    providerId: "claude-cli",
    canonicalModelId: "claude-opus-4-8",
    wireModelId: "claude-opus-4-8",
  });
  return {
    turn,
    runtimeConfig: {},
    runId,
    currentTurnImages: { images: [] },
    preparedRunAdmission: prepareAgentRunAdmission({
      cfg: {},
      operationalRunInstance: createOperationalRunInstanceRef(runId),
      facts: {
        runId,
        agentId: "main",
        ingress: { kind: "system", boundary: "tool-progress-detail-test", state: "present" },
      },
    }),
    presentation: createAgentTurnPresentation({
      turn,
      replyMediaContext: createReplyMediaContext({ mediaNormalizationOwner: "gateway" }),
      directBlockDeliveries: [],
    }),
    timing: createAgentTurnTimingTracker(),
    candidateRun: turn.followupRun.run,
    provider: "claude-cli",
    model: "claude-opus-4-8",
    preparedModelProfile: { modelProfile: preparedModelProfile, policy: undefined },
    candidateFastMode: { fastMode: false, fastModeAutoOnSeconds: undefined },
    runLane: "interactive",
    suppressQueuedUserPersistenceForCandidate: false,
    userTurnTranscriptRecorder: undefined,
    notifyUserMessagePersisted: () => {},
    fastModeStartedAtMs: 0,
    fastModeAutoProgressState: { offAnnounced: false, resetAnnounced: false },
    bootstrapContextRunKind: "none",
    bootstrapPromptWarningSignaturesSeen: [],
    signalExecutionPhaseForTyping: () => {},
    prepareAgentRunStart: () => {},
    notifyAgentRunStart: () => {},
    notifyScheduledExecutionStarted: async () => {},
    preserveProgressCallbackStartOrder: false,
    onLifecycleBackstop: () => {},
    deferredLifecycle: createDeferredEmbeddedRunLifecycleManager({
      runId,
      agentId: "main",
      sessionId: "tool-progress-detail-session",
      sessionFile: "/tmp/openclaw-session.jsonl",
    }),
    agentHarnessRuntimeOverride: undefined,
    route: { kind: "cli", backend: "claude-cli" },
    plan: {
      runtime: "claude-cli",
      thinkLevel: "off",
      requestedThinkLevel: "off",
      thinkingExplicit: false,
      preparedModelProfile: { modelProfile: preparedModelProfile, policy: undefined },
      ...prepareModelRunCapabilities([undefined, []], ["claude-cli", "claude-opus-4-8", "openai"]),
    },
    assistantErrorTranscript: undefined,
    classifyResult: undefined,
    isFallbackRetry: false,
    modelRoutingProvenance: undefined,
  };
}

describe("reply-path tool progress detail", () => {
  it("forwards the agent detail mode to the fallback candidate run", () => {
    expect(buildFallbackCandidateTurnParams(buildParams("raw"))).toMatchObject({
      toolProgressDetail: "raw",
    });
  });

  it("keeps an unset detail mode unset so the runner default applies", () => {
    expect(buildFallbackCandidateTurnParams(buildParams(undefined)).toolProgressDetail).toBe(
      undefined,
    );
  });
});
