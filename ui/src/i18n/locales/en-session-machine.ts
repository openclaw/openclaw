import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const copy = {
  sessionsView: {
    machineOffline: "Disconnected",
    machineId: "ID",
  },
} satisfies TranslationMap;

export const registerSessionMachineEnglish = Object.assign(
  () => Object.assign(en.sessionsView, copy.sessionsView),
  {
    catalog: copy,
  },
);
