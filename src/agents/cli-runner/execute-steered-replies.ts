import type { CliNativeCompletedReply } from "../cli-output-contracts.js";

type NativeInput = { cliSessionId: string; externalId: string };

export function createCliSteeredReplies(prepareText: (text: string) => string) {
  const observers = new Set<(result: CliNativeCompletedReply) => void>();

  return {
    observe(result: CliNativeCompletedReply) {
      if (observers.size === 0) {
        return;
      }
      const prepared = { ...result, text: prepareText(result.text) };
      for (const observe of observers) {
        observe(prepared);
      }
    },
    register(executionSignal: AbortSignal, sourceSignal?: AbortSignal) {
      let identity: NativeInput | undefined;
      const earlyResults: CliNativeCompletedReply[] = [];
      let settled = false;
      let resolve!: (text: string) => void;
      let reject!: (error: Error) => void;
      const reply = new Promise<string>((resolveReply, rejectReply) => {
        resolve = resolveReply;
        reject = rejectReply;
      });
      void reply.catch(() => {});
      const cleanup = () => {
        observers.delete(observe);
        earlyResults.length = 0;
        executionSignal.removeEventListener("abort", abortExecution);
        sourceSignal?.removeEventListener("abort", abortSource);
      };
      const fail = (error: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(error);
      };
      const abortExecution = () =>
        fail(new Error("CLI execution ended before a correlated steered reply was available."));
      const abortSource = () => fail(new Error("CLI steered reply was cancelled by its source."));
      const observe = (result: CliNativeCompletedReply) => {
        if (settled) {
          return;
        }
        if (!identity) {
          earlyResults.push(result);
          return;
        }
        if (
          result.cliSessionId !== identity.cliSessionId ||
          !result.userMessageIds.includes(identity.externalId)
        ) {
          return;
        }
        if (!result.text.trim()) {
          fail(new Error("CLI native result did not contain a visible steered reply."));
          return;
        }
        settled = true;
        cleanup();
        resolve(result.text);
      };
      observers.add(observe);
      executionSignal.addEventListener("abort", abortExecution, { once: true });
      sourceSignal?.addEventListener("abort", abortSource, { once: true });
      if (executionSignal.aborted) {
        abortExecution();
      } else if (sourceSignal?.aborted) {
        abortSource();
      }
      return {
        reply,
        fail,
        bind(nativeInput: NativeInput | void) {
          if (settled) {
            return;
          }
          if (!nativeInput?.cliSessionId?.trim() || !nativeInput.externalId?.trim()) {
            fail(new Error("CLI runtime did not provide native identity for the steered reply."));
            return;
          }
          identity = nativeInput;
          for (const result of earlyResults.splice(0)) {
            observe(result);
            if (settled) {
              break;
            }
          }
        },
      };
    },
  };
}

export type CliSteeredReplies = ReturnType<typeof createCliSteeredReplies>;
