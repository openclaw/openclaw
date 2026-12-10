import { registerAccessEnglish } from "../../i18n/locales/en-access.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";

registerEnglishCatalog(registerAccessEnglish);

/** The Access page's translated role and sandbox copy. */
export function roleText(key: string, params?: Record<string, string>): string {
  return t(`accessPage.${key}`, params);
}

export function inviteEmailNotice(): string {
  return t("accessPage.inviteEmailNotice");
}
