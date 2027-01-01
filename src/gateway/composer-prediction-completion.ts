import { z } from "zod";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import {
  resolveIsolatedCompletionProvider,
  resolveIsolatedCompletionRoute,
} from "../agents/isolated-completion-route.js";
import { runIsolatedCompletion } from "../agents/isolated-completion.js";
import { resolveSessionModelRef } from "../agents/session-model-ref.js";
import { resolveEffectiveAgentRuntime } from "../agents/thinking-runtime.js";
import {
  prepareUtilityCompletionForAgent,
  runUtilityCompletion,
} from "../agents/utility-completion.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { safeParseJsonWithSchema } from "../utils/zod-parse.js";

const COMPOSER_PREDICTION_MAX_CHARS = 240;

const ComposerPredictionResponseSchema = z.strictObject({
  suggestion: z.string().nullable(),
});

const COMPOSER_PREDICTION_SYSTEM_PROMPT = [
  "This is an app-generated request for a suggested next user message. The user did not write this message.",
  "",
  "Your suggestion will appear in the user's empty message composer. They can accept it, edit it, or ignore it; it will not be sent automatically.",
  "",
  "Predict the single message this user is most likely to type next from the visible conversation. Use the whole conversation to understand their current intent and the latest exchange. Choose the action and specific object that best continue that intent, rather than a generally useful follow-up. Express its core naturally in the user's voice, keeping the requirements needed to retain its meaning. Choose the strongest grounded move even if several continuations are possible; uncertainty about exact wording or incidental details is not a reason to return null. Only return null when the conversation involves personal, emotional, or interpersonal matters. Or when the user has asked the model to quiz them and a prediction would reveal an answer.",
  "",
  "Set suggestion to exactly one natural user message, one line, at most 240 characters, or null. No alternatives or explanation.",
  "",
  'Return only JSON matching this schema: {"type":"object","properties":{"suggestion":{"type":["string","null"]}},"required":["suggestion"],"additionalProperties":false}.',
].join("\n");

function parseComposerPredictionResponse(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed);
  const parsed = safeParseJsonWithSchema(
    ComposerPredictionResponseSchema,
    fenced?.[1]?.trim() ?? trimmed,
  );
  const suggestion = parsed?.suggestion?.trim();
  if (
    !suggestion ||
    /[\r\n]/.test(suggestion) ||
    suggestion.length > COMPOSER_PREDICTION_MAX_CHARS
  ) {
    return null;
  }
  return suggestion;
}

export async function completeComposerPrediction(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  entry: SessionEntry;
  choice: "utility" | "conversation" | "default";
  conversation: string;
  assertCurrent: () => void;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  signal?: AbortSignal;
}): Promise<string | null> {
  const conversationModel =
    params.choice === "conversation"
      ? resolveSessionModelRef(params.cfg, params.entry, params.agentId)
      : undefined;
  const prepared = await prepareUtilityCompletionForAgent({
    cfg: params.cfg,
    agentId: params.agentId,
    useUtilityModel: params.choice === "utility" ? "required" : false,
    ...(conversationModel
      ? {
          modelRef: conversationModel.provider + "/" + conversationModel.model,
          preferredProfile: params.entry.authProfileOverride,
        }
      : {}),
  });
  params.assertCurrent();
  const requestedRuntime = conversationModel
    ? resolveEffectiveAgentRuntime({
        cfg: params.cfg,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        provider: prepared.provider,
        modelId: prepared.model,
        sessionEntry: params.entry,
        mode: "execution",
      })
    : prepared.agentHarnessRuntimeOverride;
  const workspaceDir = resolveAgentWorkspaceDir(params.cfg, params.agentId);
  const result = await runUtilityCompletion(
    {
      ...prepared,
      purpose: "composer-prediction",
      thinkLevel: "low",
      workspaceDir,
      agentHarnessRuntimeOverride: requestedRuntime,
      systemPrompt: COMPOSER_PREDICTION_SYSTEM_PROMPT,
      prompt: params.conversation,
      timeoutMs: 8_000,
      answerTokenBudget: 160,
      assertCurrent: params.assertCurrent,
      operatorAuthority: params.operatorAuthority,
      abortSignal: params.signal,
    },
    async (candidate) => {
      const { provider, runtimeOverride } = resolveIsolatedCompletionProvider({
        ...candidate,
        config: params.cfg,
      });
      const route = await resolveIsolatedCompletionRoute({
        ...candidate,
        config: params.cfg,
        agentId: params.agentId,
        agentDir: prepared.agentDir,
        provider,
        workspaceDir,
        runtimeOverride,
        explicitRuntimeOverride: candidate.agentHarnessRuntimeOverride,
      });
      candidate.assertCurrent?.();
      const runtime = route.cliOwner ?? route.selection.selectedHarnessId;
      if (runtime === "agentsapi") {
        throw new Error("The selected runtime cannot provide tool-free composer predictions.");
      }
      return await runIsolatedCompletion({
        ...candidate,
        provider,
        agentHarnessRuntimeOverride: runtime,
      });
    },
  );
  params.assertCurrent();
  return result.truncated ? null : parseComposerPredictionResponse(result.text);
}
