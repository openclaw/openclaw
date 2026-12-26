import type { ApplicationContext } from "../../app/context.ts";
import type { NewSessionRouteData } from "./location.ts";
import type { PaletteSessionPreference } from "./preferences.ts";
import type { SubmissionOutcomeReason } from "./session-placement-recovery-state.ts";

export type DraftGatewaySnapshot = Readonly<{
  context: ApplicationContext | undefined;
  data: NewSessionRouteData | undefined;
  isConnected: boolean;
  isAdmin: boolean;
  cloudProfileId: string;
  pendingPlacement: Readonly<{
    sessionKey: string;
    gatewayUrl: string;
    recoveryScope: string;
  }>;
  agentsHydrated: boolean;
  runtimeId: string;
  agentId?: string;
}>;

export type DraftPreferenceOptions = {
  preferenceScope?: "palette";
  readPalettePreference?: () => PaletteSessionPreference | null;
};

export type DraftGatewayCallbacks = DraftPreferenceOptions & {
  readAgents: () => ApplicationContext["agents"] | undefined;
  changed: () => void;
  updateComplete: () => Promise<unknown>;
  onInvalidate: (resetHostSelection: boolean, outcome: SubmissionOutcomeReason) => void;
  onCloudProfileCleared: () => void;
  onCloudState: (error: string | null) => void;
  onPendingPlacementReset: () => void;
  onRecoveryReady: (gatewayUrl: string, recoveryScope: string) => void;
  onAdoptAgentDefaults: () => void;
  onExternalPreferencesChanged?: () => void;
};
