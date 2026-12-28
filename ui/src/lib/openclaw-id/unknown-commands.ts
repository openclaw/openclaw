import { registerOpenClawIdEnglish } from "../../i18n/locales/en-openclaw-id.ts";
import { registerEnglishCatalog, t } from "../reactive/i18n.ts";

registerEnglishCatalog(registerOpenClawIdEnglish);

export const UNKNOWN_COMMANDS_GUIDE =
  "https://docs.openclaw.ai/cli/id#check-commands-that-are-still-running";

export function unknownCommandsText(count: number | null) {
  const key =
    count === null ? "uncheckedCommands" : count === 1 ? "unknownCommand" : "unknownCommands";
  return {
    label: t(`openclawId.${key}`, { count: String(count) }),
    detail: t(`openclawId.${key}Detail`),
    guide: t(`openclawId.${key}Guide`),
  };
}
