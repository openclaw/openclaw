import type { ContextEngine, ContextEngineRuntimeContext } from "../../context-engine/types.js";
import {
  attachCompactionAccountingRecorder,
  readCompactionAccountingRecorder,
} from "../embedded-agent-runner/run/compaction-accounting-bridge.js";
import { getGatewayToolCallerIdentity } from "../tools/gateway-caller-context.js";

export async function assembleContextEngine(
  engine: ContextEngine,
  input: Parameters<ContextEngine["assemble"]>[0],
  abortSignal?: AbortSignal,
  beforePrompt?: () => Promise<void>,
) {
  abortSignal?.throwIfAborted();
  if (input.prompt !== undefined && beforePrompt) {
    await beforePrompt();
  }
  const llm = input.runtimeContext?.llm;
  if (!llm || engine.info.id === "legacy") {
    const result = await engine.assemble(input);
    abortSignal?.throwIfAborted();
    return result;
  }
  const watchdog = getGatewayToolCallerIdentity()?.watchdogAttempt;
  const lifetime = new AbortController();
  const assemblySignal = abortSignal
    ? AbortSignal.any([abortSignal, lifetime.signal])
    : lifetime.signal;
  const runtimeContext: ContextEngineRuntimeContext = {
    ...input.runtimeContext,
    llm: {
      async complete(request) {
        const signal = request.signal
          ? AbortSignal.any([request.signal, assemblySignal])
          : assemblySignal;
        signal.throwIfAborted();
        const result = await llm.complete({ ...request, signal });
        signal.throwIfAborted();
        if (
          result.text.trim() &&
          (result.stopReason === undefined || result.stopReason === "stop")
        ) {
          watchdog?.progress("semantic", "context_engine:assembly_completion");
        }
        return result;
      },
    },
  };
  const recorder = readCompactionAccountingRecorder(input.runtimeContext);
  if (recorder) {
    attachCompactionAccountingRecorder(runtimeContext, recorder);
  }
  try {
    const result = await engine.assemble({ ...input, runtimeContext });
    abortSignal?.throwIfAborted();
    return result;
  } finally {
    lifetime.abort();
  }
}
