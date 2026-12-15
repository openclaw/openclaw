import { resolveDefaultAgentDir } from "../../agents/agent-scope-config.js";
import { ensureAuthProfileStoreAsync } from "../../agents/auth-profiles/store-runtime.js";
import { resolveProviderEntryApiKeyProfileReference } from "../../agents/model-auth-provider-config.js";
import {
  assertRuntimeProviderSecretOwnerAvailable,
  resolveManagedSecretRefRuntimeProviderAuth,
} from "../../agents/model-auth-runtime-config.js";
import type { OpenClawConfig } from "../../config/types.js";

export async function resolveTalkModelApiKey(cfg: OpenClawConfig, provider: string) {
  assertRuntimeProviderSecretOwnerAvailable({ cfg, provider });
  const managed = resolveManagedSecretRefRuntimeProviderAuth({ cfg, provider });
  if (managed) {
    return managed.mode === "api-key" ? managed.apiKey : undefined;
  }
  const store = await ensureAuthProfileStoreAsync(resolveDefaultAgentDir(cfg), {
    config: cfg,
    readOnly: true,
  });
  const binding = resolveProviderEntryApiKeyProfileReference({ cfg, provider, store });
  return binding.kind === "literal" ? binding.apiKey : undefined;
}
