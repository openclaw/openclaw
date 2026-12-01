import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { setAuthProfileDisplayName } from "../../agents/auth-profiles/display-name.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ProviderAuthProfile } from "../../plugins/types.js";
import type { RuntimeEnv } from "../../runtime.js";
import { WizardCancelledError, type WizardPrompter } from "../../wizard/prompts.js";
import { refreshProviderAuthAfterLogin } from "./auth-refresh.js";

/** Credentials are already saved; optional input or a failed rename cannot undo sign-in. */
export async function offerSavedAuthProfileName(
  savedProfiles: ProviderAuthProfile[],
  { profiles }: Pick<AuthProfileStore, "profiles">,
  {
    provider,
    prompter,
    config,
    runtime,
    agentId,
    agentDir,
    env,
    refreshAfterLogin,
    signal,
  }: {
    provider: { label: string };
    prompter: WizardPrompter;
    config: OpenClawConfig;
    runtime: RuntimeEnv;
    agentId: string;
    agentDir: string;
    env: NodeJS.ProcessEnv;
    refreshAfterLogin?: (agentId: string) => Promise<void>;
    signal?: AbortSignal;
  },
) {
  const [saved] = savedProfiles;
  if (savedProfiles.length !== 1 || !saved) {
    return;
  }
  const { profileId, credential } = saved;
  if (
    !prompter.optionalText ||
    signal?.aborted ||
    normalizeOptionalString(config.auth?.profiles?.[profileId]?.displayName) ||
    !Object.entries(profiles).some(
      ([id, existing]) => id !== profileId && existing.provider === credential.provider,
    )
  ) {
    return;
  }
  const existingLabel =
    normalizeOptionalString(credential.displayName) ?? normalizeOptionalString(credential.email);
  try {
    const displayName = normalizeOptionalString(
      await prompter.optionalText({
        message: `Name this ${provider.label} account (optional)`,
        initialValue: existingLabel ?? provider.label,
        placeholder: "e.g. Personal or Work",
        signal,
      }),
    );
    if (!displayName || displayName === existingLabel || signal?.aborted) {
      return;
    }
    const outcome = await setAuthProfileDisplayName({
      agentDir,
      profileId,
      displayName,
      preserveStateProfileIds: [...Object.keys(profiles), profileId],
      login: { credential, stateDir: env.OPENCLAW_STATE_DIR, signal },
    });
    if (outcome === "saved") {
      // Sign-in already published successfully or reported its own refresh outcome.
      await refreshProviderAuthAfterLogin({ agentId, refreshAfterLogin, runtime, signal }).catch(
        () => undefined,
      );
      return;
    }
  } catch (error) {
    if (error instanceof WizardCancelledError) {
      return;
    }
  }
  if (signal?.aborted) {
    return;
  }
  const warning =
    "The account is connected, but OpenClaw could not save its name. You can keep its current label or set a display name in OpenClaw config (auth.profiles.<profile-id>.displayName).";
  try {
    await (prompter.plain ? prompter.plain(warning, { optional: true }) : prompter.note(warning));
  } catch (error) {
    if (!(error instanceof WizardCancelledError)) {
      runtime.error(warning);
    }
  }
}
