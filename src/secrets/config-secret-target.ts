import { isNonSecretApiKeyMarker } from "../agents/model-auth-markers.js";
import { getConfigResolutionFacts, resolveConfigSecretRef } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { coerceSecretRef, type SecretRef } from "../config/types.secrets.js";
import { isMcpHeaderSecretPath } from "./mcp-secret-values.js";
import { isLikelySensitiveModelProviderHeaderName } from "./model-provider-header-policy.js";
import { hasConfiguredPlaintextSecretValue } from "./secret-value.js";
import type { DiscoveredConfigSecretTarget } from "./target-registry-types.js";

/** Classifies authored config credentials for Doctor and secrets audit. */
export function classifyConfigSecretTarget(
  config: OpenClawConfig,
  target: DiscoveredConfigSecretTarget,
): { ref: SecretRef | null; plaintext: boolean } {
  if (!target.entry.includeInAudit) {
    return { ref: null, plaintext: false };
  }
  const defaults = config.secrets?.defaults;
  const mcpHeader = isMcpHeaderSecretPath(target.pathSegments);
  const inlineRef =
    mcpHeader && typeof target.value === "string" && getConfigResolutionFacts(config) === null
      ? null
      : resolveConfigSecretRef({
          config,
          path: target.path,
          value: target.value,
          defaults,
          includeResolved: true,
        });
  return {
    ref: coerceSecretRef(target.refValue, defaults) ?? inlineRef,
    plaintext:
      inlineRef === null &&
      hasConfiguredPlaintextSecretValue(target.value, target.entry.expectedResolvedValue) &&
      !(
        (target.entry.id === "models.providers.*.headers.*" || mcpHeader) &&
        !isLikelySensitiveModelProviderHeaderName(target.pathSegments.at(-1) ?? "")
      ) &&
      !(
        target.entry.id === "models.providers.*.apiKey" &&
        typeof target.value === "string" &&
        isNonSecretApiKeyMarker(target.value)
      ),
  };
}
