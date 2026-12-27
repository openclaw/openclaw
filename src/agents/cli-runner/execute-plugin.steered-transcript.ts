import {
  MessageInjectionAcceptedUnconfirmedError,
  withMessageInjectionAdmission,
} from "../../auto-reply/reply/message-injection-authority.js";
import type { QueuedSteeringContext } from "../../auto-reply/reply/queue/types.js";
import { formatErrorMessage, toErrorObject } from "../../infra/errors.js";
import { labelRuntimeContextText } from "../../llm/types.js";
import { hasPromptImageInput } from "../../media/prompt-image-input.js";
import type {
  CliBackendMessageInjection,
  CliBackendPromptContext,
} from "../../plugins/cli-backend.types.js";
import { isHostGeneratedInputProvenance } from "../../sessions/input-provenance.js";
import type {
  ReplyBackendMessageInjectionV2,
  ReplyBackendQueueMessageResult,
} from "../../sessions/session-controller.contracts.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { projectRuntimeContextFragments } from "../internal-runtime-context.js";
import { loadCliPromptImages } from "./helpers.js";
import { cliBackendLog } from "./log.js";
import { endLoopbackToolWaitsUntilRead } from "./loopback-tool-interruption.js";
import { readCliPromptContext, toCliModelRequestPayload } from "./model-request-hook.js";
import type { PreparedCliRunContext } from "./types.js";

export function createSteeredCliMessageInjection(params: {
  getInjection: () => CliBackendMessageInjection | undefined;
  signal: AbortSignal;
  context: {
    params: Pick<
      PreparedCliRunContext["params"],
      "runId" | "cwd" | "workspaceDir" | "config" | "agentId"
    >;
    backendResolved: Pick<PreparedCliRunContext["backendResolved"], "id">;
    beforeModelRequest?: PreparedCliRunContext["beforeModelRequest"];
    submittedUserTurns?: PreparedCliRunContext["submittedUserTurns"];
  };
  onInputSubmitted?: (recorder: UserTurnTranscriptRecorder | undefined) => void;
  capturePreSteerReplies?: () => readonly string[];
  beforePersistSteeredInput?: (replyIds?: readonly string[]) => Promise<void>;
}): ReplyBackendMessageInjectionV2 {
  const gate = params.context.beforeModelRequest;
  let lastInput: Promise<void> = Promise.resolve();
  const queueMessage = async (
    originalText: string,
    options: Parameters<ReplyBackendMessageInjectionV2["queueMessage"]>[1],
    assertInjectionCurrent: () => void,
    prepareCurrent?: () => Promise<void>,
  ): Promise<ReplyBackendQueueMessageResult | undefined> => {
    const injection = params.getInjection();
    if (!injection) {
      throw new Error("CLI plugin runtime does not accept input during its turn.");
    }
    const cwd = params.context.params.cwd ?? params.context.params.workspaceDir;
    let accepted = false;
    let failure: Error | undefined;
    let markInputRead: (() => void) | undefined;
    let earlierInput: Promise<void> | undefined;
    const settled = createDeferredCore();
    let result: ReplyBackendQueueMessageResult | undefined;
    const recorder = options?.userTurnTranscriptRecorder;
    try {
      const inboundContext: QueuedSteeringContext | undefined = options?.currentInboundContext;
      const edit = inboundContext?.refreshQueuedMessage
        ? await inboundContext.refreshQueuedMessage(originalText)
        : undefined;
      const text = edit?.prompt ?? originalText;
      const message = edit?.message ?? (await recorder?.resolveMessage());
      const images = hasPromptImageInput(options)
        ? await loadCliPromptImages({
            prompt: text,
            workspaceDir: params.context.params.workspaceDir,
            agentId: params.context.params.agentId,
            config: params.context.params.config,
            images: options?.images,
            imageOrder: options?.imageOrder,
            media: options?.media,
            userTurnTranscriptRecorder: recorder,
          })
        : [];
      const buildPromptContext = (): CliBackendPromptContext | undefined => {
        const context = inboundContext?.consumeForSubmission?.() ?? inboundContext;
        if (!context) {
          return undefined;
        }
        return {
          prependContext: labelRuntimeContextText(
            projectRuntimeContextFragments(
              context.fragments ?? [{ kind: "conversation-data", text: context.text }],
            ),
          ),
        };
      };
      const deferred = Boolean(inboundContext?.consumeForSubmission);
      let promptContext = deferred ? undefined : buildPromptContext();
      let steeredText = text;
      if (gate) {
        if (deferred) {
          await prepareCurrent?.();
          assertInjectionCurrent();
          promptContext = buildPromptContext();
        }
        const request = await gate(
          toCliModelRequestPayload(text, promptContext),
          message ?? { role: "user", content: text },
        );
        steeredText = request.prompt;
        promptContext = readCliPromptContext(request);
      }
      const readPromptContext = () =>
        deferred && !gate ? (promptContext ??= buildPromptContext()) : promptContext;
      const fromUser = options?.isInboundUserMessage || options?.isInboundUserReply;
      let sawInputStarted = false;
      let beforePersist: Promise<void> | undefined;
      let capturedReplyIds: readonly string[] | undefined;
      const nativeInput = await injection.queueMessage(
        steeredText,
        async (submit) => {
          let submitted = false;
          try {
            await withMessageInjectionAdmission(prepareCurrent, () => {
              assertInjectionCurrent();
              readPromptContext();
              submit();
              submitted = true;
              earlierInput = lastInput;
              lastInput = settled.promise;
              if (recorder) {
                params.context.submittedUserTurns?.push(recorder);
              }
              params.onInputSubmitted?.(fromUser ? recorder : undefined);
            });
          } catch (cause) {
            if (submitted) {
              throw new MessageInjectionAcceptedUnconfirmedError({ cause });
            }
            throw cause;
          }
        },
        {
          ...(isHostGeneratedInputProvenance(message?.provenance)
            ? { promptOrigin: "host" as const }
            : {}),
          get promptContext() {
            return readPromptContext();
          },
          ...(images.length > 0 ? { images } : {}),
          onInputWritten: () => {
            options?.onInputSubmitted?.();
            if (fromUser) {
              markInputRead ??= endLoopbackToolWaitsUntilRead(params.context.params.runId);
            }
          },
          onInputBoundary: () => {
            capturedReplyIds = params.capturePreSteerReplies?.();
          },
          onInputStarted: (barrier) => {
            sawInputStarted = true;
            beforePersist = barrier;
          },
        },
      );
      markInputRead?.();
      await earlierInput;
      accepted = true;
      options?.onQueueAccepted?.(true);
      if (recorder && !recorder.hasPersisted() && !recorder.isBlocked()) {
        if (sawInputStarted) {
          try {
            await beforePersist;
            await params.beforePersistSteeredInput?.(capturedReplyIds);
          } catch (flushError) {
            cliBackendLog.warn(
              `pre-steer assistant flush failed: ${formatErrorMessage(flushError)}`,
            );
          }
        }
        const persisted = await recorder.persistApproved({ cwd });
        if (!persisted && !recorder.hasPersisted() && (await recorder.resolveMessage())) {
          recorder.markBlocked();
          result = {
            transcriptCommit: "unconfirmed",
            errorMessage: "steered CLI user turn transcript commitment could not be confirmed",
          };
        }
      }
      if (nativeInput && recorder?.hasPersisted()) {
        options?.onNativeInputCommitted?.({
          importedFrom: params.context.backendResolved.id,
          cliSessionId: nativeInput.cliSessionId,
          externalId: nativeInput.externalId,
        });
      }
    } catch (error) {
      failure = toErrorObject(error, "CLI steering failed.");
    } finally {
      markInputRead?.();
      settled.resolve(earlierInput);
    }
    try {
      options?.onQueueSettled?.();
    } catch (error) {
      failure ??= toErrorObject(error, "CLI steering completion observer failed.");
    }
    if (failure) {
      if (!accepted) {
        throw failure;
      }
      const errorMessage = `steered CLI user turn was not settled: ${formatErrorMessage(failure)}`;
      cliBackendLog.warn(errorMessage);
      return { transcriptCommit: "unconfirmed", errorMessage };
    }
    return result;
  };
  return {
    version: 2,
    supportsDeferredContext: true,
    isAvailable: () => !params.signal.aborted && params.getInjection()?.isAvailable() === true,
    queueMessage: (text, options, assertInjectionCurrent) =>
      queueMessage(text, options, assertInjectionCurrent),
    queueMessageAsync: (text, options, preparation) =>
      queueMessage(text, options, preparation.assertCurrent, preparation.prepareCurrent),
  };
}
