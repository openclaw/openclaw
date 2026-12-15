import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeFastMode } from "@openclaw/normalization-core/string-coerce";
import type { AssistantMessageEvent, AssistantMessage } from "../llm/types.js";
import { createAssistantMessageEventStream } from "../llm/utils/event-stream.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { ProviderFastModePolicyContext } from "../plugin-sdk/provider-model-types.js";
import type { ProviderPlugin, ProviderWrapStreamFnContext } from "../plugins/types.js";
import {
  fastModeFromRequestSpeed,
  requestSpeedFromFastMode,
  resolveSupportedRequestSpeeds,
  runWithSpeedFallback,
  REQUEST_SPEEDS,
  type SpeedFallback,
} from "../shared/speed-fallback.js";
import type { StreamFn } from "./runtime/index.js";

class RejectedSpeedStream extends Error {
  readonly errorCode: string | undefined;
  constructor(readonly event: Extract<AssistantMessageEvent, { type: "error" }>) {
    super(event.error.errorMessage);
    this.errorCode = event.error.errorCode;
  }
}

const log = createSubsystemLogger("speed-fallback");

function hasOutputOrUsage(message: AssistantMessage): boolean {
  return (
    message.content.length > 0 ||
    message.usage.totalTokens > 0 ||
    message.usage.input > 0 ||
    message.usage.output > 0 ||
    message.usage.cacheRead > 0 ||
    message.usage.cacheWrite > 0 ||
    message.usage.cost.total > 0
  );
}

export function createSpeedFallbackStream(params: {
  context: ProviderWrapStreamFnContext;
  policy: Pick<ProviderPlugin, "resolveSupportedSpeeds" | "resolveServiceTiers">;
  policyContext: ProviderFastModePolicyContext;
  wrap: (context: ProviderWrapStreamFnContext) => StreamFn;
  onFallback?: (fallback: SpeedFallback) => void | Promise<void>;
}): StreamFn & { preservesGenericCompatibility?: boolean } {
  const raw = params.context.extraParams?.fastMode ?? params.context.extraParams?.fast_mode;
  const original: StreamFn & { preservesGenericCompatibility?: boolean } = params.wrap(
    params.context,
  );
  if (
    raw === undefined ||
    (!params.policy.resolveServiceTiers &&
      (params.context.extraParams?.serviceTier !== undefined ||
        params.context.extraParams?.service_tier !== undefined))
  ) {
    return original;
  }
  const wrapped: StreamFn = (model, context, options) => {
    const mode = normalizeFastMode(typeof raw === "function" ? (raw as () => unknown)() : raw);
    if (mode === undefined || mode === "auto" || mode === false) {
      return original(model, context, options);
    }
    const output = createAssistantMessageEventStream();
    let latestMessage: AssistantMessage | undefined;
    const publish = (event: AssistantMessageEvent) => {
      if (event.type === "done") {
        latestMessage = event.message;
      } else if (event.type === "error") {
        latestMessage = event.error;
      } else if (event.partial) {
        latestMessage = event.partial;
      }
      output.push(event);
    };
    let fallback: SpeedFallback | undefined;
    const noteFallback = (notice: SpeedFallback) => {
      if (
        !fallback ||
        REQUEST_SPEEDS.indexOf(notice.selected) > REQUEST_SPEEDS.indexOf(fallback.selected)
      ) {
        fallback = { ...notice, requested: requestSpeedFromFastMode(mode) };
      }
    };
    let notified = false;
    const notifyFallback = async () => {
      if (!fallback || notified) {
        return;
      }
      notified = true;
      try {
        await params.onFallback?.(fallback);
      } catch {
        log.warn("Speed fallback notice delivery failed.");
      }
    };
    const supported =
      params.policy.resolveSupportedSpeeds?.(params.policyContext) ??
      resolveSupportedRequestSpeeds({
        serviceTiers: params.policy.resolveServiceTiers?.(params.policyContext),
      });
    void (async () => {
      try {
        const opened = await runWithSpeedFallback({
          provider: model.provider,
          model: model.id,
          requested: requestSpeedFromFastMode(mode),
          supported,
          signal: options?.signal,
          onFallback: noteFallback,
          run: async (speed) => {
            const attemptStream = params.wrap({
              ...params.context,
              onSpeedFallback: noteFallback,
              extraParams: {
                ...params.context.extraParams,
                fastMode: fastModeFromRequestSpeed(speed),
              },
            });
            const source = await attemptStream(model, context, options);
            const iterator = source[Symbol.asyncIterator]();
            const pending: AssistantMessageEvent[] = [];
            while (true) {
              const next = await iterator.next();
              if (next.done) {
                return { source, iterator, pending };
              }
              if (
                next.value.type === "error" &&
                next.value.reason === "error" &&
                !hasOutputOrUsage(next.value.error)
              ) {
                await iterator.return?.();
                throw new RejectedSpeedStream(next.value);
              }
              pending.push(next.value);
              if (next.value.type !== "start" || hasOutputOrUsage(next.value.partial)) {
                return { source, iterator, pending };
              }
            }
          },
        });
        await notifyFallback();
        for (const event of opened.pending) {
          publish(event);
        }
        for (
          let next = await opened.iterator.next();
          !next.done;
          next = await opened.iterator.next()
        ) {
          publish(next.value);
        }
        output.end(await opened.source.result());
      } catch (error) {
        await notifyFallback();
        if (error instanceof RejectedSpeedStream) {
          output.push(error.event);
        } else {
          const record = asOptionalRecord(error);
          const aborted = options?.signal?.aborted || record?.name === "AbortError";
          const failure: AssistantMessage = {
            role: "assistant",
            content: latestMessage?.content ?? [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            timestamp: Date.now(),
            stopReason: aborted ? "aborted" : "error",
            errorMessage: error instanceof Error ? error.message : String(error),
            ...(typeof record?.code === "string" ? { errorCode: record.code } : {}),
            ...(typeof record?.name === "string" ? { errorType: record.name } : {}),
            usage: latestMessage?.usage ?? {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          };
          output.push({
            type: "error",
            reason: failure.stopReason === "aborted" ? "aborted" : "error",
            error: failure,
          });
        }
        output.end();
      }
    })();
    return output;
  };
  return Object.assign(wrapped, {
    preservesGenericCompatibility:
      original === params.context.streamFn || original.preservesGenericCompatibility,
  });
}
