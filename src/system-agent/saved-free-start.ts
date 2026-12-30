import { resolveAmbientOwnerAgentId } from "../agents/agent-scope-config.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import {
  loadAuthProfileStoreWithoutExternalProfilesAsync,
  resolvePersistedAuthProfileOwnerAgentDirAsync,
} from "../agents/auth-profiles/store-runtime.js";
import { hasRejectedSetupSignIn } from "../agents/auth-profiles/usage-state.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  resolveManifestDeclaredProviderAuthChoices,
  type ProviderAuthChoiceMetadata,
} from "../plugins/provider-auth-choices.js";
import type { WizardPrompter } from "../wizard/prompts.js";
import { promptCheckSavedFreeSignIn } from "../wizard/saved-free-sign-in.js";
import { toSavedAuthSetupKind, type SavedAuthSetupInferenceKind } from "./setup-inference-core.js";

type FreeStartParams = { config: OpenClawConfig; agentId?: string };

async function findPendingAccount(
  params: FreeStartParams & { choice: ProviderAuthChoiceMetadata },
): Promise<SavedAuthSetupInferenceKind | undefined> {
  const { choice, config } = params;
  const agentDir = resolveAgentDir(config, resolveAmbientOwnerAgentId(config, params.agentId));
  const store = await loadAuthProfileStoreWithoutExternalProfilesAsync(agentDir);
  const pending = Object.entries(store.profiles)
    .filter(
      ([, { setup }]) =>
        setup?.authChoice === choice.choiceId && setup.pluginId === choice.pluginId,
    )
    .map(([profileId]) => profileId);
  // Inherited accounts are listed last, so this agent's own newest one goes first.
  let newest = pending.at(-1);
  for (const profileId of pending.toReversed()) {
    if (await resolvePersistedAuthProfileOwnerAgentDirAsync({ agentDir, profileId })) {
      newest = profileId;
      break;
    }
  }
  return newest && !hasRejectedSetupSignIn(store, newest)
    ? toSavedAuthSetupKind(newest)
    : undefined;
}

function findFreeChoice(params: FreeStartParams & { authChoice: string }) {
  return resolveManifestDeclaredProviderAuthChoices({
    config: params.config,
    includeUntrustedWorkspacePlugins: false,
    includeWorkspacePlugins: false,
  }).find((entry) => entry.onboardingFree && entry.choiceId === params.authChoice);
}

/** The account an earlier free start saved, unless the provider refused it. */
export async function findSavedFreeStart(
  params: FreeStartParams & { authChoice: string },
): Promise<SavedAuthSetupInferenceKind | undefined> {
  const choice = findFreeChoice(params);
  return choice && (await findPendingAccount({ ...params, choice }));
}

/** Starting free again can check the account it already saved instead of saving another one. */
export async function askForSavedFreeStart(
  params: FreeStartParams & {
    choice: ProviderAuthChoiceMetadata;
    prompter: Pick<WizardPrompter, "select">;
  },
): Promise<SavedAuthSetupInferenceKind | undefined> {
  const { choice, prompter } = params;
  const saved = await findPendingAccount(params);
  if (!saved) {
    return undefined;
  }
  const checkSaved = await promptCheckSavedFreeSignIn(prompter, {
    provider: choice.groupLabel ?? choice.choiceLabel,
  });
  return checkSaved ? saved : undefined;
}

export async function askForSavedFreeStartChoice(
  params: FreeStartParams & { authChoice: string; prompter: Pick<WizardPrompter, "select"> },
): Promise<SavedAuthSetupInferenceKind | undefined> {
  const choice = findFreeChoice(params);
  return choice && (await askForSavedFreeStart({ ...params, choice }));
}
