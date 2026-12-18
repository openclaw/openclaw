import type { SandboxWorkspacePreparation } from "../../../../src/shared/sandbox-workspace-preparation.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { NativeDeviceSettingsCapability } from "../../app/native-device-settings.ts";
import type { ApplicationUpdateOverlaySnapshot } from "../../app/overlays-types.ts";

export const UPDATES_CHANNELS = ["stable", "beta", "dev", "extended-stable"] as const;
export type UpdatesChannel = (typeof UPDATES_CHANNELS)[number];

export type UpdatesCommandPresentation = {
  retired: Promise<void>;
  isCurrent: () => boolean;
};

export type UpdatesViewProps = {
  update: ApplicationUpdateOverlaySnapshot;
  sandboxWorkspacePreparation?: SandboxWorkspacePreparation;
  statusRead: Promise<boolean> | null;
  commandScope?: object;
  historyClient?: GatewayBrowserClient | null;
  captureCommandPresentation: () => UpdatesCommandPresentation;
  nativeDeviceSettings?: NativeDeviceSettingsCapability | null;
  configObject: Record<string, unknown>;
  gatewayVersion: string | null;
  gatewayBuildId?: string | null;
  controlUiCommit: string | null;
  connected: boolean;
  configBusy: boolean;
  canAdmin: boolean;
  canUpdate: boolean;
  canCheckStatus: boolean;
  canHoldUpdate: boolean;
  canReport: boolean;
  canDiagnose: boolean;
  updateBusy: boolean;
  nowMs?: number;
  onChannelChange: (channel: UpdatesChannel) => void;
  onUpdateChecksChange: (enabled: boolean) => void;
  onAutomaticUpdatesChange: (enabled: boolean) => void;
  onAutomaticScheduleChange: (expression: string | undefined) => void;
  onUpdateNow: () => Promise<void>;
  onHoldUpdate: () => Promise<boolean>;
  onCheckStatus: () => Promise<boolean>;
  onReportFailure: (attemptId: string) => Promise<void>;
  onDiagnoseFailure: (attemptId: string) => void;
};
