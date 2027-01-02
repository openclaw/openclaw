import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { t } from "./i18n/index.js";
import type { WizardPrompter } from "./prompts.js";
import { resolveSetupSecretInputString } from "./setup.secret-input.js";

export async function resolveSetupLocalProbeSecret(params: {
  config: OpenClawConfig;
  prompter: WizardPrompter;
  key: "token" | "password";
  value: unknown;
  fallback: string | undefined;
}): Promise<string | undefined> {
  const field = `gateway.auth.${params.key}`;
  try {
    return (
      (await resolveSetupSecretInputString({
        config: params.config,
        value: params.value,
        path: field,
        env: process.env,
      })) || params.fallback
    );
  } catch (error) {
    await params.prompter.note(
      [t("wizard.setup.secretRefProbeFailed", { field }), formatErrorMessage(error)].join("\n"),
      t("wizard.gateway.auth"),
    );
    return params.fallback;
  }
}
