import { bindStreamTimingContext } from "@openclaw/llm-core/event-stream";
import { AsyncContext } from "../shared/async-context.js";

type ModelTransportContext = {
  sessionKey?: string;
  runId?: string;
  requestId: string;
  onEndpoint?: (endpoint: string) => void;
  onInputDropped?: () => void;
  onBufferedResponse?: () => void;
  observeOutputTiming?: boolean;
  priority?: "interactive" | "background";
  onRateLimitWait?: (retryAt: number) => () => void;
  maxRetryDelayMs?: number;
  timeoutMs?: number;
  headersTimeoutMs?: number;
};

const unobserved = { observeOutputTiming: false } as const;
const modelTransportContext = new AsyncContext<ModelTransportContext | typeof unobserved>(
  Symbol.for("openclaw.modelTransportContext"),
);

bindStreamTimingContext(() => modelTransportContext.getStore());

export function withResultOnlyTiming<T>(run: () => T): T {
  const context = modelTransportContext.getStore();
  if (context?.observeOutputTiming !== undefined) {
    return run();
  }
  return modelTransportContext.run(
    context ? { ...context, observeOutputTiming: false } : unobserved,
    run,
  );
}

export function withModelTransportContext<T>(context: ModelTransportContext, run: () => T): T {
  return modelTransportContext.run(context, run);
}

export function getModelTransportContext(): ModelTransportContext | undefined {
  const context = modelTransportContext.getStore();
  return context && "requestId" in context ? context : undefined;
}

export function formatModelTransportContext(
  requestIdLabel: "requestId" | "clientRequestId" = "requestId",
): string {
  const context = getModelTransportContext();
  return context
    ? ` sessionKey=${JSON.stringify(context.sessionKey ?? "unknown")} runId=${JSON.stringify(context.runId ?? "unknown")} ${requestIdLabel}=${JSON.stringify(context.requestId)} requestNumber=${context.requestId.slice(context.requestId.lastIndexOf(":") + 1)}`
    : "";
}
