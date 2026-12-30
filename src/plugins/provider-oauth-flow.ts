import { formatErrorMessage } from "../infra/errors.js";
import { parseOAuthAuthorizationInput } from "../plugin-sdk/provider-oauth-runtime.js";
import type { RuntimeEnv } from "../runtime.js";
import type { WizardPrompter, WizardProgress } from "../wizard/prompts.js";

type OAuthPrompt = { message: string; placeholder?: string };

export function createVpsAwareOAuthHandlers(params: {
  isRemote: boolean;
  prompter: WizardPrompter;
  runtime: RuntimeEnv;
  spin: WizardProgress;
  openUrl: (url: string) => Promise<unknown>;
  localBrowserMessage: string;
  /** @deprecated Unused: onPrompt carries the prompt message. Kept for shipped plugin calls. */
  manualPromptMessage?: string;
  manualPromptSignal?: AbortSignal;
}): {
  onAuth: (event: { url: string }) => Promise<void>;
  onPrompt: (prompt: OAuthPrompt, signal?: AbortSignal) => Promise<string>;
} {
  let authUrl: URL | undefined;
  const promptForAuthorization = (prompt: OAuthPrompt, signal?: AbortSignal) => {
    const redirectUri = authUrl?.searchParams.get("redirect_uri");
    const signals = [params.manualPromptSignal, signal].filter((value) => value !== undefined);
    return params.prompter.text({
      message: prompt.message,
      placeholder:
        prompt.placeholder ?? (redirectUri ? `${redirectUri}?code=...&state=...` : undefined),
      ...(signals.length > 0 ? { signal: AbortSignal.any(signals) } : {}),
      validate: (value) => {
        try {
          parseOAuthAuthorizationInput(value, {
            state: authUrl?.searchParams.get("state") ?? undefined,
            signInUrl: authUrl?.href,
          });
          return undefined;
        } catch (error) {
          return formatErrorMessage(error);
        }
      },
    });
  };

  return {
    onAuth: async ({ url }) => {
      authUrl = URL.parse(url) ?? undefined;
      params.spin.stop(params.isRemote ? "Sign-in link ready" : params.localBrowserMessage);
      params.runtime.log(
        params.isRemote ? `\nOpen this URL in your LOCAL browser:\n\n${url}\n` : `Open: ${url}`,
      );
      await params.openUrl(url);
    },
    onPrompt: async (prompt, signal) => await promptForAuthorization(prompt, signal),
  };
}
