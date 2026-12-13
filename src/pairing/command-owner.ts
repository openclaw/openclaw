import {
  formatCommandOwnerFromChannelSender,
  formatCommandOwnerHint,
  hasConfiguredCommandOwners,
} from "../commands/doctor-command-owner.js";
import { readConfigFileSnapshotForWrite, replaceConfigFile } from "../config/config.js";
import type { PairingChannel } from "./pairing-store.types.js";

type PairingCommandOwnerBootstrapResult =
  | { status: "configured"; ownerEntry: string }
  | { status: "already-configured"; hint: string }
  | { status: "unavailable" };

/** Adds the approved sender as command owner only when no owner exists yet. */
export async function bootstrapCommandOwnerFromPairing(params: {
  channel: PairingChannel;
  accountId?: string;
  id: string;
}): Promise<PairingCommandOwnerBootstrapResult> {
  const ownerEntry = formatCommandOwnerFromChannelSender(params);
  if (!ownerEntry) {
    return { status: "unavailable" };
  }

  const { snapshot, writeOptions } = await readConfigFileSnapshotForWrite();
  if (hasConfiguredCommandOwners(snapshot.sourceConfig)) {
    return {
      status: "already-configured",
      hint: formatCommandOwnerHint({ ...params, cfg: snapshot.sourceConfig }),
    };
  }

  const nextConfig = {
    ...snapshot.sourceConfig,
    commands: {
      ...snapshot.sourceConfig.commands,
      ownerAllowFrom: [ownerEntry],
    },
  };
  await replaceConfigFile({
    sourceConfig: nextConfig,
    snapshot,
    writeOptions,
    afterWrite: { mode: "auto" },
  });
  return { ownerEntry, status: "configured" };
}
