import { runBundledPluginAssetHooks } from "./bundled-plugin-assets.mts";

export async function preparePackagedPluginAssets(rootDir: string): Promise<void> {
  await runBundledPluginAssetHooks({ phase: "package", rootDir });
}
