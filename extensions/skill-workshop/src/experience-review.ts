import { randomUUID } from "node:crypto";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { isIncognitoSessionKey } from "openclaw/plugin-sdk/routing";
import {
  listWorkshopChanges,
  runWithWorkshopTrace,
} from "openclaw/plugin-sdk/skill-workshop-host-runtime";
import { resolveSkillWorkshopConfig } from "./config.js";
import { buildSkillExperienceReviewPrompt } from "./experience-review-prompt.js";
import type { ExperienceReviewCandidate } from "./experience-review-scheduler.js";
import { postWorkshopChangeNotice, postWorkshopProposalNotice } from "./review-outcome.js";
import { workshopReviewRunId } from "./review-undo.js";
import { getWorkshopRuntime, readWorkshopRuntimeConfig } from "./runtime.js";

const REVIEW_TOOLS = ["skill_workshop"] as const;
const LEARNING_MODE_POLL_MS = 1_000;
const MAX_EXPERIENCE_REVIEW_TIMEOUT_MS = 10 * 60 * 1_000;

function learningTurnedOff(): Error {
  return Object.assign(new Error("Skill Workshop was turned off during review."), {
    name: "AbortError",
  });
}

export async function runSkillExperienceReview(
  candidate: ExperienceReviewCandidate,
  options: { abortSignal?: AbortSignal } = {},
): Promise<void> {
  const { source } = candidate;
  const config: OpenClawConfig = readWorkshopRuntimeConfig();
  if (
    isIncognitoSessionKey(source.sessionKey) ||
    resolveSkillWorkshopConfig(config).autonomous.mode === "off"
  ) {
    return;
  }
  const runtime = getWorkshopRuntime();
  const current = await runtime.system.captureSessionGeneration({
    agentId: source.agentId,
    sessionKey: source.sessionKey,
  });
  if (!current || current.sessionId !== source.sessionId) {
    return;
  }
  const runId = workshopReviewRunId(randomUUID());
  const learningOff = new AbortController();
  const pollLearningMode = setInterval(() => {
    if (resolveSkillWorkshopConfig(readWorkshopRuntimeConfig()).autonomous.mode === "off") {
      learningOff.abort(learningTurnedOff());
    }
  }, LEARNING_MODE_POLL_MS);
  pollLearningMode.unref?.();
  const signal = options.abortSignal
    ? AbortSignal.any([options.abortSignal, learningOff.signal])
    : learningOff.signal;
  const review = () =>
    runtime.subagent.runForkedTurn({
      sessionKey: source.sessionKey,
      readOnly: candidate.readOnly,
      through: { sessionId: source.sessionId, entryId: source.entryId },
      prompt: buildSkillExperienceReviewPrompt({
        ...candidate,
        propose: resolveSkillWorkshopConfig(config).autonomous.mode === "propose",
      }),
      tools: REVIEW_TOOLS,
      runId,
      timeoutMs: Math.min(
        runtime.agent.resolveAgentTimeoutMs({ cfg: config }),
        MAX_EXPERIENCE_REVIEW_TIMEOUT_MS,
      ),
      signal,
      onSettled: async (outcome) => {
        const reviewFailure: unknown = outcome.ok ? undefined : outcome.error;
        let cleanupFailure: unknown;
        try {
          const changes = await listWorkshopChanges(source.agentId, { runId });
          if (outcome.source) {
            await postWorkshopChangeNotice({
              config: readWorkshopRuntimeConfig(),
              generation: { ...current, ...outcome.source },
              runId,
              changes,
            });
            if ((candidate.readOnly || outcome.readOnly) && outcome.ok) {
              await postWorkshopProposalNotice({
                generation: { ...current, ...outcome.source },
                runId,
                text: outcome.text,
              });
            }
          }
        } catch (error) {
          cleanupFailure = error;
        }
        if (cleanupFailure !== undefined) {
          throw reviewFailure === undefined
            ? new AggregateError([cleanupFailure], "Skill experience review cleanup failed")
            : new AggregateError(
                [reviewFailure, cleanupFailure],
                "Skill experience review and its cleanup failed",
              );
        }
        if (!outcome.ok) {
          signal.throwIfAborted();
          if (outcome.cancelled) {
            const reason = new Error(formatErrorMessage(outcome.error), { cause: outcome.error });
            reason.name = "AbortError";
            throw reason;
          }
          throw outcome.error instanceof Error
            ? outcome.error
            : new Error(formatErrorMessage(outcome.error));
        }
      },
    });
  try {
    await runWithWorkshopTrace(
      config,
      "skill-workshop-review",
      review,
      (result) => result.status === "refused",
    );
  } finally {
    clearInterval(pollLearningMode);
  }
}
