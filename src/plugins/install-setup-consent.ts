import { randomUUID } from "node:crypto";
import type { PluginInstallSetupReview } from "../../packages/gateway-protocol/src/schema/plugin-install-setup.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { resolvePluginInstallRecordIntegrity } from "./capability-summary.js";
import { hashStableJson } from "./installed-plugin-index-hash.js";
import { ManagedPluginLifecycleError } from "./management-lifecycle-error.js";
import type { PluginManifestRecord } from "./manifest-registry.types.js";

export function reviewPluginInstallSetup(
  manifests: readonly PluginManifestRecord[],
  record: PluginInstallRecord,
  acknowledgement: string | undefined,
): PluginInstallRecord["installSetupRequests"] {
  const plugins = manifests.flatMap((manifest) =>
    manifest.installSetup
      ? [
          {
            pluginId: manifest.id,
            name: manifest.name ?? manifest.id,
            setup: manifest.installSetup,
          },
        ]
      : [],
  );
  if (!plugins.length) {
    if (acknowledgement !== undefined) {
      throw new ManagedPluginLifecycleError(
        "The reviewed installation setup changed. Start the install again to review the current package.",
        { installRejected: true },
      );
    }
    return undefined;
  }
  const integrity = resolvePluginInstallRecordIntegrity(record)?.integrity;
  if (!integrity) {
    throw new ManagedPluginLifecycleError(
      "This plugin’s setup needs a verified package. Install its published release instead of a linked or mutable folder.",
      { installRejected: true },
    );
  }
  const review: PluginInstallSetupReview = {
    reviewToken: hashStableJson({ integrity, plugins }),
    plugins,
  };
  if (acknowledgement !== review.reviewToken) {
    throw new ManagedPluginLifecycleError(
      "Review the downloads and settings included in this installation before continuing.",
      { installSetup: review, installRejected: true },
    );
  }
  return plugins.map(({ pluginId, setup }) => ({
    pluginId,
    requestId: randomUUID(),
    integrity,
    declarationHash: hashStableJson(setup),
  }));
}
