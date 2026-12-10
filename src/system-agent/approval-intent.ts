import { extractEmbeddedAssistantText } from "../agents/embedded-agent-utils.js";
import {
  acquireSimpleCompletionModelForAgent,
  completeWithPreparedSimpleCompletionModel,
} from "../agents/simple-completion-runtime.js";
import { AsyncWorkScope, captureAsyncWorkTracker } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  classifySystemAgentApprovalText,
  type SystemAgentApprovalIntent,
} from "./operator-approval.js";
import {
  resolveSystemAgentVerifiedInferenceRoute,
  type SystemAgentVerifiedInferenceBinding,
} from "./verified-inference.js";

/**
 * Approval detection for pending mutations. The host — not the conversation
 * model — decides whether a turn is armed, so the agent loop can never
 * self-approve (see system-agent-tool.ts). Users approve in their own words:
 * unambiguous replies resolve instantly from a closed list, everything else is
 * judged by isolated model calls: the user's message must establish consent
 * without proposal text, then the exact current description can narrow that
 * consent. Neither call sees conversation or tool output. When no completion
 * model is usable the closed list is the whole decision — "other" (the safe
 * default) keeps the proposal pending and the conversation re-asks.
 */
export type SystemAgentApprovalClassifier = (params: {
  message: string;
  /** Human-readable proposal description when the host knows it. */
  proposal?: string;
  /** Exact execution owner that completed the live OpenClaw inference gate. */
  verifiedInference: SystemAgentVerifiedInferenceBinding;
}) => Promise<SystemAgentApprovalIntent>;

const APPROVAL_INTENT_TIMEOUT_MS = 10_000;
const APPROVAL_INTENT_MAX_TOKENS = 8;

const APPROVAL_INTENT_SYSTEM_PROMPT = [
  "You classify one chat message from a user who was just asked to approve a pending configuration change.",
  "Reply with exactly one word:",
  "approve — the message clearly consents to applying the pending change now.",
  "decline — the message clearly rejects or postpones the pending change.",
  "other — anything else: questions, new requests, partial or conditional agreement, or unclear intent.",
  "Only classify consent for the pending change itself. A message asking to change the proposal is not approval.",
].join("\n");

/**
 * Judge whether a message approves the pending proposal. Closed-list answers
 * short-circuit so a literal "yes" cannot be reinterpreted by the conversation
 * model; ambiguous messages go to a separate configured completion call.
 * CLI-harness routes do not spawn a second harness for that check, so their
 * ambiguous replies stay "other" and the conversation asks for a clear yes.
 */
export async function classifySystemAgentApprovalIntent(params: {
  message: string;
  proposal?: string;
  verifiedInference: SystemAgentVerifiedInferenceBinding;
}): Promise<SystemAgentApprovalIntent> {
  const textIntent = classifySystemAgentApprovalText(params.message);
  if (textIntent !== "other") {
    return textIntent;
  }
  try {
    const route = await resolveSystemAgentVerifiedInferenceRoute(params.verifiedInference);
    // Direct completions would bypass CLI and plugin-harness execution
    // ownership. Those routes require an exact closed-list approval instead.
    if (!route || route.runner !== "embedded" || route.agentHarnessRuntimeOverride !== "openclaw") {
      return "other";
    }
    const modelRef = route.authProfileId
      ? `${route.modelLabel}@${route.authProfileId}`
      : route.modelLabel;
    const callerResult = createDeferredCore<SystemAgentApprovalIntent>();
    const trackOwner = captureAsyncWorkTracker();
    // Reporting a verdict does not settle response callbacks or cancellation work.
    void trackOwner(async () => {
      const prepared = await acquireSimpleCompletionModelForAgent({
        cfg: route.runConfig,
        agentId: route.agentId,
        agentDir: route.agentDir,
        modelRef,
        ...(route.authProfileId ? { preferredProfile: route.authProfileId } : {}),
        allowMissingApiKeyModes: ["aws-sdk"],
        bindAuthOwner: true,
      });
      if ("error" in prepared) {
        callerResult.resolve("other");
        return;
      }
      const work = new AsyncWorkScope();
      try {
        callerResult.resolve(
          await work.track(async () => {
            const preparedProvider =
              prepared.selection.runtimeProvider ?? prepared.selection.provider;
            if (
              preparedProvider !== route.provider ||
              prepared.selection.modelId !== route.model ||
              prepared.selection.agentDir !== route.agentDir ||
              prepared.selection.profileId !== route.authProfileId ||
              prepared.auth.profileId !== route.authProfileId ||
              !params.verifiedInference.auth.authFingerprint ||
              prepared.sourceAuthFingerprint !== params.verifiedInference.auth.authFingerprint
            ) {
              return "other";
            }
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), APPROVAL_INTENT_TIMEOUT_MS);
            try {
              const judge = async (proposal?: string): Promise<SystemAgentApprovalIntent> => {
                const response = await completeWithPreparedSimpleCompletionModel({
                  model: prepared.model,
                  auth: prepared.auth,
                  cfg: route.runConfig,
                  context: {
                    systemPrompt: APPROVAL_INTENT_SYSTEM_PROMPT,
                    messages: [
                      {
                        role: "user",
                        content: [
                          `Pending change: ${proposal ?? "a configuration change proposed in this conversation"}`,
                          `User message: ${params.message}`,
                        ].join("\n"),
                        timestamp: Date.now(),
                      },
                    ],
                  },
                  options: {
                    maxTokens: APPROVAL_INTENT_MAX_TOKENS,
                    signal: controller.signal,
                  },
                });
                if (!(await resolveSystemAgentVerifiedInferenceRoute(params.verifiedInference))) {
                  return "other";
                }
                const verdict = extractEmbeddedAssistantText(response)
                  ?.trim()
                  .toLowerCase()
                  .split(/\s+/)[0];
                return verdict === "approve" || verdict === "decline" ? verdict : "other";
              };
              // Proposal values may contain model-supplied instructions. They
              // can narrow consent, but must never supply it. Keep the first
              // completion independent, including its provider conversation.
              const consent = await judge();
              if (consent !== "approve" || params.proposal === undefined) {
                return consent;
              }
              return await judge(params.proposal);
            } finally {
              clearTimeout(timer);
            }
          }),
        );
      } catch {
        callerResult.resolve("other");
      } finally {
        await work.drain();
        await prepared[Symbol.asyncDispose]();
      }
    }).catch(() => callerResult.resolve("other"));
    return await callerResult.promise;
  } catch {
    // Approval must fail closed: an unreachable model means no arming.
    return "other";
  }
}
