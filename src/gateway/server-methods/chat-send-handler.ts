import {
  createCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapability,
} from "../../agents/cron-creator-authority-context.js";
import type { SessionGoalOperation } from "../../config/sessions/goals-operations.js";
import {
  retireProviderReviewAcknowledgment,
  type ProviderReviewAcknowledgment,
} from "../../sessions/provider-review.js";
import type { ChatSendExternalAuthorityAdmission } from "./chat-send-external-authority-contract.js";
import { handleChatSendWithStorage } from "./chat-send-input-dispatch.js";
import type { ChatSendInternalOptions } from "./chat-send-options.js";
import { runChatSendWithStorage } from "./chat-send-storage.js";
import { resolveGatewayTemplateSetupCronAuthorityAdmission } from "./cron-creator-authority-admission.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

async function handleChatSendWithOptions(
  handlerOptions: GatewayRequestHandlerOptions,
  onAdmissionOwned?: () => Promise<boolean>,
  externalAuthorityAdmission?: ChatSendExternalAuthorityAdmission,
  options?: ChatSendInternalOptions,
): Promise<void> {
  await runChatSendWithStorage(handlerOptions, (storage) =>
    handleChatSendWithStorage(
      handlerOptions,
      onAdmissionOwned,
      externalAuthorityAdmission,
      options,
      storage,
    ),
  );
}

export function preparePluginRuntimeChatSend(options: GatewayRequestHandlerOptions): {
  handler: GatewayRequestHandlerOptions;
  trustedSystemInput: boolean;
} {
  const sourceTool = options.client?.internal?.pluginRuntimeInputSourceTool;
  return sourceTool
    ? {
        handler: {
          ...options,
          params: {
            ...options.params,
            systemInputProvenance: { kind: "external_user", sourceTool },
          },
        },
        trustedSystemInput: true,
      }
    : { handler: options, trustedSystemInput: false };
}

/** Only sessions.steerActive supplies this source-authenticated operation. */
export async function handleActiveSteerChat(
  options: GatewayRequestHandlerOptions,
  activeSteer: NonNullable<ChatSendInternalOptions["activeSteer"]>,
): Promise<void> {
  await handleChatSendWithOptions(options, undefined, undefined, { activeSteer });
}

export async function handleChatSend(
  options: GatewayRequestHandlerOptions,
  onAdmissionOwned?: () => Promise<boolean>,
  externalAuthorityAdmission?: ChatSendExternalAuthorityAdmission,
): Promise<void> {
  const prepared = preparePluginRuntimeChatSend(options);
  await handleChatSendWithOptions(
    prepared.handler,
    onAdmissionOwned,
    externalAuthorityAdmission,
    prepared.trustedSystemInput ? { trustedSystemInput: true } : undefined,
  );
}

/** The ordinary chat owner retains the exact human-reviewed continuation through settlement. */
export async function handleProviderReviewContinuationChat(
  options: GatewayRequestHandlerOptions,
  acknowledgment: ProviderReviewAcknowledgment,
): Promise<void> {
  let admissionOwned = false;
  try {
    await handleChatSendWithOptions(
      options,
      async () => {
        admissionOwned = true;
        return true;
      },
      undefined,
      { providerReviewAcknowledgment: acknowledgment },
    );
  } finally {
    if (!admissionOwned) {
      retireProviderReviewAcknowledgment(acknowledgment);
    }
  }
}

/** Operator Resume admits one hidden internal continuation with the Goal transition. */
export async function handleSessionGoalResumeChat(
  options: GatewayRequestHandlerOptions,
  operation: SessionGoalOperation & { action: "resume" },
): Promise<void> {
  await handleChatSendWithOptions(options, undefined, undefined, { goalResume: operation });
}

/** Dispatches Gateway-authored system input without widening the public chat-send contract. */
export async function handleTrustedInternalChatSend(
  options: GatewayRequestHandlerOptions,
  onAdmissionOwned?: () => Promise<boolean>,
  inputOptions?: Pick<
    ChatSendInternalOptions,
    | "transcript"
    | "toolsAllow"
    | "readCompletionError"
    | "deferWorkspaceBootstrap"
    | "templateSetup"
    | "prepareAssistantTranscriptMessage"
    | "beforeDispatch"
    | "stageCreatedInput"
  >,
): Promise<void> {
  const setupAuthority: ChatSendExternalAuthorityAdmission | undefined = inputOptions?.templateSetup
    ? {
        allowsDashboardReads: () => false,
        resolve: (params) => {
          const admitted = resolveGatewayTemplateSetupCronAuthorityAdmission({
            ...params,
            resolvedSessionKey: params.sessionKey,
          });
          return admitted
            ? createCronCreatorAuthorityCapability(
                admitted.runId,
                admitted.callerOrigin,
                admitted.managementEntitlement,
                admitted.isCurrent,
                undefined,
                admitted.callerScopedCreation,
              )
            : undefined;
        },
        run: (capability, run, signal) =>
          runWithCronCreatorAuthorityCapability(capability, run, signal),
      }
    : undefined;
  await handleChatSendWithOptions(options, onAdmissionOwned, setupAuthority, {
    ...inputOptions,
    trustedSystemInput: true,
  });
}
