import type { ChannelsPairingRequest } from "../../api/types.ts";
import type {
  ConfigDirectoryEntry,
  ConfigDirectoryEntryKind,
} from "../../components/config-form.directory-picker.ts";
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
  /** The existing person the approving administrator says this sender is, if any. */
  linkProfileId: string | null;
};

type ChannelPairingPromptPatch = Partial<
  Pick<ChannelPairingPrompt, "notify" | "bootstrapCommandOwner" | "linkProfileId">
>;

/** People an administrator can link an approved sender to; `selfProfileId` is the approver. */
export type ChannelPairingLinkTargets = {
  selfProfileId: string | null;
  people: ReadonlyArray<{ id: string; label: string }>;
};

/** What the last Save of one channel reported; only that channel's dialog shows it. */
export type ChannelSaveFeedback = { channelId: string } & (
  | { kind: "error"; message: string }
  | { kind: "conflict"; paths: Array<Array<string | number>> }
  | { kind: "interrupted" }
  | { kind: "notSaved" }
);

export type ChannelsProps = {
  /** Unsaved form edits per channel; they reach the config only through Save. */
  configEdits: ChannelsState["configEdits"];
  savingChannel: string | null;
  savedChannel: string | null;
  saveFeedback: ChannelSaveFeedback | null;
  mutationBusy?: Readonly<Partial<Record<"config" | "pairing" | "whatsapp" | "wizard", boolean>>>;
  channels: ChannelsState;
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
  /** Live channel-directory search behind hint-marked id fields; absent when unavailable. */
  onDirectorySearch?: (
    channelId: string,
    kind: ConfigDirectoryEntryKind,
    query: string,
  ) => Promise<ConfigDirectoryEntry[]>;
  onConfigSave: (channelId: string) => void;
  onConfigDiscard: (channelId: string) => void;
  /** Keep the edits to fields changed elsewhere, or take the newer values; then save. */
  onConfigConflict: (channelId: string, choice: "keep" | "latest") => void;
};
