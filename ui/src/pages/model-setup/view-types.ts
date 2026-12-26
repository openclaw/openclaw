import type { renderProviderIcon } from "./model-setup-icon-loader.tsx";
import type { createModelSetup } from "./model-setup-owner.ts";
import type { ModelSetupDetection } from "./rpc.ts";

type ModelSetupOwnerView = ReturnType<ReturnType<typeof createModelSetup>["view"]>;
type IconProps = Parameters<typeof renderProviderIcon>[0];
type OptionalOwnerProps =
  | "detecting"
  | "preparedChoice"
  | "embedded"
  | "inlineCatalog"
  | "discoveryOpen"
  | "resultsBelow"
  | "onFeedback"
  | "onWizardDialog"
  | "agentLabel"
  | "credentialChoices"
  | "onClose"
  | "onDiscoveryOpen"
  | "onDiscoveryShown"
  | "cancellationNotice"
  | "activationUnresolved"
  | "onUseCurrentModel"
  | "onOpenSetupAssistant";

export type ModelSetupViewProps = Omit<
  ModelSetupOwnerView,
  OptionalOwnerProps | keyof IconProps | "detectionIdentity"
> &
  Partial<Pick<ModelSetupOwnerView, OptionalOwnerProps>> &
  IconProps & {
    detectionIdentity: () => ModelSetupDetection | undefined;
    wizardBusy?: boolean;
    revision?: () => unknown;
  };
