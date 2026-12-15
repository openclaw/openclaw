import type { UpdateChannel } from "../../infra/update-channels.js";
import { isMainPackageTarget } from "../../infra/update-global.js";
import {
  isNodeOnlyUpdateInstallation,
  readNodeOnlyPendingTrial,
} from "../../update/installation-identity.js";
import { hasReleaseUpdateOwner, type Trial } from "../../update/store.js";
import { normalizeTag } from "./shared.js";
import { readUpdateChannelConfig } from "./update-command-config.js";

export type ReleaseUpdateRoute = {
  kind: "prepared-release" | "in-place" | "resident-launcher";
  releaseRoute: boolean;
  switching: boolean;
  owned: boolean;
  nodeOnlyTrial?: Trial;
};

export async function resolveUpdateReleaseRoute(params: {
  installKind: "git" | "package" | "unknown";
  root: string;
  requestedChannel?: UpdateChannel | null;
  storedChannel?: UpdateChannel | null;
  tag?: string;
  env: NodeJS.ProcessEnv;
  resumeHistoricalDev?: boolean;
}): Promise<ReleaseUpdateRoute> {
  const channelConfig =
    params.storedChannel === undefined ? await readUpdateChannelConfig(false) : undefined;
  const tagOverride = normalizeTag(params.tag);
  const storedChannel =
    params.storedChannel !== undefined ? params.storedChannel : channelConfig?.storedChannel;
  const switching =
    params.installKind === "package" &&
    (params.requestedChannel ?? (tagOverride ? null : storedChannel)) === "dev";
  const releaseRoute =
    (params.installKind === "package" && (switching || !isMainPackageTarget(tagOverride))) ||
    (params.installKind === "git" && params.requestedChannel !== "extended-stable");
  const owned = await hasReleaseUpdateOwner(params.env);
  if (!releaseRoute) {
    return {
      kind: owned ? "resident-launcher" : "in-place",
      releaseRoute,
      switching,
      owned,
    };
  }
  if (!params.resumeHistoricalDev && params.installKind === "package") {
    const nodeOnlyTrial =
      owned && !switching ? await readNodeOnlyPendingTrial(params.root, params.env) : undefined;
    if (owned ? nodeOnlyTrial : await isNodeOnlyUpdateInstallation(params.env)) {
      return { kind: "in-place", releaseRoute, switching, owned, nodeOnlyTrial };
    }
    return {
      kind: "prepared-release",
      releaseRoute,
      switching,
      owned,
      ...(nodeOnlyTrial ? { nodeOnlyTrial } : {}),
    };
  }
  return { kind: "prepared-release", releaseRoute, switching, owned };
}
