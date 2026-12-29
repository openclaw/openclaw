import type { WizardNextResult, WizardStep } from "../../packages/gateway-protocol/src/index.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { sleep } from "../utils/sleep.js";
import type { WizardPrompter } from "../wizard/prompts.js";

export const GATEWAY_SIGN_IN_STEP_TIMEOUT_MS = 25 * 60_000;

export async function completeGatewayBrowserStep(params: {
  step: WizardStep;
  signal?: AbortSignal;
  prompt: (signal: AbortSignal) => Promise<unknown>;
  poll: () => Promise<WizardNextResult | undefined>;
  submit: (answer: { stepId: string; value: unknown }) => Promise<WizardNextResult>;
}): Promise<WizardNextResult> {
  const { step, signal } = params;
  const advanced = (next: WizardNextResult | undefined): next is WizardNextResult =>
    next !== undefined && (next.done || next.step?.id !== step.id);
  const prompt = new AbortController();
  const answer = params
    .prompt(signal ? AbortSignal.any([signal, prompt.signal]) : prompt.signal)
    .then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
  let value: unknown;
  try {
    for (;;) {
      const tick = new AbortController();
      let answered: Awaited<typeof answer> | undefined;
      try {
        answered = await Promise.race([
          answer,
          sleep(1_000, signal ? AbortSignal.any([signal, tick.signal]) : tick.signal).then(
            () => undefined,
          ),
        ]);
      } finally {
        tick.abort();
      }
      signal?.throwIfAborted();
      if (answered) {
        if ("error" in answered) {
          throw answered.error;
        }
        value = answered.value;
        break;
      }
      const next = await params.poll();
      if (advanced(next)) {
        return next;
      }
    }
  } finally {
    prompt.abort();
    await answer;
  }
  try {
    return await params.submit({ stepId: step.id, value });
  } catch (error) {
    signal?.throwIfAborted();
    const current = await params.poll();
    if (!advanced(current)) {
      throw error;
    }
    return current;
  }
}

export async function answerGatewayWizardStep(
  step: WizardStep,
  prompter: WizardPrompter,
  options: { signal?: AbortSignal; searchable?: boolean } = {},
): Promise<unknown> {
  const message = step.message ?? step.title ?? "Continue";
  switch (step.type) {
    case "text": {
      const value = await prompter.text({
        message,
        sensitive: step.sensitive,
        placeholder: step.placeholder,
        initialValue: typeof step.initialValue === "string" ? step.initialValue : undefined,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (step.sensitive) {
        registerSecretValueForRedaction(value);
      }
      return value;
    }
    case "select":
      return await prompter.select({
        message,
        options: step.options ?? [],
        initialValue: step.initialValue,
        ...(options.searchable ? { searchable: true } : {}),
      });
    case "multiselect":
      return await prompter.multiselect({
        message,
        options: step.options ?? [],
        initialValues: Array.isArray(step.initialValue) ? step.initialValue : undefined,
        ...(options.searchable ? { searchable: true } : {}),
      });
    case "confirm":
    case "action":
      return await prompter.confirm({
        message,
        initialValue: typeof step.initialValue === "boolean" ? step.initialValue : undefined,
      });
    case "note":
      await prompter.note(message, step.title);
      break;
    case "progress":
      break;
  }
  return undefined;
}
