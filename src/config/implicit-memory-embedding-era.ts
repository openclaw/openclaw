import {
  hasEarlierMemoryEmbeddingIndex,
  usesSqliteAgentStore,
} from "./memory-embedding-index-evidence.js";
import type { OpenClawConfig } from "./types.openclaw.js";

const unstampedEvidence = new WeakMap<OpenClawConfig, Promise<boolean>>();

export function implicitMemoryEmbeddingDefault(cfg: OpenClawConfig): boolean | undefined {
  if (cfg.meta?.migrations?.explicitMemoryProvider === true) {
    return false;
  }
  return cfg.meta?.lastTouchedVersion !== undefined || !usesSqliteAgentStore(cfg)
    ? true
    : undefined;
}

export async function usesImplicitMemoryEmbeddings(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const known = implicitMemoryEmbeddingDefault(cfg);
  if (known !== undefined) {
    return known;
  }
  let evidence = unstampedEvidence.get(cfg);
  if (evidence === undefined) {
    evidence = hasEarlierMemoryEmbeddingIndex(cfg, env);
    unstampedEvidence.set(cfg, evidence);
  }
  return evidence;
}
