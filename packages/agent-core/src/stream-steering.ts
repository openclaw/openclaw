import type { StreamOptions, UserMessage } from "@openclaw/llm-core";
import {
  getInternalSteeringQueueObserver,
  hasInternalSteeringPreparation,
  prepareInternalSteeringMessage,
} from "./internal-hooks.js";
import { isInterruptingInput } from "./operator-messages.js";
import type { AgentLoopConfig } from "./types.js";

export function createStreamSteering(
  config: AgentLoopConfig,
  signal: AbortSignal,
  convertSteering: AgentLoopConfig["convertToLlm"],
) {
  const observer = getInternalSteeringQueueObserver(config.getSteeringMessages);
  let open = true;
  let liveRead: AbortController | undefined;
  let cleanup: (() => void) | undefined;
  let forwarding = Promise.resolve();
  let needsContinuation: (() => boolean) | undefined;
  let finished: Promise<boolean> | undefined;
  let failure: { error: unknown } | undefined;
  let submitted = false;
  const stop = () => {
    open = false;
    liveRead?.abort();
    if (observer) {
      observer.onChange = undefined;
    }
    const release = cleanup;
    cleanup = undefined;
    release?.();
  };
  const onActiveResponse: NonNullable<StreamOptions["onActiveResponse"]> = (control) => {
    if (!open || signal.aborted) {
      return undefined;
    }
    needsContinuation = control.needsContinuation;
    cleanup = config.onActiveResponse?.(control) ?? undefined;
    const forward = () => {
      if (!open || signal.aborted || failure || !observer || submitted) {
        return;
      }
      const messages = observer.peek();
      if (!messages.some(isInterruptingInput)) {
        return;
      }
      submitted = true;
      const pending = messages.filter(hasInternalSteeringPreparation);
      let release = pending.length ? undefined : observer.reserve(messages);
      const preparations: Array<(accepted: boolean) => void> = [];
      let dispatched = false;
      forwarding = forwarding
        .then(async () => {
          if (!open || signal.aborted) {
            return;
          }
          if (!release) {
            liveRead = new AbortController();
            const readSignal = AbortSignal.any([signal, liveRead.signal]);
            const batchStartedAt = performance.now();
            for (const message of pending) {
              if (readSignal.aborted) {
                return;
              }
              const preparation = prepareInternalSteeringMessage(
                message,
                readSignal,
                batchStartedAt,
              );
              if (preparation) {
                preparations.push(await preparation);
              }
            }
            liveRead = undefined;
            const current = observer.peek();
            if (!open || signal.aborted || messages.some((message, i) => current[i] !== message)) {
              return;
            }
            release = observer.reserve(messages);
          }
          const converted = await convertSteering([...messages]);
          const userMessages = converted.filter(
            (message): message is UserMessage => message.role === "user",
          );
          if (
            !open ||
            signal.aborted ||
            userMessages.length !== converted.length ||
            userMessages.length === 0
          ) {
            stop();
            return;
          }
          dispatched = true;
          if (!(await control.steer(userMessages))) {
            dispatched = false;
            stop();
          }
        })
        .catch((error: unknown) => {
          if (!liveRead?.signal.aborted || error !== liveRead.signal.reason) {
            failure ??= { error };
          }
        })
        .finally(() => {
          for (const finish of preparations) {
            finish(dispatched && !failure);
          }
          if (!dispatched) {
            release?.();
          }
        });
    };
    if (observer) {
      observer.onChange = forward;
    }
    forward();
    return stop;
  };
  return {
    onActiveResponse,
    finish() {
      return (finished ??= (async () => {
        stop();
        await forwarding;
        if (failure) {
          throw failure.error;
        }
        return needsContinuation?.() === true;
      })());
    },
  };
}
