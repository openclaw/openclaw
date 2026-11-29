import { registerPreferencesEnglish } from "../../i18n/locales/en-preferences.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";

registerEnglishCatalog(registerPreferencesEnglish);

export const GATEWAY_COMMAND_DEFAULTS_ID = "gateway-command-defaults";

const EXEC_POLICY_VALUES = new Set(["deny", "allowlist", "ask", "auto", "full", "unknown"]);

export function gatewayCommandDefaults(policy: string) {
  const known = EXEC_POLICY_VALUES.has(policy);
  return {
    title: t("quickSettings.security.execPolicy"),
    value: known ? t(`quickSettings.security.execPolicyValue.${policy}`) : policy,
    description:
      known && policy !== "unknown"
        ? t(`quickSettings.security.execPolicyDescription.${policy}`)
        : undefined,
  };
}
