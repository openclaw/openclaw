import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type { QaProviderMode } from "./model-selection.js";
import { getQaProvider } from "./providers/index.js";
import type { QaSuiteRuntimeEnv } from "./suite-runtime-types.js";

export function resolveQaLiveTurnTimeoutMs(
  profile: {
    cfg?: QaSuiteRuntimeEnv["cfg"];
    providerMode: QaProviderMode;
    primaryModel: string;
    alternateModel: string;
  },
  fallbackMs: number,
  modelRef = profile.primaryModel,
) {
  return resolveTimeoutMs(
    "plugin.qa-lab.live-turn",
    getQaProvider(profile.providerMode).resolveTurnTimeoutMs({
      modelRef,
      fallbackMs,
    }),
    profile.cfg,
  );
}
