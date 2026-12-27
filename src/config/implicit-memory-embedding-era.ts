import { hasEarlierMemoryEmbeddingIndex } from "./memory-embedding-index-evidence.js";
import type { OpenClawConfig } from "./types.openclaw.js";

const unstampedEvidence = new WeakMap<OpenClawConfig, boolean>();

export function usesImplicitMemoryEmbeddings(
  cfg: OpenClawConfig | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!cfg || cfg.meta?.migrations?.explicitMemoryProvider === true) {
    return false;
  }
  if (cfg.meta?.lastTouchedVersion !== undefined) {
    return true;
  }
  let evidence = unstampedEvidence.get(cfg);
  if (evidence === undefined) {
    evidence = hasEarlierMemoryEmbeddingIndex(cfg, env);
    unstampedEvidence.set(cfg, evidence);
  }
  return evidence;
}
