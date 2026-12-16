import {
  bindMessageInjectionAdmission,
  createLegacyMessageInjectionAuthority,
} from "../../auto-reply/reply/message-injection-authority.js";
import { withSessionEntriesFromStoresInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { warnPluginSdkDeprecation } from "../../plugins/sdk-deprecation.js";
import type {
  ReplyBackendHandle,
  ReplyBackendMessageInjection,
  ReplyBackendMessageInjectionV2,
  ReplyToolAuthorityPreparation,
} from "../../sessions/session-controller.contracts.js";
import {
  capturePreparedToolAuthorityReads,
  type PreparedToolAuthorityRead,
} from "./host-private-capabilities.js";

export function assertLegacyPreparedToolAuthority(
  preparation: ReplyToolAuthorityPreparation,
  reads: readonly PreparedToolAuthorityRead[],
): void {
  preparation.assertCurrent();
  preparation.compatAssertCurrent();
  for (const read of reads) {
    read.assertLegacyCurrent();
  }
  preparation.assertCurrent();
}

export function createLegacyToolAuthorityQueuePreflight(
  preparation: ReplyToolAuthorityPreparation,
) {
  let reads: PreparedToolAuthorityRead[] | undefined;
  return {
    prepareQueueMessage: async () => {
      reads = (await capturePreparedToolAuthorityReads(preparation)).reads;
    },
    assertQueueCurrent: () => {
      if (!reads) {
        throw new Error("Legacy message injection requires tool-authority preparation");
      }
      assertLegacyPreparedToolAuthority(preparation, reads);
    },
  };
}

export function bindMessageInjectionV2(
  guarded: ReplyBackendMessageInjectionV2,
  assertCurrent: () => void,
  authorityKind: "run" | "source-bound",
  getPreparation?: () => ReplyToolAuthorityPreparation,
  legacy?: ReturnType<typeof createLegacyToolAuthorityQueuePreflight>,
): Pick<ReplyBackendMessageInjection, "queueMessage"> &
  Pick<ReplyBackendHandle, "claimPendingUserInputAnswer" | "cancelPendingUserInput"> & {
    prepareQueueMessage?: () => Promise<void>;
  } {
  const assertFinalCurrent = legacy
    ? createLegacyMessageInjectionAuthority(assertCurrent, legacy.assertQueueCurrent)
    : assertCurrent;
  const resolveOptions = (options: Parameters<typeof guarded.queueMessage>[1]) => {
    const context = options?.currentInboundContext;
    return context?.consumeForSubmission && !guarded.supportsDeferredContext
      ? { ...options, currentInboundContext: context.consumeForSubmission() }
      : options;
  };
  return {
    prepareQueueMessage: legacy?.prepareQueueMessage,
    queueMessage: (text, input) => {
      const options = resolveOptions(input);
      if (getPreparation && guarded.queueMessageAsync) {
        return guarded.queueMessageAsync(text, options, getPreparation(), authorityKind);
      }
      warnPluginSdkDeprecation({
        family: "reply-tool-authority-sync-preparation",
        method: "ReplyBackendMessageInjectionV2.queueMessage",
        replacement: "queueMessageAsync with awaited authority preparation",
      });
      legacy?.assertQueueCurrent();
      return guarded.queueMessage(text, options, assertFinalCurrent, authorityKind);
    },
    claimPendingUserInputAnswer:
      getPreparation && guarded.claimPendingUserInputAnswerAsync
        ? (text, options) =>
            guarded.claimPendingUserInputAnswerAsync!(
              text,
              resolveOptions(options),
              getPreparation(),
              authorityKind,
            )
        : guarded.claimPendingUserInputAnswer
          ? (text, options) => {
              warnPluginSdkDeprecation({
                family: "reply-tool-authority-sync-preparation",
                method: "ReplyBackendMessageInjectionV2.claimPendingUserInputAnswer",
                replacement: "claimPendingUserInputAnswerAsync with awaited authority preparation",
              });
              return guarded.claimPendingUserInputAnswer!(
                text,
                resolveOptions(options),
                assertCurrent,
                authorityKind,
              );
            }
          : undefined,
    cancelPendingUserInput:
      getPreparation && guarded.cancelPendingUserInputAsync
        ? (resolvedBy) =>
            guarded.cancelPendingUserInputAsync!(resolvedBy, getPreparation(), authorityKind)
        : guarded.cancelPendingUserInput
          ? (resolvedBy) => {
              warnPluginSdkDeprecation({
                family: "reply-tool-authority-sync-preparation",
                method: "ReplyBackendMessageInjectionV2.cancelPendingUserInput",
                replacement: "cancelPendingUserInputAsync with awaited authority preparation",
              });
              return guarded.cancelPendingUserInput!(resolvedBy, assertCurrent, authorityKind);
            }
          : undefined,
  };
}

export function bindPreparedToolAuthority<T extends ReplyToolAuthorityPreparation>(
  preparation: T,
): T {
  bindMessageInjectionAdmission(preparation.prepareCurrent, async (consume) => {
    const captured = await capturePreparedToolAuthorityReads(preparation);
    if (captured.assertCompatibility) {
      assertLegacyPreparedToolAuthority(preparation, captured.reads);
      return consume();
    }
    return withSessionEntriesFromStoresInWorker(
      captured.reads.flatMap((read) => read.reads),
      (reads) => {
        preparation.assertCurrent();
        let offset = 0;
        for (const read of captured.reads) {
          read.assertPrepared(reads.slice(offset, offset + read.reads.length));
          offset += read.reads.length;
        }
        preparation.assertCurrent();
        return consume();
      },
      { ordered: true },
    );
  });
  return preparation;
}
