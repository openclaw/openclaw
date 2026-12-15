import type { OpenClawConfig } from "../../config/types.js";

export function talkTranscriptionAuth(
  cfg: OpenClawConfig,
  provider: string,
  agentId: string | undefined,
  assertCurrent: () => void,
) {
  if (
    cfg.talk?.transcription?.provider?.trim().toLowerCase() !== provider ||
    !cfg.models?.providers?.[provider]?.apiKey
  ) {
    return { cfg };
  }
  return {
    cfg,
    resolveModelApiKey: async () => {
      assertCurrent();
      const { resolveTalkModelApiKey } = await import("./transcription-auth.runtime.js");
      const key = await resolveTalkModelApiKey(cfg, provider, agentId);
      assertCurrent();
      return key;
    },
  };
}
