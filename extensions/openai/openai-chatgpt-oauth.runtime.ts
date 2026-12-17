import type { ProviderAuthContext } from "openclaw/plugin-sdk/plugin-entry";
import type { OAuthCredentials } from "openclaw/plugin-sdk/provider-oauth-runtime";
import { ensureGlobalUndiciEnvProxyDispatcher } from "openclaw/plugin-sdk/runtime-env";
import { loginOpenAICodex } from "./openai-chatgpt-oauth-flow.runtime.js";

const manualInputPromptMessage =
  "Sign in in your browser. If it does not finish on its own, paste the address from its address bar.";

export async function loginOpenAICodexOAuth(params: {
  prompter: ProviderAuthContext["prompter"];
  runtime: ProviderAuthContext["runtime"];
  oauth: ProviderAuthContext["oauth"];
  isRemote: boolean;
  openUrl: (url: string) => Promise<void>;
  signal?: AbortSignal;
  assertCurrent?: () => void;
  onManualCodeInput?: () => Promise<string>;
  localBrowserMessage?: string;
}): Promise<OAuthCredentials | null> {
  const { prompter, runtime, isRemote, openUrl, localBrowserMessage } = params;

  ensureGlobalUndiciEnvProxyDispatcher();

  const progress = prompter.progress("Starting sign-in…");
  let progressActive = true;
  const spin = {
    update: (...args: Parameters<typeof progress.update>) => {
      if (progressActive) {
        progress.update(...args);
      }
    },
    stop: (message?: string) => {
      if (progressActive) {
        progressActive = false;
        progress.stop(message);
      }
    },
  };
  const manualPromptAbort = new AbortController();
  try {
    const { onAuth, onPrompt } = params.oauth.createVpsAwareHandlers({
      isRemote,
      prompter,
      runtime,
      spin,
      openUrl,
      localBrowserMessage: localBrowserMessage ?? "Sign in to ChatGPT in your browser…",
      manualPromptSignal: manualPromptAbort.signal,
    });
    const creds = await loginOpenAICodex({
      onAuth,
      onProgress: (message, reason) => {
        if (progressActive || reason) {
          progress.update(message, reason);
        }
      },
      onManualCodeInput:
        params.onManualCodeInput ??
        ((signal) => onPrompt({ message: manualInputPromptMessage }, signal)),
      signal: params.signal,
      assertCurrent: params.assertCurrent,
    });
    manualPromptAbort.abort();
    runtime.log("ChatGPT sign-in complete");
    return creds;
  } finally {
    spin.stop();
    manualPromptAbort.abort();
  }
}
