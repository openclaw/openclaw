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

export type SystemAgentApprovalClassifier = (params: {
  message: string;
  proposal?: string;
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
    if (!route || route.runner !== "embedded" || route.agentHarnessRuntimeOverride !== "openclaw") {
      return "other";
    }
    const modelRef = route.authProfileId
      ? `${route.modelLabel}@${route.authProfileId}`
      : route.modelLabel;
    const callerResult = createDeferredCore<SystemAgentApprovalIntent>();
    const trackOwner = captureAsyncWorkTracker();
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
                        `Pending change: ${params.proposal ?? "a configuration change proposed in this conversation"}`,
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
              if (verdict === "approve" || verdict === "decline") {
                return verdict;
              }
              return "other";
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
    return "other";
  }
}
