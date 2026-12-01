import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { setAuthProfileDisplayName } from "../../agents/auth-profiles/display-name.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ProviderAuthProfile } from "../../plugins/types.js";
import type { RuntimeEnv } from "../../runtime.js";
import { WizardCancelledError, type WizardPrompter } from "../../wizard/prompts.js";

/** Credentials are already saved; optional input or a failed rename cannot undo sign-in. */
export async function offerSavedAuthProfileName(
  { profileId, credential }: ProviderAuthProfile,
  { profiles }: Pick<AuthProfileStore, "profiles">,
  {
    provider,
    prompter,
    config,
    runtime,
    agentDir,
    env,
    signal,
  }: {
    provider: { label: string };
    prompter: WizardPrompter;
    config: OpenClawConfig;
    runtime: RuntimeEnv;
    agentDir: string;
    env: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  },
) {
  if (
    !prompter.optionalText ||
    signal?.aborted ||
    normalizeOptionalString(config.auth?.profiles?.[profileId]?.displayName) ||
    !Object.entries(profiles).some(
      ([id, saved]) => id !== profileId && saved.provider === credential.provider,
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
