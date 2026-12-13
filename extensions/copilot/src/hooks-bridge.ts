import type { SessionConfig } from "@github/copilot-sdk";

type SdkSessionHooks = NonNullable<SessionConfig["hooks"]>;

interface CopilotHooksBridgeOptions {
  onUserPromptSubmitted?: (submission: { prompt: string; additionalContext?: string }) => void;
}

export interface CopilotHooksConfig extends Pick<
  SdkSessionHooks,
  | "onPreToolUse"
  | "onPreMcpToolCall"
  | "onPostToolUse"
  | "onPostToolUseFailure"
  | "onUserPromptSubmitted"
  | "onSessionStart"
  | "onSessionEnd"
  | "onErrorOccurred"
> {
  onHookError?: (info: { hookName: keyof SdkSessionHooks; error: unknown }) => void;
}

const DEFAULT_HOOK_ERROR_HANDLER: NonNullable<CopilotHooksConfig["onHookError"]> = ({
  hookName,
  error,
}) => {
  console.warn(`[copilot hooks-bridge] ${hookName} handler threw:`, error);
};

function isolate<TArgs extends readonly unknown[], TResult>(
  hookName: keyof SdkSessionHooks,
  handler: ((...args: TArgs) => TResult | Promise<TResult>) | undefined,
  onError: NonNullable<CopilotHooksConfig["onHookError"]>,
): ((...args: TArgs) => Promise<TResult | undefined>) | undefined {
  if (!handler) {
    return undefined;
  }
  return async (...args: TArgs) => {
    try {
      return await handler(...args);
    } catch (error) {
      try {
        onError({ hookName, error });
      } catch {}
      return undefined;
    }
  };
}

export function createHooksBridge(
  config?: CopilotHooksConfig,
  options?: CopilotHooksBridgeOptions,
): SdkSessionHooks | undefined {
  if (!config) {
    return undefined;
  }
  const onError = config.onHookError ?? DEFAULT_HOOK_ERROR_HANDLER;
  const hooks: SdkSessionHooks = {
    onPreToolUse: isolate("onPreToolUse", config.onPreToolUse, onError),
    onPreMcpToolCall: isolate("onPreMcpToolCall", config.onPreMcpToolCall, onError),
    onPostToolUse: isolate("onPostToolUse", config.onPostToolUse, onError),
    onPostToolUseFailure: isolate("onPostToolUseFailure", config.onPostToolUseFailure, onError),
    onSessionStart: isolate("onSessionStart", config.onSessionStart, onError),
    onSessionEnd: isolate("onSessionEnd", config.onSessionEnd, onError),
    onErrorOccurred: isolate("onErrorOccurred", config.onErrorOccurred, onError),
  };
  const userPrompt = isolate("onUserPromptSubmitted", config.onUserPromptSubmitted, onError);
  if (userPrompt) {
    hooks.onUserPromptSubmitted = async (input, invocation) => {
      const output = await userPrompt(input, invocation);
      try {
        options?.onUserPromptSubmitted?.({
          prompt: output?.modifiedPrompt ?? input.prompt,
          ...(output?.additionalContext ? { additionalContext: output.additionalContext } : {}),
        });
      } catch (error) {
        try {
          onError({ hookName: "onUserPromptSubmitted", error });
        } catch {}
      }
      return output;
    };
  }
  for (const key of Object.keys(hooks) as (keyof SdkSessionHooks)[]) {
    if (hooks[key] === undefined) {
      delete hooks[key];
    }
  }

  return Object.keys(hooks).length > 0 ? hooks : undefined;
}
