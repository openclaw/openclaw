import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type {
  SystemAgentSetupAuthStartParams,
  WizardNextResult,
  WizardStatusResult,
  WizardStep,
} from "../../../packages/gateway-protocol/src/index.js";
import { sanitizeTerminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { formatCliCommand } from "../../cli/command-format.js";
import { readConfigFileSnapshot } from "../../config/config.js";
import {
  createInvalidConfigError,
  formatInvalidConfigDetails,
} from "../../config/io.invalid-config.js";
import type { GatewayRequestFunction } from "../../gateway/call.js";
import { resolveManifestDeclaredProviderAuthChoices } from "../../plugins/provider-auth-choices.js";
import {
  isProviderAuthFailureReason,
  resolveProviderAuthRecovery,
  type ProviderAuthFailureReason,
} from "../../plugins/provider-auth-failure.js";
import {
  sortProviderLoginChoices,
  formatProviderLoginChoiceRef,
  isProviderCliLoginChoiceStartable,
  matchesProviderLoginMethod,
} from "../../plugins/provider-login-options.js";
import { ExitError, type RuntimeEnv } from "../../runtime.js";
import { sleep } from "../../utils/sleep.js";
import { createClackPrompter } from "../../wizard/clack-prompter.js";
import { WizardCancelledError, type WizardPrompter } from "../../wizard/prompts.js";
import { answerGatewayWizardStep } from "../gateway-wizard-step.js";
import { resolveAllowlistBlockedProviderHint } from "./auth-context.js";
import { readGatewayApiKeyParams } from "./auth-gateway.js";
import { normalizeManualAuthProvider } from "./auth-manual-input.js";

export async function readGatewayLoginParams(
  opts: { provider?: string; method?: string; agent?: string },
  sessionId: string,
  signal: AbortSignal,
): Promise<SystemAgentSetupAuthStartParams> {
  const provider = opts.provider ? normalizeManualAuthProvider(opts.provider) : undefined;
  const method = normalizeLowercaseStringOrEmpty(opts.method);
  const snapshot = await readConfigFileSnapshot({
    observe: false,
    isolateEnv: true,
    skipPluginValidation: true,
  });
  signal.throwIfAborted();
  if (!snapshot.valid) {
    throw createInvalidConfigError(snapshot.path, formatInvalidConfigDetails(snapshot.issues));
  }
  const loginChoices = (config = snapshot.runtimeConfig) =>
    resolveManifestDeclaredProviderAuthChoices({
      config,
      includeUntrustedWorkspacePlugins: false,
      includeWorkspacePlugins: false,
    }).filter(
      (choice) =>
        isProviderCliLoginChoiceStartable(choice) &&
        (provider === undefined || choice.providerId === provider) &&
        (!method || matchesProviderLoginMethod(choice, method)),
    );
  const choices = loginChoices();
  if (!choices.length) {
    const blockedHint = provider
      ? resolveAllowlistBlockedProviderHint({
          provider,
          config: snapshot.runtimeConfig,
          workspaceDir: "",
          canSignInWith: (config) => loginChoices(config).length > 0,
        })
      : undefined;
    throw new Error(
      blockedHint ??
        "No Gateway-compatible login matches this provider and method. Choose a declared credential-only sign-in method, or stop the Gateway through its service owner and rerun this command offline.",
    );
  }
  const prompter = createClackPrompter(process.stderr, signal);
  const choice = choices.length === 1 ? choices[0] : undefined;
  const authChoice = choice
    ? formatProviderLoginChoiceRef(choice)
    : await prompter
        .select({
          message: "Choose a provider sign-in method",
          searchable: true,
          options: sortProviderLoginChoices(choices).map((entry) => {
            const group = entry.groupLabel;
            return {
              value: formatProviderLoginChoiceRef(entry),
              label:
                group && !entry.choiceLabel.startsWith(group)
                  ? `${group} · ${entry.choiceLabel}`
                  : entry.choiceLabel,
              hint: [entry.choiceHint, `${entry.providerId} / ${entry.methodId}`]
                .filter(Boolean)
                .join(" · "),
            };
          }),
        })
        .catch((error: unknown) => {
          if (error instanceof WizardCancelledError) {
            throw new ExitError(0);
          }
          throw error;
        });
  signal.throwIfAborted();
  return { sessionId, authChoice, agentId: opts.agent };
}

export function formatProviderAuthFailureForCli(
  reason: ProviderAuthFailureReason,
  message: string,
  provider?: string,
): string {
  const command = formatCliCommand(
    `openclaw models auth login${provider ? ` --provider ${provider}` : ""}`,
  );
  const recovery = resolveProviderAuthRecovery(reason);
  const next =
    recovery === "admin"
      ? "Ask your administrator to allow this sign-in."
      : recovery === "wait"
        ? `Wait a few minutes, then run ${command}.`
        : `Run ${command} to start again.`;
  return `${message}\n${next}`;
}

async function answerLoginStep(
  step: WizardStep,
  prompter: WizardPrompter,
  signal: AbortSignal,
): Promise<unknown> {
  const message = (step.message ?? step.title ?? "Continue")
    .split(/\r?\n/)
    .map(sanitizeTerminalText)
    .join("\n");
  if (step.externalUrl) {
    await prompter.note(sanitizeTerminalText(step.externalUrl), "Open this URL to continue");
  }
  if (step.deviceCode) {
    await prompter.note(sanitizeTerminalText(step.deviceCode.code), step.title ?? "Device code");
  }
  if (step.type === "text" && !process.stdin.isTTY && step.sensitive) {
    return (await readGatewayApiKeyParams({ provider: "login" }, signal)).apiKey;
  }
  if (step.type === "progress") {
    await prompter.note(message, step.title);
    return undefined;
  }
  if ((step.type === "confirm" || step.type === "action") && step.executor === "gateway") {
    return undefined;
  }
  return await answerGatewayWizardStep({ ...step, message }, prompter, { signal });
}

async function answerBrowserStep(
  request: GatewayRequestFunction,
  sessionId: string,
  step: WizardStep,
  signal: AbortSignal,
): Promise<{ value: unknown } | { next: WizardNextResult }> {
  const prompt = new AbortController();
  const promptSignal = AbortSignal.any([signal, prompt.signal]);
  const answer = answerLoginStep(
    step,
    createClackPrompter(process.stderr, promptSignal),
    promptSignal,
  ).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  try {
    for (;;) {
      const tick = new AbortController();
      let answered: Awaited<typeof answer> | undefined;
      try {
        answered = await Promise.race([
          answer,
          sleep(1_000, AbortSignal.any([signal, tick.signal])).then(() => undefined),
        ]);
      } finally {
        tick.abort();
      }
      signal.throwIfAborted();
      if (answered) {
        if ("error" in answered) {
          throw answered.error;
        }
        return answered;
      }
      const next = await request<WizardNextResult>("wizard.next", { sessionId }, { signal });
      if (next.done || next.step?.id !== step.id) {
        return { next };
      }
    }
  } finally {
    prompt.abort();
    await answer;
  }
}

export async function runGatewayLoginWizard(
  request: GatewayRequestFunction,
  sessionId: string,
  signal: AbortSignal,
  runtime: RuntimeEnv,
): Promise<void> {
  const prompter = createClackPrompter(process.stderr, signal);
  let done = false;
  try {
    let result = await request<WizardNextResult>(
      "wizard.next",
      { sessionId },
      { signal, timeoutMs: 25 * 60_000 },
    );
    while (!result.done) {
      signal.throwIfAborted();
      if (result.error) {
        runtime.error(sanitizeTerminalText(result.error));
      }
      const step = result.step;
      let value: unknown;
      if (step?.type === "text" && step.externalUrl) {
        const answered = await answerBrowserStep(request, sessionId, step, signal);
        if ("next" in answered) {
          result = answered.next;
          continue;
        }
        value = answered.value;
      } else {
        value = step ? await answerLoginStep(step, prompter, signal) : undefined;
      }
      signal.throwIfAborted();
      try {
        result = await request<WizardNextResult>(
          "wizard.next",
          {
            sessionId,
            ...(step && step.type !== "progress" && step.executor !== "gateway"
              ? { answer: { stepId: step.id, value } }
              : {}),
          },
          { signal, timeoutMs: 25 * 60_000 },
        );
      } catch (error) {
        if (step?.type !== "text" || !step.externalUrl) {
          throw error;
        }
        const current = await request<WizardNextResult>("wizard.next", { sessionId }, { signal });
        if (!current.done) {
          throw error;
        }
        result = current;
      }
    }
    done = true;
    if (result.status === "cancelled") {
      throw new WizardCancelledError(result.error);
    }
    if (result.status === "error") {
      const message = result.error ?? "Gateway provider login failed.";
      throw new Error(
        isProviderAuthFailureReason(result.reason)
          ? formatProviderAuthFailureForCli(result.reason, message)
          : message,
      );
    }
    runtime.log("Provider sign-in saved and connection update confirmed by the Gateway.");
  } catch (error) {
    if (!done && !signal.aborted) {
      const closure = await request<WizardStatusResult>("wizard.cancel", {
        sessionId,
        closeInput: true,
      });
      if (closure.status === "done") {
        runtime.log("Provider sign-in saved by the Gateway. The remaining input was skipped.");
        return;
      }
    }
    if (error instanceof WizardCancelledError) {
      runtime.log("Login session closed. Credentials already saved were not undone.");
      return;
    }
    throw error;
  }
}
