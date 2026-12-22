import {
  MessageInjectionAcceptedUnconfirmedError,
  withMessageInjectionAdmission,
} from "../../auto-reply/reply/message-injection-authority.js";
import type { SessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { formatErrorMessage, toErrorObject } from "../../infra/errors.js";
import { labelRuntimeContextText } from "../../llm/types.js";
import { isMeaningfulMediaFact, readPersistedMediaFacts } from "../../media/media-facts.js";
import type { CliBackendMessageInjection } from "../../plugins/cli-backend.types.js";
import { isHostGeneratedInputProvenance } from "../../sessions/input-provenance.js";
import type {
  ReplyBackendMessageInjectionV2,
  ReplyBackendQueueMessageOptions,
  ReplyBackendQueueMessageResult,
} from "../../sessions/session-controller.contracts.js";
import type { NativeSteerInputIdentity } from "../../sessions/user-turn-transcript.types.js";
import { runWithAgentToolSourceExecutionScope } from "../agent-tool-source-execution-guard.js";
import { projectRuntimeContextFragments } from "../internal-runtime-context.js";
import { cliBackendLog } from "./log.js";

/** One host adapter owns final input admission and accepted transcript custody. */
export function createSteeredCliMessageInjection(params: {
  getInjection: () => CliBackendMessageInjection | undefined;
  signal: AbortSignal;
  assertCurrent: SessionSourceAssertion;
  cwd: string;
  backendId: string;
  /** Native owns the steered input; reset only this input's reply state. */
  onInputSubmitted?: () => void;
  submittedUserTurns?: import("./types.js").PreparedCliRunContext["submittedUserTurns"];
}): ReplyBackendMessageInjectionV2 {
  const queueMessage = async (
    text: string,
    options: ReplyBackendQueueMessageOptions | undefined,
    assertInjectionCurrent: () => void,
    prepareCurrent?: () => Promise<void>,
  ): Promise<ReplyBackendQueueMessageResult | undefined> => {
    const injection = params.getInjection();
    if (!injection) {
      throw new Error("CLI plugin runtime does not accept input during its turn.");
    }
    const cwd = params.cwd;
    let nativeInput: NativeSteerInputIdentity | undefined;
    let accepted = false;
    let failure: Error | undefined;
    let result: ReplyBackendQueueMessageResult | undefined;
    const recorder = options?.userTurnTranscriptRecorder;
    try {
      const message = await recorder?.resolveMessage();
      const context = options?.currentInboundContext;
      await injection.queueMessage(
        text,
        async (submit) => {
          let submitted = false;
          try {
            await runWithAgentToolSourceExecutionScope(params.assertCurrent, async () => {
              await withMessageInjectionAdmission(prepareCurrent, () => {
                // The same worker-backed admission owns source checks and native stdin.
                assertInjectionCurrent();
                params.assertCurrent();
                submit();
                submitted = true;
                if (recorder) {
                  params.submittedUserTurns?.push(recorder);
                }
                params.onInputSubmitted?.();
              });
            });
          } catch (cause) {
            // Outer source cleanup can fail after native owns input, just like admission cleanup.
            if (submitted) {
              throw new MessageInjectionAcceptedUnconfirmedError({ cause });
            }
            throw cause;
          }
        },
        {
          ...(message && readPersistedMediaFacts(message)?.some(isMeaningfulMediaFact)
            ? {
                onNativeInputAccepted: (identity) => {
                  nativeInput = { ...identity, importedFrom: params.backendId };
                },
              }
            : {}),
          ...(isHostGeneratedInputProvenance(message?.provenance)
            ? { promptOrigin: "host" as const }
            : {}),
          ...(context
            ? {
                promptContext: {
                  prependContext: labelRuntimeContextText(
                    projectRuntimeContextFragments(
                      context.fragments ?? [{ kind: "conversation-data", text: context.text }],
                    ),
                  ),
                },
              }
            : {}),
        },
      );
      accepted = true;
      options?.onQueueAccepted?.(true);
      if (recorder && !recorder.hasPersisted() && !recorder.isBlocked()) {
        const persisted = await recorder.persistApproved({ cwd });
        if (!persisted && !recorder.hasPersisted() && (await recorder.resolveMessage())) {
          // Native owns the input, but an absent receipt does not prove write rejection.
          // Suppress outer fallback persistence without canceling independent active work.
          recorder.markBlocked();
          result = {
            transcriptCommit: "unconfirmed",
            errorMessage: "steered CLI user turn transcript commitment could not be confirmed",
          };
        }
      }
      if (nativeInput && recorder?.hasPersisted()) {
        options?.onNativeInputCommitted?.(nativeInput);
      }
    } catch (error) {
      failure = toErrorObject(error, "CLI steering failed.");
    }
    try {
      // This receipt is terminal even when persistence failed; the registry retains
      // accepted-input disposition without replaying or canceling an unconfirmed turn.
      options?.onQueueSettled?.();
    } catch (error) {
      failure ??= toErrorObject(error, "CLI steering completion observer failed.");
    }
    if (failure) {
      if (!accepted) {
        throw failure;
      }
      // Completion observers can throw too. Never downgrade native acceptance to rejection.
      const errorMessage = `steered CLI user turn was not settled: ${formatErrorMessage(failure)}`;
      cliBackendLog.warn(errorMessage);
      return { transcriptCommit: "unconfirmed", errorMessage };
    }
    return result;
  };
  return {
    version: 2,
    isAvailable: () => !params.signal.aborted && params.getInjection()?.isAvailable() === true,
    queueMessage: (text, options, assertInjectionCurrent) =>
      queueMessage(text, options, assertInjectionCurrent),
    queueMessageAsync: (text, options, preparation) =>
      queueMessage(text, options, preparation.assertCurrent, preparation.prepareCurrent),
  };
}
