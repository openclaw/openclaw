import { fileURLToPath } from "node:url";
import {
  parseBrowserNativeHostOrigins,
  runBrowserNativeHost,
} from "./src/browser/extension-native-host.js";
import { encodeBrowserNativeResponse } from "./src/browser/extension-native-protocol.js";

function requiredArgument(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (!value) {
    throw new Error(`Missing ${name}`);
  }
  return value;
}

async function main(): Promise<void> {
  if (import.meta.url.includes("/releases/")) {
    try {
      const { holdPackageReleaseLeaseForModule } =
        await import("openclaw/plugin-sdk/process-runtime");
      holdPackageReleaseLeaseForModule(import.meta.url);
    } catch {}
  }
  const { callerOrigin, expectedOrigins } = parseBrowserNativeHostOrigins(process.argv.slice(2));
  const response = await runBrowserNativeHost({
    manifestPath: requiredArgument("--manifest"),
    launcherPath: requiredArgument("--launcher"),
    callerOrigin,
    expectedOrigins,
    input: process.stdin,
    buildPairing: async (boundProfile, authVersion) => {
      const { buildBrowserNativeHostPairing } =
        await import("./src/browser/extension-native-host.runtime.js");
      const profileIndex = process.argv.indexOf("--browser-profile");
      const profile = profileIndex >= 0 ? requiredArgument("--browser-profile") : undefined;
      return await buildBrowserNativeHostPairing(boundProfile ?? profile, authVersion);
    },
    ensureRelay: async (port) => {
      const { createPluginRuntimeProcessEntrypoint, resolveRuntimeWorkerUrl } =
        await import("openclaw/plugin-sdk/process-runtime");
      const { ensureBrowserNativeRelay } =
        await import("./src/browser/extension-native-host.runtime.js");
      return await ensureBrowserNativeRelay(
        port,
        fileURLToPath(
          resolveRuntimeWorkerUrl(
            createPluginRuntimeProcessEntrypoint("browserRelayDaemon", import.meta.url),
          ),
        ),
      );
    },
  });
  await new Promise<void>((resolve) => {
    process.stdout.write(encodeBrowserNativeResponse(response), () => resolve());
  });
}

void main().catch(() => {
  process.exitCode = 1;
});
