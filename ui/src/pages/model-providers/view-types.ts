import type { JSX } from "../../types/solid-elements.js";
import type { DefaultModelSelection, ModelProviderCard } from "./data.ts";
import type { DefaultModelsViewProps } from "./default-models-view.tsx";
import type { LoginProvider } from "./login-providers.ts";
import type { ModelProvidersOwner } from "./model-providers-controller.ts";
import type { ProviderProfilesViewProps } from "./profiles-view.tsx";

type SharedModelProvidersProps = Omit<DefaultModelsViewProps, "models" | "selection" | "message"> &
  ProviderProfilesViewProps;
type ModelProvidersOwnerProps = Omit<
  ReturnType<ModelProvidersOwner["viewProps"]>["props"],
  keyof SharedModelProvidersProps | "installedAgents" | "defaultModels" | "providerQuery"
>;

export type ModelProvidersViewProps = SharedModelProvidersProps & {
  [Key in keyof ModelProvidersOwnerProps]: ModelProvidersOwnerProps[Key] extends (
    ...args: infer Args
  ) => unknown
    ? (...args: Args) => void
    : ModelProvidersOwnerProps[Key];
} & {
  defaultModels: DefaultModelSelection;
  freeProvider?: { id: string; label: string };
  /** Undefined while the first-run search for AI on the Gateway is still running. */
  aiAlreadyFound: boolean | undefined;
  onStartFree?: () => void;
  loading: boolean;
  catalogDiscovering: boolean;
  catalogDiscoveryError: string | null;
  providerDetailsReady?: boolean;
  installedAgents: JSX.Element | typeof undefined;
  modelPull?: JSX.Element | typeof undefined;
  accountRecovery?: JSX.Element | typeof undefined;
  firstRunSetup?: (asksHowToStart: () => boolean, findingAi: () => boolean) => JSX.Element;
  firstRunUnresolved?: boolean;
  providerQuery?: string;
  catalogProviders: LoginProvider[];
  canConnect: (card: ModelProviderCard) => boolean;
  onCatalogConnect: (providerId: string) => void;
  discoverDisabled: boolean;
};
