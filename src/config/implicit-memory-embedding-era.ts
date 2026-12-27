import type { OpenClawConfig } from "./types.openclaw.js";

export function usesImplicitMemoryEmbeddings(cfg: OpenClawConfig | undefined): boolean {
  return (
    cfg?.meta?.migrations?.explicitMemoryProvider !== true &&
    cfg?.meta?.lastTouchedVersion !== undefined
  );
}
