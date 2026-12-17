import type { OpenClawConfig } from "../../config/types.openclaw.js";

export async function commitNonInteractiveOnboardConfig(params: {
  nextConfig: OpenClawConfig;
  baseConfig: OpenClawConfig;
  baseHash?: string;
  reset?: boolean;
}): Promise<OpenClawConfig> {
  const { writeWizardConfigFile } = await import("../../wizard/setup.shared.js");
  return (
    await writeWizardConfigFile(params.nextConfig, {
      mergeBase: params.baseConfig,
      allowConfigSizeDrop: params.reset === true,
      ...(params.baseHash !== undefined ? { baseHash: params.baseHash } : {}),
    })
  ).nextConfig;
}
