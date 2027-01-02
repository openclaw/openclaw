import type { ChannelsPairingRequest } from "../../api/types.ts";
import type { ChannelsState } from "../../lib/channels/index.ts";
import type { RuntimeConfigState } from "../../lib/config/config-state-model.ts";
import type { PluginListResult } from "../../lib/plugins/index.ts";
import type { createChannelSetup } from "./wizard-setup.ts";

export type ChannelSettingsPresentation = {
  has: (channelId: string) => boolean;
  sync: () => void;
  reset: (nativeEditor?: string) => void;
  attach: (channelId: string, container: HTMLElement) => () => void;
};

export type ChannelPairingPrompt = {
  kind: "approve" | "dismiss";
  request: ChannelsPairingRequest;
  notify: boolean;
  bootstrapCommandOwner: boolean;
  linkProfileId: string | null;
};

type ChannelPairingPromptPatch = Partial<
  Pick<ChannelPairingPrompt, "notify" | "bootstrapCommandOwner" | "linkProfileId">
>;

export type ChannelPairingLinkTargets = {
  selfProfileId: string | null;
  people: ReadonlyArray<{ id: string; label: string }>;
};

export type ChannelSaveFeedback = { channelId: string } & (
  | { kind: "error"; message: string }
  | { kind: "conflict"; paths: Array<Array<string | number>> }
  | { kind: "interrupted" }
  | { kind: "notSaved" }
);

export type ChannelsProps = {
  configEdits: ChannelsState["configEdits"];
  savingChannel: string | null;
  savedChannel: string | null;
  saveFeedback: ChannelSaveFeedback | null;
  mutationBusy?: Readonly<Partial<Record<"config" | "pairing" | "whatsapp" | "wizard", boolean>>>;
  channels: ChannelsState;
  connecting?: boolean;
  config: RuntimeConfigState;
  presentation: {
    readonly pluginCatalog: PluginListResult | null;
    readonly pluginIconUrls: Record<string, string>;
    readonly details: ChannelSettingsPresentation;
  };
  wizardHost: ReturnType<typeof createChannelSetup>;
  pairingChannelFilter: string | null;
  pairingAccountFilter: string | null;
  pairingPrompt: ChannelPairingPrompt | null;
  checkingPairing?: boolean;
  pairingNotice: string | null;
  canManagePairing: boolean;
  canAdmin: boolean;
  pairingLinkTargets: ChannelPairingLinkTargets | null;
  showAdvancedSettings: boolean;
  selectedChannel: string | null;
  onShowDetail: (channelId: string) => void;
  onCloseDetail: () => void;
  onStartSetup: (channelId: string | null) => void;
  onRefresh: (probe: boolean) => void;
  onPairingRefresh: () => void;
  onPairingRoot: (element: HTMLDivElement) => void;
  onPairingFilterChange: (channel: string | null, accountId: string | null) => void;
  onPairingReviewAccount: (channel: string, accountId: string) => void;
  onPairingApprove: (request: ChannelsPairingRequest) => void;
  onPairingDismiss: (request: ChannelsPairingRequest) => void;
  onPairingPromptChange: (patch: ChannelPairingPromptPatch) => void;
  onPairingPromptCancel: () => void;
  onPairingPromptConfirm: () => void;
  onWhatsAppStart: (force: boolean) => void | Promise<void>;
  onWhatsAppWait: () => void | Promise<void>;
  onWhatsAppLogout: (accountId: string) => void | Promise<void>;
  onShowAdvancedSettings: (enabled: boolean) => void;
  onConfigPatch: (channelId: string, path: Array<string | number>, value: unknown) => void;
  onConfigSave: (channelId: string) => void;
  onConfigDiscard: (channelId: string) => void;
  onConfigConflict: (channelId: string, choice: "keep" | "latest") => void;
};
