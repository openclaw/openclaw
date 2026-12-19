import { AsyncLocalStorage } from "node:async_hooks";
import type { DiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

type PluginForcedRetirementObserver = (pluginId: string, callTrace: DiagnosticTraceContext) => void;

const observers = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginForcedRetirementObservers"),
  () => new AsyncLocalStorage<PluginForcedRetirementObserver>(),
);

export function runWithPluginForcedRetirementObserver<T>(
  observer: PluginForcedRetirementObserver,
  run: () => T,
): T {
  return observers.run(observer, run);
}

export function capturePluginForcedRetirementObserver():
  | PluginForcedRetirementObserver
  | undefined {
  return observers.getStore();
}
