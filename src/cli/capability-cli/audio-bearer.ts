import type { OpenClawConfig } from "../../config/types.js";
import { resolveSecretInputRef } from "../../config/types.secrets.js";
import type { ResolveAudioBearerToken } from "../../media-understanding/provider-execution.js";
import type { SecretRefResolveCache } from "../../secrets/resolve.js";

export function createAudioBearerResolver(
  config: OpenClawConfig,
  agentId: string,
  commandName: "infer audio transcribe" | "infer audio providers",
): ResolveAudioBearerToken {
  const localCache: SecretRefResolveCache = {};
  return async (token, modelIndex) => {
    const { ref } = resolveSecretInputRef({ value: token, defaults: config.secrets?.defaults });
    if (!ref) {
      return token;
    }
    const inspect = commandName === "infer audio providers";
    if (modelIndex === undefined) {
      // The local config supplies the inherited endpoint. A Gateway snapshot can own
      // a different endpoint and credential at the same config path.
      if (inspect && ref.source === "exec") {
        return token;
      }
      const { resolveSecretRefString } = await import("../../secrets/resolve.js");
      return resolveSecretRefString(ref, { config, cache: localCache });
    }
    const { resolveCommandConfigWithSecrets } = await import("../command-config-resolution.js");
    const { resolvedConfig } = await resolveCommandConfigWithSecrets({
      config,
      agentId,
      commandName,
      targetIds: new Set(["tools.media.models[].request.auth.token"]),
      allowedPaths: new Set([`tools.media.models[${modelIndex}].request.auth.token`]),
      ...(inspect
        ? {
            mode: "read_only_status",
            allowLocalExecSecretRefs: false,
            scrubUnresolvedSecretRefs: false,
          }
        : {}),
    });
    const auth = resolvedConfig.tools?.media?.models?.[modelIndex]?.request?.auth;
    return auth?.mode === "authorization-bearer" ? auth.token : token;
  };
}
