import { formatErrorMessage } from "../infra/errors.js";
import { parseOAuthAuthorizationInput } from "../plugin-sdk/provider-oauth-runtime.js";
import type { RuntimeEnv } from "../runtime.js";
import type { WizardPrompter, WizardProgress } from "../wizard/prompts.js";

/** Prompt payload used when OAuth flow code entry needs user input. */
type OAuthPrompt = { message: string; placeholder?: string };

/**
 * Creates browser sign-in callbacks: onAuth shows the link (and opens the browser where this host
 * can), onPrompt asks for the address the browser ended on. Callers race onPrompt against their
 * loopback listener on every host, so a browser on another computer can always finish sign-in.
 * `isRemote` changes only the wording.
 */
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
  // Plain text: PKCE makes the pasted code useless to anyone without this attempt's verifier.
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
      // The paste prompt follows at once; a running spinner would draw over it.
      params.spin.stop(params.isRemote ? "Sign-in link ready" : params.localBrowserMessage);
      // Terminal sign-in has no browser link of its own; the Gateway carries the URL on the step.
      params.runtime.log(
        params.isRemote ? `\nOpen this URL in your LOCAL browser:\n\n${url}\n` : `Open: ${url}`,
      );
      await params.openUrl(url);
    },
    onPrompt: async (prompt, signal) => await promptForAuthorization(prompt, signal),
  };
}
