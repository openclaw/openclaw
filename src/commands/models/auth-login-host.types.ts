import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ProviderAuthContext } from "../../plugins/provider-authentication.types.js";
import type { RuntimeEnv } from "../../runtime.js";
import type { WizardPrompter } from "../../wizard/prompts.js";

export type LoginOptions = {
  signal?: AbortSignal;
  assertCurrent?: () => void;
  /** A host running the login can publish credentials into its own runtime. */
  refreshAfterLogin?: (agentId: string) => Promise<void>;
  provider?: string;
  method?: string;
  profileId?: string;
  setDefault?: boolean;
  yes?: boolean;
  agent?: string;
  /** Discard cached provider profiles before starting a replacement login. */
  force?: boolean;
};

export type ModelsAuthLoginFlowOptions = LoginOptions & {
  ownerPluginId?: string;
  credentialOnly?: boolean;
  config?: OpenClawConfig;
  runtime: RuntimeEnv;
  prompter: WizardPrompter;
  env?: NodeJS.ProcessEnv;
  isRemote?: boolean;
  openUrl?: (url: string) => Promise<void>;
  browserAuthorization?: ProviderAuthContext["oauth"]["authorize"];
  nodes?: ProviderAuthContext["nodes"];
  beforePersistentEffect?: () => void | Promise<void>;
};
