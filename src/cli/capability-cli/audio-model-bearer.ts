import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveSecretInputRef } from "../../config/types.secrets.js";
import type { ResolveModelBearerToken } from "../../media-understanding/provider-execution.js";

export function createAudioModelBearerResolver(
  config: OpenClawConfig,
  agentId: string,
  commandName: "infer audio transcribe" | "infer audio providers",
): ResolveModelBearerToken {
  return async (token, index) => {
    if (!resolveSecretInputRef({ value: token, defaults: config.secrets?.defaults }).ref) {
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
    return targetStatesByPath[path] === "resolved_local" && typeof value === "string"
      ? { localToken: value }
      : value;
  };
}
