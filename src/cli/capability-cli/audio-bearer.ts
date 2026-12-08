import type { OpenClawConfig } from "../../config/types.js";
import { resolveSecretInputRef, type SecretInput } from "../../config/types.secrets.js";
import type { ResolveAudioBearerToken } from "../../media-understanding/provider-execution.js";
import { formatConcreteConfigPath, readObjectPath } from "../../shared/dot-path.js";

export function createAudioBearerResolver(
  config: OpenClawConfig,
  agentId: string,
  commandName: "infer audio transcribe" | "infer audio providers",
): ResolveAudioBearerToken {
  const byPath = new Map<string, Promise<SecretInput>>();
  return async (token, ownerPath) => {
    if (!resolveSecretInputRef({ value: token, defaults: config.secrets?.defaults }).ref) {
      return token;
    }
    const segments = [...ownerPath, "request", "auth", "token"];
    const path = formatConcreteConfigPath(segments, config);
    let pending = byPath.get(path);
    if (!pending) {
      pending = import("../command-config-resolution.js").then(
        async ({ resolveCommandConfigWithSecrets }) => {
          const { resolvedConfig } = await resolveCommandConfigWithSecrets({
            config,
            agentId,
            commandName,
            targetIds: new Set([
              "models.providers.*.request.auth.token",
              "tools.media.audio.request.auth.token",
              "tools.media.models[].request.auth.token",
            ]),
            allowedPaths: new Set([path]),
            ...(commandName === "infer audio providers"
              ? {
                  mode: "read_only_status",
                  allowLocalExecSecretRefs: false,
                  scrubUnresolvedSecretRefs: false,
                }
              : {}),
          });
          const value = readObjectPath(resolvedConfig, segments);
          return typeof value === "string" ? value : token;
        },
      );
      byPath.set(path, pending);
    }
    return pending;
  };
}
