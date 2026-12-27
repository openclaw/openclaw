import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import type { WizardPrompter } from "./prompts.js";

export function desktopPrompter(prompter: WizardPrompter, signal?: AbortSignal): WizardPrompter {
  if (!signal) {
    return prompter;
  }
  return {
    ...prompter,
    note: (...args) => racePromiseWithAbortSignal(() => prompter.note(...args), signal),
    select: (question) => racePromiseWithAbortSignal(() => prompter.select(question), signal),
  };
}
