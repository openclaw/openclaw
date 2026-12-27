import { resolveCodexManagedBundledMarketplaceSource } from "./computer-use-marketplace.js";
import { resolveCodexComputerUseServiceAppSourcePath } from "./computer-use-service.js";
import type { ProviderAuthAliasConfig } from "./config-contracts.js";
import type { MacOSDesktopCodexAppPathCandidate } from "./desktop-app-paths.js";

export async function resolveCompleteComputerUseArtifactCandidate(params: {
  config?: ProviderAuthAliasConfig;
  candidates: readonly MacOSDesktopCodexAppPathCandidate[];
  needsBundledMarketplace: boolean;
}): Promise<MacOSDesktopCodexAppPathCandidate | undefined> {
  for (const candidate of params.candidates) {
    if (
      params.needsBundledMarketplace &&
      !(await resolveCodexManagedBundledMarketplaceSource({ candidates: [candidate] }))
    ) {
      continue;
    }
    if (
      await resolveCodexComputerUseServiceAppSourcePath({
        config: params.config,
        sourceAppCandidates: candidate.computerUseServiceAppPaths,
      })
    ) {
      return candidate;
    }
  }
  return undefined;
}
