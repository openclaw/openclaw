import type { UpdateChannel } from "../../infra/update-channels.js";
import { isMainPackageTarget } from "../../infra/update-global.js";
import {
  isNodeOnlyUpdateInstallation,
  readNodeOnlyPendingTrial,
} from "../../update/installation-identity.js";
import { hasReleaseUpdateOwner } from "../../update/store.js";
import { normalizeTag } from "./shared.js";
import { readUpdateChannelConfig } from "./update-command-config.js";

/**
 * Mirrors the package routing decision in tryRunReleaseUpdateCommand for a real
 * (non-dry-run) update. Returns true when the update reaches the in-place
 * package path that runs the node service state guard.
 */
export async function packageUpdateUsesInPlaceRoute(params: {
  root: string;
  requestedChannel?: UpdateChannel | null;
  storedChannel?: UpdateChannel | null;
  tag?: string;
  env: NodeJS.ProcessEnv;
}): Promise<boolean> {
  const channelConfig =
    params.storedChannel === undefined ? await readUpdateChannelConfig(false) : undefined;
  const tagOverride = normalizeTag(params.tag);
  const storedChannel = params.storedChannel ?? channelConfig?.storedChannel;
  const switching = (params.requestedChannel ?? (tagOverride ? null : storedChannel)) === "dev";
  const owned = await hasReleaseUpdateOwner(params.env);
  if (!switching && isMainPackageTarget(tagOverride)) {
    // A resident launcher rejects main with its own message before preparation.
    return !owned;
  }
  if (owned) {
    if (switching) {
      return false;
    }
    return (await readNodeOnlyPendingTrial(params.root, params.env)) !== undefined;
  }
  return await isNodeOnlyUpdateInstallation(params.env);
}
