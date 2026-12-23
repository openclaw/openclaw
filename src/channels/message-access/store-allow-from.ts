import type { PairingChannel } from "../../pairing/pairing-store.types.js";
import type { ResolveChannelMessageIngressParams } from "./runtime-types.js";

async function readDefaultStore(provider: PairingChannel, accountId: string) {
  const { readChannelAllowFromStore } = await import("../../pairing/pairing-store.read.js");
  return readChannelAllowFromStore(provider, process.env, accountId);
}

/**
 * Read pairing-store allowlist entries when a direct-message policy permits
 * store fallback.
 */
export async function readChannelIngressStoreAllowFromForDmPolicy(params: {
  provider: PairingChannel;
  accountId: string;
  dmPolicy?: string | null;
  shouldRead?: boolean | null;
  readStore?: (provider: PairingChannel, accountId: string) => Promise<string[]>;
}): Promise<string[]> {
  if (
    params.shouldRead === false ||
    params.dmPolicy === "allowlist" ||
    params.dmPolicy === "open"
  ) {
    return [];
  }
  const readStore = params.readStore ?? readDefaultStore;
  return await readStore(params.provider, params.accountId).catch(() => []);
}

export async function readChannelIngressStoreAllowFrom(
  params: ResolveChannelMessageIngressParams,
): Promise<readonly (string | number)[]> {
  if (
    params.conversation.kind !== "direct" ||
    params.policy.dmPolicy === "allowlist" ||
    params.policy.dmPolicy === "open"
  ) {
    return [];
  }
  if (params.readStoreAllowFrom) {
    const entries = await params.readStoreAllowFrom({
      channelId: params.channelId,
      accountId: params.accountId,
      dmPolicy: params.policy.dmPolicy,
    });
    return entries ?? [];
  }
  return params.useDefaultPairingStore ? readDefaultStore(params.channelId, params.accountId) : [];
}
