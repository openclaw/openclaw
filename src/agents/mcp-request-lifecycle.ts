import { addSafeTimeoutDelayGraceMs } from "../utils/timer-delay.js";
import { getSessionMcpRequestSignal } from "./agent-bundle-mcp-request-context.js";

let clientModule: Promise<typeof import("@modelcontextprotocol/client")> | undefined;

export function createMcpRequestLifecycle(
  humanInputTimeoutMs: () => number,
  maxInteractiveTimeoutMs = Infinity,
) {
  const timeouts = new WeakSet<object>();
  return {
    didTimeout: (error: unknown) =>
      error !== null && typeof error === "object" && timeouts.has(error),
    run: async <T>(
      { requestTimeoutMs: timeoutMs }: { requestTimeoutMs: number },
      request: (
        signal: AbortSignal,
        holdForHumanInput: () => () => void,
        interactiveTimeoutMs: number,
      ) => Promise<T>,
      parentSignal?: AbortSignal,
    ): Promise<T> => {
      const requestSignal = parentSignal ?? getSessionMcpRequestSignal();
      let deadline = performance.now() + timeoutMs;
      const interactiveTimeoutMs = Math.min(
        maxInteractiveTimeoutMs,
        addSafeTimeoutDelayGraceMs(timeoutMs, humanInputTimeoutMs()),
      );
      const { SdkError, SdkErrorCode } = await (clientModule ??=
        import("@modelcontextprotocol/client"));
      requestSignal?.throwIfAborted();
      const abortController = new AbortController();
      const signal = requestSignal
        ? AbortSignal.any([requestSignal, abortController.signal])
        : abortController.signal;
      const timeoutError = new SdkError(SdkErrorCode.RequestTimeout, "Request timed out", {
        timeout: timeoutMs,
      });
      const onTimeout = () => {
        timeouts.add(timeoutError);
        abortController.abort(timeoutError);
      };
      let humanInputRemainingMs = interactiveTimeoutMs - timeoutMs;
      let humanInputStartedAt = 0;
      let humanInputWaits = 0;
      let finished = false;
      let timeout = setTimeout(onTimeout, Math.max(0, deadline - performance.now()));
      timeout.unref?.();
      const armTimeout = (expiresAt: number) => {
        clearTimeout(timeout);
        timeout = setTimeout(onTimeout, Math.max(0, expiresAt - performance.now()));
        timeout.unref?.();
      };
      const holdForHumanInput = () => {
        if (humanInputWaits++ === 0) {
          humanInputStartedAt = performance.now();
          armTimeout(deadline + humanInputRemainingMs);
        }
        return () => {
          if (--humanInputWaits === 0 && !finished && !signal.aborted) {
            const elapsed = Math.min(
              performance.now() - humanInputStartedAt,
              humanInputRemainingMs,
            );
            humanInputRemainingMs -= elapsed;
            deadline += elapsed;
            armTimeout(deadline);
          }
        };
      };
      try {
        if (performance.now() >= deadline) {
          onTimeout();
        }
        signal.throwIfAborted();
        const result = await request(signal, holdForHumanInput, interactiveTimeoutMs);
        requestSignal?.throwIfAborted();
        return result;
      } catch (error) {
        requestSignal?.throwIfAborted();
        throw error;
      } finally {
        finished = true;
        clearTimeout(timeout);
      }
    },
  };
}
