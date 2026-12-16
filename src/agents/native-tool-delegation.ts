import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { WebSearchProviderToolExecutionContext } from "../plugins/web-provider-types.js";
import { runWebSearch } from "../web-search/runtime.js";
import { resolveCliBackendConfig } from "./cli-backends.js";

export type NativeToolDelegateBinding = {
  executor: { kind: "cli" | "web-search"; id: string };
  modelSelection: NonNullable<WebSearchProviderToolExecutionContext["modelSelection"]>;
};

export function resolveNativeToolDelegate(params: {
  config: OpenClawConfig;
  agentId: string;
  agentDir?: string;
  sessionKey?: string;
  toolName: string;
  timeoutMs: number;
  binding: NativeToolDelegateBinding;
}) {
  const { binding } = params;
  if (binding.executor.kind === "web-search") {
    return {
      execute: async (
        args: Record<string, unknown>,
        context?: WebSearchProviderToolExecutionContext,
      ) => {
        const result = await runWebSearch({
          config: params.config,
          agentDir: params.agentDir,
          providerId: binding.executor.id,
          nativeSearch: true,
          modelSelection: binding.modelSelection,
          args,
          signal: context?.signal,
          assertCurrent: context?.assertCurrent,
        });
        return result.result;
      },
    };
  }
  const backend = resolveCliBackendConfig(binding.executor.id, params.config, {
    agentId: params.agentId,
  });
  const definition = backend?.nativeToolDelegates?.[params.toolName];
  if (!backend || !definition) {
    throw new Error("The admitted native tool executor is no longer available");
  }
  return {
    execute: async (
      args: Record<string, unknown>,
      context?: WebSearchProviderToolExecutionContext,
    ) => {
      const { runNativeToolDelegate } = await import("./native-tool-delegation.runtime.js");
      return runNativeToolDelegate({
        ...params,
        modelSelection: binding.modelSelection,
        backend,
        definition,
        args,
        signal: context?.signal,
        assertCurrent: context?.assertCurrent,
      });
    },
  };
}
