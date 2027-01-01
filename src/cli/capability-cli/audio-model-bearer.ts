import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveSecretInputRef } from "../../config/types.secrets.js";
import type { ResolveModelBearerToken } from "../../media-understanding/provider-execution.js";
import { canResolveEnvSecretRefInReadOnlyPath } from "../../plugin-sdk/secret-ref-readonly.internal.js";

export function createAudioModelBearerResolver(
  config: OpenClawConfig,
  agentId: string,
  commandName: "infer audio transcribe" | "infer audio providers",
): ResolveModelBearerToken {
  return async (token, index) => {
    const { ref } = resolveSecretInputRef({ value: token, defaults: config.secrets?.defaults });
    if (!ref) {
      return token;
    }
    const { resolveCommandSecretRefsViaGateway } = await import("../command-secret-gateway.js");
    const path = `tools.media.models[${index}].request.auth.token`;
    const { resolvedConfig, targetStatesByPath } = await resolveCommandSecretRefsViaGateway({
      config,
      commandName,
      agentId,
      targetIds: new Set(["tools.media.models[].request.auth.token"]),
      allowedPaths: new Set([path]),
      ...(commandName === "infer audio providers"
        ? { mode: "read_only_status", allowLocalExecSecretRefs: false }
        : {}),
    });
    const auth = resolvedConfig.tools?.media?.models?.[index]?.request?.auth;
    const value = auth?.mode === "authorization-bearer" ? auth.token : token;
    const state = targetStatesByPath[path];
    const local =
      state === "resolved_local" ||
      (state === "resolved_gateway" &&
        ref.source === "env" &&
        canResolveEnvSecretRefInReadOnlyPath({ cfg: config, provider: ref.provider, id: ref.id }) &&
        process.env[ref.id] === value);
    return local && typeof value === "string" ? { localToken: value } : value;
  };
}
