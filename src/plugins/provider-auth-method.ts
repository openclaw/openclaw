import { openUrl } from "../infra/browser-open.js";
import { isRemoteEnvironment } from "../infra/remote-env.js";
import type {
  ProviderAuthContext,
  ProviderAuthMethod,
  ProviderAuthResult,
} from "./provider-authentication.types.js";
import { createVpsAwareOAuthHandlers } from "./provider-oauth-flow.js";

export async function runProviderPluginAuthMethodUnpersisted(
  params: Omit<ProviderAuthContext, "oauth" | "openUrl" | "isRemote"> & {
    method: ProviderAuthMethod;
    isRemote?: boolean;
    openUrl?: (url: string) => Promise<boolean | void>;
    browserAuthorization?: ProviderAuthContext["oauth"]["authorize"];
  },
): Promise<ProviderAuthResult> {
  const openBrowser =
    params.openUrl ??
    (async (url: string): Promise<boolean | undefined> => {
      if (params.prompter.openUrl) {
        await params.prompter.openUrl(url);
        return undefined;
      }
      if (params.isRemote !== true) {
        return await openUrl(url);
      }
      return undefined;
    });
  const authorize = params.browserAuthorization;
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    params.assertCurrent?.();
  };
  assertCurrent();
  const result = await params.method.run({
    config: params.config,
    existingProfiles: params.existingProfiles,
    credentialOnly: params.credentialOnly,
    assertCurrent,
    env: params.env,
    agentDir: params.agentDir,
    workspaceDir: params.workspaceDir,
    prompter: params.prompter,
    runtime: params.runtime,
    signal: params.signal,
    opts: params.opts,
    secretInputMode: params.secretInputMode,
    allowSecretRefPrompt: params.allowSecretRefPrompt,
    isRemote: params.isRemote ?? isRemoteEnvironment(),
    openUrl: openBrowser,
    nodes: params.nodes,
    oauth: {
      createVpsAwareHandlers: (options) => createVpsAwareOAuthHandlers(options),
      ...(authorize ? { authorize } : {}),
    },
  });
  assertCurrent();
  return result;
}
