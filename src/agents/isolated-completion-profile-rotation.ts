import type { AssistantMessage, Model } from "../llm/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { settlesWithin } from "../shared/settle-within.js";
import { markAuthProfileFailure } from "./auth-profiles/usage.js";
import {
  buildAssistantFailoverSignal,
  classifyAssistantFailoverReason,
} from "./embedded-agent-helpers/assistant-message-failures.js";
import { resolveAuthProfileFailureReason } from "./embedded-agent-runner/run/auth-profile-failure-policy.js";
import {
  prepareIsolatedHarnessAuth,
  type IsolatedHarnessAuth,
} from "./isolated-completion-harness-auth.js";

const log = createSubsystemLogger("agents/isolated-completion");
const FAILURE_SAVE_WAIT_MS = 500;

export function createIsolatedProfileRotation(
  params: Parameters<typeof prepareIsolatedHarnessAuth>[0],
) {
  let auth: IsolatedHarnessAuth | undefined;
  return async (failure: {
    assistant: AssistantMessage;
    profileId: string;
    model: Model;
  }): Promise<IsolatedHarnessAuth | undefined> => {
    const { assistant, profileId, model } = failure;
    const failoverReason = classifyAssistantFailoverReason(assistant);
    if (!resolveAuthProfileFailureReason({ failoverReason, providerStarted: true })) {
      return undefined;
    }
    try {
      auth ??= await prepareIsolatedHarnessAuth(params);
    } catch (error) {
      params.assertCurrent();
      log.warn("Could not look up other accounts after a provider failure.", { error });
      return undefined;
    }
    const reason = resolveAuthProfileFailureReason({ failoverReason });
    if (reason) {
      const saved = markAuthProfileFailure({
        ...buildAssistantFailoverSignal(assistant),
        store: auth.store,
        profileId,
        reason,
        cfg: params.context.config,
        agentDir: params.context.agentDir,
        modelId: model.id,
      }).catch((error: unknown) => {
        log.warn("Could not save an account's provider failure.", { error });
      });
      await settlesWithin(saved, FAILURE_SAVE_WAIT_MS);
    }
    return {
      ...auth,
      attempts: auth.attempts.filter(
        (attempt) => attempt.kind === "profile" && attempt.profileId !== profileId,
      ),
    };
  };
}
