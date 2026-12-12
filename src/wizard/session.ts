import { randomUUID } from "node:crypto";
import { coerceErrorMessage } from "@openclaw/normalization-core/error-coercion";
import type {
  WizardNextResult as ProtocolWizardNextResult,
  WizardStep as ProtocolWizardStep,
} from "../../packages/gateway-protocol/src/index.js";
import { materializeErrorStack } from "../infra/error-graph-internal.js";
import {
  readProviderAuthFailure,
  type ProviderAuthFailureReason,
} from "../plugins/provider-auth-failure.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import {
  DEVICE_CODE_PHISHING_WARNING,
  WizardCancelledError,
  type WizardProgress,
  type WizardPrompter,
  type WizardSelectParams,
  type WizardMultiSelectParams,
} from "./prompts.js";

// WizardSession exposes interactive setup as a step/answer protocol for remote
// clients while reusing the same WizardPrompter contract as the local CLI.
export type WizardStep = ProtocolWizardStep;

/** Whether a step needs a user answer instead of client or gateway acknowledgement. */
export function wizardStepAwaitsInput(step: WizardStep): boolean {
  switch (step.type) {
    case "select":
    case "text":
    case "confirm":
    case "multiselect":
      return true;
    case "note":
    case "progress":
      return false;
    case "action":
      return step.executor === "client";
  }
  const unhandledType: never = step.type;
  return unhandledType;
}

/** Remove secret prefill before a wizard step crosses a client boundary. */
export function sanitizeWizardStepForClient(step: WizardStep): WizardStep {
  if (step.sensitive !== true || step.initialValue === undefined) {
    return step;
  }
  const safe = { ...step };
  delete safe.initialValue;
  return safe;
}

type WizardSessionStatus = NonNullable<ProtocolWizardNextResult["status"]>;
type WizardNextResult = ProtocolWizardNextResult & { status: WizardSessionStatus };

function normalizeTextAnswer(value: unknown): string | undefined {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  return undefined;
}

/** Own enumerable, closure-bound methods survive the runtime installer's note adapter. */
function createWizardSessionPrompter(session: WizardSession): WizardPrompter {
  async function prompt(step: Omit<WizardStep, "id">, optional?: boolean): Promise<unknown> {
    return await session.awaitAnswer(createStep(step), undefined, undefined, optional);
  }

  function createStep(step: Omit<WizardStep, "id">): WizardStep {
    // Each emitted step receives an id so remote clients can answer the exact
    // pending prompt and stale answers can be rejected. Explicit browser
    // destinations bind to the very next step regardless of its input type.
    const externalUrl = session.consumeExternalUrl(step.type === "note");
    return {
      ...step,
      ...(externalUrl ? { externalUrl } : {}),
      id: randomUUID(),
    };
  }

  async function note(message: string, title?: string): Promise<void> {
    await prompt({
      type: "note",
      title,
      message,
      executor: "client",
    });
  }

  async function text(params: Parameters<WizardPrompter["text"]>[0], optional = false) {
    const answer = await session.awaitAnswer(
      createStep({
        type: "text",
        message: params.message,
        initialValue: params.initialValue,
        placeholder: params.placeholder,
        sensitive: params.sensitive,
        executor: "client",
      }),
      params.validate,
      params.signal,
      optional,
    );
    return normalizeTextAnswer(answer) ?? "";
  }

  return {
    cancel(message) {
      throw new WizardCancelledError(message);
    },
    intro: (title) => note("", title),
    outro: (message) => note(message, "Done"),
    note,

    async deviceCode(params): Promise<void> {
      const externalUrl = session.consumeExternalUrl(true);
      const fallbackMessage = [
        params.message ?? "Enter this one-time code on the provider's sign-in page.",
        ...(externalUrl ? [externalUrl] : []),
        `Code: ${params.code}`,
        ...(params.expiresInMinutes ? [`Code expires in ${params.expiresInMinutes} minutes.`] : []),
        // Device-code phishing works by getting the victim to enter the attacker's
        // code, so the warning has to cover received codes, not just shared ones.
        // Unconditional: codes delivered over a chat channel are the risky case and
        // carry no expiry hint. Matches the Codex CLI prompt.
        DEVICE_CODE_PHISHING_WARNING,
      ].join("\n");
      session.pushProgress(fallbackMessage, {
        title: params.title,
        deviceCode: {
          code: params.code,
          ...(params.expiresInMinutes ? { expiresInMinutes: params.expiresInMinutes } : {}),
          ...(params.message ? { message: params.message } : {}),
        },
      });
    },

    async plain(message, options): Promise<void> {
      await prompt(
        { type: "note", message, format: "plain", executor: "client" },
        options?.optional,
      );
    },

    async select<T>(params: WizardSelectParams<T>): Promise<T> {
      const res = await prompt({
        type: "select",
        message: params.message,
        options: params.options.map((opt) => ({
          value: opt.value,
          label: opt.label,
          hint: opt.hint,
        })),
        initialValue: params.initialValue,
        executor: "client",
      });
      return res as T;
    },

    async multiselect<T>(params: WizardMultiSelectParams<T>): Promise<T[]> {
      const res = await prompt({
        type: "multiselect",
        message: params.message,
        options: params.options.map((opt) => ({
          value: opt.value,
          label: opt.label,
          hint: opt.hint,
        })),
        initialValue: params.initialValues,
        executor: "client",
      });
      return (Array.isArray(res) ? res : []) as T[];
    },

    text,
    optionalText: (params) => text(params, true),

    async confirm(params: Parameters<WizardPrompter["confirm"]>[0]): Promise<boolean> {
      const res = await prompt({
        type: "confirm",
        message: params.message,
        initialValue: params.initialValue,
        executor: "client",
      });
      // Answers cross the wire as unknown values; truthy strings are not consent.
      return res === true;
    },

    progress(label: string): WizardProgress {
      let stopped = false;
      session.pushProgress(label, undefined, label);
      return {
        update: (message, reason) => {
          // A refusal outlives the spinner: the prompt that replaced it still shows why.
          if (!stopped || reason) {
            session.pushProgress(message, undefined, message, reason);
          }
        },
        stop: (message) => {
          if (stopped) {
            return;
          }
          stopped = true;
          if (message) {
            session.pushProgress(message, undefined, message);
          }
        },
      };
    },

    async openUrl(url: string): Promise<void> {
      session.queueExternalUrl(url);
    },
  };
}

export class WizardSession {
  private readonly abortController = new AbortController();
  private readonly expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly runnerPromise: Promise<void>;
  private currentStep: WizardStep | null = null;
  private progressSteps: WizardStep[] = [];
  private deliveredProgressStepIds = new Set<string>();
  private stepDeferred: Deferred<WizardStep | null> | null = null;
  private cancellationLocked = false;
  private inputClosedError: Error | undefined;
  private preparationCancellationLocked = false;
  private expiryPending = false;
  private settled = false;
  private pendingExternalUrl: string | undefined;
  private devicePresentation: Pick<WizardStep, "title" | "deviceCode" | "message"> = {};
  private externalUrlImmediate: ReturnType<typeof setImmediate> | undefined;
  private answerDeferred = new Map<
    string,
    {
      deferred: Deferred<unknown>;
      text: boolean;
      optional: boolean;
      validate?: (value: string) => string | undefined;
    }
  >();
  private status: WizardSessionStatus = "running";
  private error: string | undefined;
  private failureReason: ProviderAuthFailureReason | undefined;
  private configuredAccounts: Array<{ channel: string; accountId: string }> | undefined;
  private preparedModelRef: string | undefined;
  private modelActivation: ProtocolWizardNextResult["modelActivation"];
  private activationFailure?: Pick<
    ProtocolWizardNextResult,
    "activationRejection" | "activationRecovery"
  >;

  constructor(
    private runner: (
      prompter: WizardPrompter,
      signal: AbortSignal,
      session: WizardSession,
    ) => Promise<void>,
    options?: { timeoutMs?: number },
  ) {
    const prompter = createWizardSessionPrompter(this);
    if (options?.timeoutMs !== undefined) {
      this.expiryTimer = setTimeout(() => {
        this.expiryPending = true;
        this.cancel();
      }, options.timeoutMs);
      this.expiryTimer.unref?.();
    }
    this.runnerPromise = this.run(prompter);
  }

  async next(): Promise<WizardNextResult> {
    // Retired progress must not hide the terminal outcome or bypass the Gateway's
    // done-result settlement barrier before clients decide whether setup may retry.
    if (this.status !== "running") {
      return this.terminalResult();
    }
    const progressStep = this.progressSteps.shift();
    if (progressStep) {
      this.rememberDeliveredProgressStep(progressStep.id);
      return { done: false, step: progressStep, status: this.status };
    }
    if (this.currentStep) {
      return { done: false, step: this.currentStep, status: this.status };
    }
    if (!this.stepDeferred) {
      this.stepDeferred = createDeferredCore();
    }
    const step = await this.stepDeferred.promise;
    if (step && this.getStatus() === "running") {
      return { done: false, step, status: "running" };
    }
    return this.terminalResult();
  }

  /** A non-consuming view for polling clients; retired prompts are never replayed. */
  getCurrentStep(): WizardStep | undefined {
    return this.status === "running" ? (this.currentStep ?? this.progressSteps.at(-1)) : undefined;
  }

  private terminalResult(): WizardNextResult {
    return {
      done: true,
      status: this.status,
      error: this.error,
      ...(this.failureReason ? { reason: this.failureReason } : {}),
      ...(this.configuredAccounts
        ? {
            channels: [...new Set(this.configuredAccounts.map((entry) => entry.channel))],
            accounts: this.configuredAccounts.map((entry) => ({ ...entry })),
          }
        : {}),
      ...(this.status === "done" && this.preparedModelRef
        ? { preparedModelRef: this.preparedModelRef }
        : {}),
      ...(this.status === "done" && this.modelActivation
        ? { modelActivation: this.modelActivation }
        : {}),
      ...(this.status === "error" ? this.activationFailure : {}),
    };
  }

  /** Record what the channels flow actually configured (channels flow only). */
  setConfiguredAccounts(accounts: ReadonlyArray<{ channel: string; accountId: string }>) {
    this.configuredAccounts = accounts.map((entry) => ({ ...entry }));
  }

  /** Record the exact provider-owned model prepared by a setup flow. */
  setPreparedModelRef(modelRef: string) {
    this.preparedModelRef = modelRef;
  }

  /** Record the live activation result, distinct from provider preparation. */
  setModelActivation(activation: NonNullable<ProtocolWizardNextResult["modelActivation"]>) {
    this.modelActivation = activation;
  }

  /** Only the activation owner can distinguish rejection from possibly committed failure. */
  setActivationRejection(
    rejection: NonNullable<ProtocolWizardNextResult["activationRejection"]>,
    recovery?: ProtocolWizardNextResult["activationRecovery"],
  ) {
    this.activationFailure = {
      activationRejection: rejection,
      ...(recovery ? { activationRecovery: recovery } : {}),
    };
  }

  async answer(stepId: string, value: unknown): Promise<string | undefined> {
    const pending = this.answerDeferred.get(stepId);
    if (!pending) {
      // Gateway-owned progress steps never block the provider run. Older
      // clients still acknowledge every rendered step, so accept that stale
      // acknowledgement while newer clients poll without an answer.
      if (this.deliveredProgressStepIds.delete(stepId)) {
        return undefined;
      }
      throw new Error("wizard: no pending step");
    }
    const normalizedValue = pending.text ? normalizeTextAnswer(value) : value;
    if (pending.text && normalizedValue === undefined) {
      return "wizard: text answer must be a scalar value";
    }
    const validationError = pending.validate?.(normalizedValue as string) ?? undefined;
    if (validationError) {
      return validationError;
    }
    this.answerDeferred.delete(stepId);
    this.currentStep = null;
    pending.deferred.resolve(normalizedValue);
    return undefined;
  }

  cancel(): boolean {
    if (this.currentStep && this.answerDeferred.get(this.currentStep.id)?.optional) {
      // A cosmetic follow-up can be dismissed without cancelling the saved operation.
      this.rejectPendingAnswers();
      return false;
    }
    if (
      this.status !== "running" ||
      this.cancellationLocked ||
      this.inputClosedError ||
      this.preparationCancellationLocked
    ) {
      return false;
    }
    this.status = "cancelled";
    this.error = "cancelled";
    this.abortController.abort(new WizardCancelledError());
    materializeErrorStack(this.abortController.signal.reason);
    this.rejectPendingAnswers();
    this.consumeExternalUrl();
    this.progressSteps = [];
    this.deliveredProgressStepIds.clear();
    this.resolveStep(null);
    return true;
  }

  /** Close client input without interrupting an operation past its commit point. */
  close(error: Error): void {
    if (this.status !== "running") {
      return;
    }
    const optional = this.currentStep && this.answerDeferred.get(this.currentStep.id)?.optional;
    if (!this.inputClosedError) {
      materializeErrorStack(error);
      this.inputClosedError = error;
    }
    this.consumeExternalUrl();
    if (!optional && !this.cancellationLocked && !this.preparationCancellationLocked) {
      this.abortController.abort(this.inputClosedError);
    }
    this.rejectPendingAnswers(optional ? undefined : this.inputClosedError);
  }

  /** The underlying mutation crossed its durable commit point and must finish. */
  lockCancellation() {
    this.signal.throwIfAborted();
    if (!this.cancellationLocked) {
      this.finishPreparation();
    }
    this.cancellationLocked = true;
  }

  /** A retained write callback cannot outlive the runner that owns setup. */
  assertPersistentEffectCurrent(): void {
    this.signal.throwIfAborted();
    if (this.status !== "running" || this.settled) {
      throw new Error("Setup session is no longer active");
    }
  }

  /** Protect preparation until the next client checkpoint or final commit. */
  lockCancellationForPreparation() {
    this.signal.throwIfAborted();
    this.preparationCancellationLocked = true;
    // Saving starts only after the browser sign-in returned. Retire its code and tab so the
    // remaining setup never asks the user to enter a code they already approved.
    if (this.pendingExternalUrl || this.devicePresentation.deviceCode) {
      this.consumeExternalUrl();
      const message = "Signed in. Finishing setup…";
      this.pushProgress(message, undefined, message);
    }
  }

  /** Resume cancellation after preparation, before more input or verification. */
  finishPreparation() {
    this.preparationCancellationLocked = false;
    if (this.inputClosedError && !this.cancellationLocked) {
      this.abortController.abort(this.inputClosedError);
      throw this.inputClosedError;
    }
    // Expiry during an artifact commit remains due at the next safe checkpoint.
    if (this.expiryPending) {
      this.cancel();
      this.signal.throwIfAborted();
    }
  }

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  pushStep(step: WizardStep) {
    this.currentStep = step;
    this.resolveStep(step);
  }

  pushProgress(
    message: string,
    presentation?: Pick<WizardStep, "title" | "deviceCode">,
    progressMessage?: string,
    reason?: ProviderAuthFailureReason,
  ) {
    if (this.status !== "running") {
      return;
    }
    if (reason && this.currentStep && wizardStepAwaitsInput(this.currentStep)) {
      // The open prompt keeps its id, so an answer in flight still settles it.
      this.currentStep = { ...this.currentStep, progressMessage: message, reason };
      return;
    }
    clearImmediate(this.externalUrlImmediate);
    this.externalUrlImmediate = undefined;
    if (presentation) {
      this.devicePresentation = { ...presentation, message };
      // Keep the code as the first unread event, ahead of later polling updates.
      this.progressSteps = [];
    }
    const step: WizardStep = {
      ...this.devicePresentation,
      id: randomUUID(),
      type: "progress",
      // Snapshot clients can miss the first event and render only this text.
      message:
        !presentation && this.devicePresentation.message
          ? `${this.devicePresentation.message}\n\n${message}`
          : message,
      executor: "gateway",
      ...(progressMessage !== undefined ? { progressMessage } : {}),
      ...(reason ? { reason } : {}),
      ...(this.pendingExternalUrl ? { externalUrl: this.pendingExternalUrl } : {}),
    };
    if (this.stepDeferred) {
      this.rememberDeliveredProgressStep(step.id);
      this.resolveStep(step);
      return;
    }
    // Keep the oldest unread event and the newest snapshot. This preserves the
    // initial label while bounding bursty pull updates between client polls.
    if (this.progressSteps.length >= 2) {
      this.progressSteps[this.progressSteps.length - 1] = step;
      return;
    }
    this.progressSteps.push(step);
  }

  private rememberDeliveredProgressStep(stepId: string) {
    this.deliveredProgressStepIds.add(stepId);
    if (this.deliveredProgressStepIds.size <= 64) {
      return;
    }
    const oldest = this.deliveredProgressStepIds.values().next().value;
    if (oldest) {
      this.deliveredProgressStepIds.delete(oldest);
    }
  }

  queueExternalUrl(url: string) {
    if (this.status !== "running" || this.inputClosedError) {
      return;
    }
    clearImmediate(this.externalUrlImmediate);
    this.pendingExternalUrl = url;
    // Let same-turn prompts consume the URL first; callback waits have no next prompt.
    // Publish progress afterward so browser sign-in never needs an extra answer.
    this.externalUrlImmediate = setImmediate(() => {
      this.pushProgress("Complete sign-in in your browser.");
    });
  }

  consumeExternalUrl(retain = false): string | undefined {
    clearImmediate(this.externalUrlImmediate);
    this.externalUrlImmediate = undefined;
    const url = this.pendingExternalUrl;
    if (!retain) {
      this.pendingExternalUrl = undefined;
      this.devicePresentation = {};
    }
    return url;
  }

  private async run(prompter: WizardPrompter) {
    try {
      await this.runner(prompter, this.signal, this);
      if (this.status === "running") {
        this.status = "done";
      }
    } catch (err) {
      if (this.status !== "running") {
        return;
      }
      // A provider may translate an aborted prompt into user cancellation.
      // The recorded host closure still owns that outcome, including after writes.
      const error = err instanceof WizardCancelledError ? (this.inputClosedError ?? err) : err;
      if (error instanceof WizardCancelledError) {
        this.status = "cancelled";
        this.error = error.message;
      } else {
        this.status = "error";
        this.error = coerceErrorMessage(error);
        this.failureReason = readProviderAuthFailure(error)?.reason;
      }
    } finally {
      this.settled = true;
      this.consumeExternalUrl();
      if (this.expiryTimer) {
        clearTimeout(this.expiryTimer);
      }
      // Browser completion can win while manual input is pending. Terminal
      // sessions must retire that prompt and reject retained answer handles.
      this.rejectPendingAnswers();
      this.resolveStep(null);
    }
  }

  private rejectPendingAnswers(error: Error = new WizardCancelledError()) {
    this.currentStep = null;
    for (const pending of this.answerDeferred.values()) {
      pending.deferred.reject(error);
    }
    this.answerDeferred.clear();
  }

  async awaitAnswer(
    step: WizardStep,
    validate?: (value: string) => string | undefined,
    signal?: AbortSignal,
    optional = false,
  ): Promise<unknown> {
    if (this.status !== "running") {
      throw new Error("wizard: session not running");
    }
    const clientCheckpoint =
      wizardStepAwaitsInput(step) || (step.type === "note" && step.executor === "client");
    if (this.inputClosedError) {
      if (clientCheckpoint) {
        this.finishPreparation();
      }
      throw this.inputClosedError;
    }
    signal?.throwIfAborted();
    if (clientCheckpoint) {
      this.finishPreparation();
    }
    const deferred = createDeferredCore<unknown>();
    this.answerDeferred.set(step.id, { deferred, text: step.type === "text", optional, validate });
    const abort = () => {
      this.answerDeferred.delete(step.id);
      if (this.currentStep?.id === step.id) {
        this.currentStep = null;
      }
      deferred.reject(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
    this.pushStep(step);
    try {
      return await deferred.promise;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  private resolveStep(step: WizardStep | null) {
    if (!this.stepDeferred) {
      return;
    }
    const deferred = this.stepDeferred;
    this.stepDeferred = null;
    deferred.resolve(step);
  }

  getStatus(): WizardSessionStatus {
    return this.status;
  }

  /** Whether the runner has stopped and can no longer mutate setup state. */
  isSettled(): boolean {
    return this.settled;
  }

  /** Resolves after the runner can no longer mutate setup state. */
  whenSettled(): Promise<void> {
    return this.runnerPromise;
  }

  getError(): string | undefined {
    return this.error;
  }
}
