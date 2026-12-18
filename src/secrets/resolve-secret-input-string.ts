import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  normalizeSecretInputString,
  parseSecretRef,
  type SecretRef,
} from "../config/types.secrets.js";

export async function materializeSecretInput(params: {
  config: OpenClawConfig;
  value: unknown;
  env: NodeJS.ProcessEnv;
  normalize?: (value: unknown) => string | undefined;
  onResolveRefError?: (error: unknown, ref: SecretRef) => never;
}): Promise<string | undefined> {
  const normalize = params.normalize ?? normalizeSecretInputString;
  const ref = parseSecretRef(params.value, params.config.secrets?.defaults);
  if (!ref) {
    return normalize(params.value);
  }

  let resolved: string;
  try {
    const { resolveSecretRefString } = await import("./resolve.js");
    resolved = await resolveSecretRefString(ref, {
      config: params.config,
      env: params.env,
    });
  } catch (error) {
    if (params.onResolveRefError) {
      return params.onResolveRefError(error, ref);
    }
    throw error;
  }
  return normalize(resolved);
}
