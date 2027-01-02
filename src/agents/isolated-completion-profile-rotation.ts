import type { AssistantMessage, Model } from "../llm/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { markAuthProfileFailure } from "./auth-profiles/usage.js";
import { buildAssistantFailoverSignal } from "./embedded-agent-helpers/assistant-message-failures.js";
import {
  prepareIsolatedHarnessAuth,
  type IsolatedHarnessAuth,
} from "./isolated-completion-harness-auth.js";
import type { resolveRetryableIsolatedQuotaReason } from "./isolated-completion-output.js";

const log = createSubsystemLogger("agents/isolated-completion");

export function createIsolatedProfileRotation(
  params: Parameters<typeof prepareIsolatedHarnessAuth>[0],
) {
  let auth: IsolatedHarnessAuth | undefined;
  return async (failure: {
    assistant: AssistantMessage;
    reason: NonNullable<ReturnType<typeof resolveRetryableIsolatedQuotaReason>>;
    profileId: string;
    model: Model;
  }): Promise<IsolatedHarnessAuth | undefined> => {
    const { profileId, model, reason } = failure;
    try {
      auth ??= await prepareIsolatedHarnessAuth(params);
      const attempts = auth.attempts.filter(
        (attempt) => attempt.kind === "profile" && attempt.profileId !== profileId,
      );
      if (attempts.length === 0) {
        return undefined;
      }
      await markAuthProfileFailure({
        ...buildAssistantFailoverSignal(failure.assistant),
        store: auth.store,
        profileId,
        reason,
        cfg: params.context.config,
        agentDir: params.context.agentDir,
        modelId: model.id,
      });
      return { ...auth, attempts };
    } catch (error) {
      params.assertCurrent();
      log.warn("Could not try another account after a usage limit.", { error });
      return undefined;
    }
  };
}
