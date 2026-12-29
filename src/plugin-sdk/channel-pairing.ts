import type { ChannelId } from "../channels/plugins/types.public.js";
import { issuePairingChallenge } from "../pairing/pairing-challenge.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import { createScopedPairingAccess } from "./pairing-access.js";
export {
  createLoggedPairingApprovalNotifier,
  createPairingPrefixStripper,
  createTextPairingAdapter,
} from "../channels/plugins/pairing-adapters.js";
export {
  readChannelAllowFromStore,
  readChannelAllowFromStoreSync,
} from "../pairing/pairing-store.js";

type ScopedPairingAccess = ReturnType<typeof createScopedPairingAccess>;

export type ChannelPairingController = ScopedPairingAccess & {
  issueChallenge: (
    params: Omit<
      Parameters<typeof issuePairingChallenge>[0],
      "channel" | "accountId" | "upsertPairingRequest"
    >,
  ) => ReturnType<typeof issuePairingChallenge>;
};

export function createChannelPairingChallengeIssuer(params: {
  channel: ChannelId;
  accountId?: string;
  upsertPairingRequest: Parameters<typeof issuePairingChallenge>[0]["upsertPairingRequest"];
}) {
  return (
    challenge: Omit<
      Parameters<typeof issuePairingChallenge>[0],
      "channel" | "accountId" | "upsertPairingRequest"
    >,
  ) =>
    issuePairingChallenge({
      ...challenge,
      channel: params.channel,
      accountId: params.accountId,
      upsertPairingRequest: params.upsertPairingRequest,
    });
}

export function createChannelPairingController(params: {
  core: PluginRuntime;
  channel: ChannelId;
  accountId: string;
}): ChannelPairingController {
  const access = createScopedPairingAccess(params);
  return {
    ...access,
    issueChallenge: createChannelPairingChallengeIssuer({
      channel: params.channel,
      accountId: access.accountId,
      upsertPairingRequest: access.upsertPairingRequest,
    }),
  };
}
