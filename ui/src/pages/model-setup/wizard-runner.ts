import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import { isHttpUrl } from "@openclaw/net-policy/url-protocol";
import { addTimerTimeoutGraceMs } from "@openclaw/normalization-core/number-coercion";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { raceWithTimeout } from "@openclaw/retry";
import type {
  WizardStartResult,
  WizardStatusResult,
} from "../../../../packages/gateway-protocol/src/schema/wizard.ts";
import type {
  ProviderLoginOption,
  SystemAgentSetupActivateParams,
  WizardNextResult,
} from "../../api/types.ts";
import { hasNativeExternalLink, postNativeExternalLink } from "../../app/native-link-routing.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { isSetupAdmissionBusyError, isWizardNotFoundError } from "../../lib/gateway-errors.ts";
import {
  openExternalUrlSafe,
  reserveExternalWindowForDeferredNavigation,
  resolveSafeExternalUrl,
} from "../../lib/open-external-url.ts";
import { resolveUiRequestTimeoutMs, resolveUiTimeoutMs } from "../../lib/ui-timeouts.ts";
import { generateUUID } from "../../lib/uuid.ts";
import {
  MODEL_SETUP_AUTH_START_TIMEOUT_MS,
  MODEL_SETUP_WIZARD_NEXT_TIMEOUT_MS,
  type ModelSetupWizardResult,
  type ModelSetupWizardStartMethod,
  type ModelSetupWizardRecovery,
  type ModelSetupWizardState,
  wizardStateFromResult,
} from "./state.ts";
import type {
  ModelSetupWizardCompletion,
  SignInHandoff,
  WizardRunnerOptions,
  WizardSession,
  WizardTerminalObserver,
} from "./wizard-runner.types.ts";
export type { ModelSetupWizardCompletion, WizardRunnerOptions } from "./wizard-runner.types.ts";

export type McpCardOrigin = { agentId: string; sessionKey: string };

const expiredAdmissions = new WeakMap<
  WizardSession["client"],
  Map<WizardSession, () => Promise<boolean>>
>();

function isSettledCancellation(result: WizardStatusResult | undefined): boolean {
  return result?.status === "cancelled" || result?.status === "done" || result?.status === "error";
}

function forgetExpiredAdmission(session: WizardSession): void {
  const pending = expiredAdmissions.get(session.client);
  if (pending?.delete(session) && pending.size === 0) {
    expiredAdmissions.delete(session.client);
  }
}

function reserveSignInHandoff(deferBrowserTab = false): SignInHandoff | undefined {
  if (hasNativeExternalLink()) {
    return navigator.userActivation?.isActive ? { kind: "native" } : undefined;
  }
  const tab = deferBrowserTab ? null : reserveExternalWindowForDeferredNavigation();
  return tab ? { kind: "tab", window: tab } : undefined;
}

export class ModelSetupWizardRunner {
  private currentState: ModelSetupWizardState = { phase: "idle" };
  private session: WizardSession | null = null;
  private retirementGeneration = 0;
  private authLabel: string | undefined;
  private authBrandId: string | undefined;
  private pendingSignIn: { kind: ProviderLoginOption["kind"]; handoff?: SignInHandoff } | undefined;

  constructor(private readonly options: WizardRunnerOptions) {}

  prepareSignIn(
    kind: ProviderLoginOption["kind"] | "install" | "custom",
    label: string,
    brandId?: string,
  ): void {
    if (!this.session) {
      this.clearSession();
    }
    this.authLabel = label;
    this.authBrandId = brandId;
    this.pendingSignIn?.handoff?.window?.close();
    const browser = kind === "oauth" || kind === "device-code";
    this.pendingSignIn = {
      kind: browser ? kind : "secret",
      handoff: browser ? reserveSignInHandoff(this.options.deferBrowserTab) : undefined,
    };
  }

  get state(): ModelSetupWizardState {
    return this.currentState;
  }

  get hasAdmittedSession(): boolean {
    return this.session?.admitted === true;
  }

  get isSuspended(): boolean {
    return this.session?.suspended === true;
  }

  suspend(notice?: string): void {
    const session = this.session;
    if (!session) {
      return;
    }
    session.suspended = true;
    session.abortController.abort();
    session.handoff?.window?.close();
    session.handoff = undefined;
    this.setState({
      phase: "starting",
      authChoice: session.authChoice,
      ...(notice ? { notice } : {}),
    });
  }

  restore(
    recovery: ModelSetupWizardRecovery,
    onTerminalResult: WizardTerminalObserver,
    startMethod: ModelSetupWizardStartMethod = "openclaw.setup.auth.start",
    presentation: { label?: string; brandId?: string } = {},
  ): void {
    const client = this.options.getClient();
    if (!client || this.session) {
      return;
    }
    this.authLabel = presentation.label;
    this.authBrandId = presentation.brandId;
    this.session = {
      ...recovery,
      client,
      admitted: true,
      retirementGeneration: this.retirementGeneration,
      abortController: new AbortController(),
      startMethod,
      onTerminalResult,
    };
    this.setState({ phase: "starting", authChoice: recovery.authChoice });
  }

  async resume(): Promise<ModelSetupWizardCompletion | null> {
    const previous = this.session;
    const client = this.options.getClient();
    if (!previous?.admitted || !client) {
      return null;
    }
    previous.retired = true;
    previous.abortController.abort();
    const session: WizardSession = {
      ...previous,
      client,
      abortController: new AbortController(),
      cancellationPromise: undefined,
      inputClosurePromise: undefined,
      suspended: false,
      retired: false,
    };
    this.session = session;
    this.setState({ phase: "starting", authChoice: session.authChoice });
    try {
      if (session.terminalResult) {
        return this.applyResult(session, session.terminalResult);
      }
      return await this.requestNext(session);
    } catch (error) {
      this.handleError(error, session);
      return null;
    }
  }

  async start(
    authChoice: string,
    startMethod: Exclude<
      ModelSetupWizardStartMethod,
      "openclaw.setup.activate.start" | "openclaw.setup.runtime.start" | "mcp.authLogin"
    > = "openclaw.setup.auth.start",
    preferences: { selectModel?: true } = {},
    modelTarget?: "utility",
  ): Promise<ModelSetupWizardCompletion | null> {
    return this.startSession(authChoice, startMethod, {
      authChoice,
      ...preferences,
      ...(modelTarget ? { modelTarget } : {}),
    });
  }

  activate(
    params: SystemAgentSetupActivateParams,
    targetId: string,
    onAdmissionRefusal?: (message: string) => void,
  ): Promise<ModelSetupWizardCompletion | null> {
    return this.startSession(
      params.authChoice ?? params.kind,
      "openclaw.setup.activate.start",
      params,
      targetId,
      onAdmissionRefusal,
    );
  }

  startMcpLogin(
    serverName: string,
    origin?: McpCardOrigin,
  ): Promise<ModelSetupWizardCompletion | null> {
    return this.startSession(serverName, "mcp.authLogin", { serverName, ...origin });
  }

  startRuntime(
    params: { agentId: string; runtimeId: string; configPatch: Record<string, unknown> },
    label: string,
  ): Promise<ModelSetupWizardCompletion | null> {
    this.authLabel = label;
    this.authBrandId = undefined;
    return this.startSession(params.runtimeId, "openclaw.setup.runtime.start", params);
  }

  private async startSession(
    authChoice: string,
    startMethod: ModelSetupWizardStartMethod,
    params:
      | { authChoice: string; modelTarget?: "utility"; selectModel?: true }
      | SystemAgentSetupActivateParams
      | { serverName: string; sessionKey?: string; agentId?: string }
      | { agentId: string; runtimeId: string; configPatch: Record<string, unknown> },
    activationTargetId?: string,
    onAdmissionRefusal?: (message: string) => void,
  ): Promise<ModelSetupWizardCompletion | null> {
    const client = this.options.getClient();
    if (!client || this.currentState.phase !== "idle") {
      return null;
    }
    const sessionId = generateUUID();
    const wizard = { sessionId, authChoice, authKind: this.pendingSignIn?.kind };
    const session: WizardSession = {
      client,
      sessionId,
      retirementGeneration: this.retirementGeneration,
      authChoice,
      authKind: this.pendingSignIn?.kind,
      handoff: this.pendingSignIn?.handoff,
      cardSignIn: startMethod === "mcp.authLogin" && "sessionKey" in params,
      abortController: new AbortController(),
      startMethod,
      activationTargetId,
    };
    this.pendingSignIn = undefined;
    this.session = session;
    this.setState({ phase: "starting", authChoice });
    let dispatched = false;
    try {
      const agentId =
        "agentId" in params
          ? params.agentId
          : startMethod === "mcp.authLogin"
            ? null
            : this.options.getAgentId();
      const startMs = resolveUiTimeoutMs(
        "ui.model-setup.wizard-start",
        MODEL_SETUP_AUTH_START_TIMEOUT_MS,
      );
      const cleanupMs = resolveUiTimeoutMs(
        "ui.model-setup.wizard-cancel",
        MODEL_SETUP_AUTH_START_TIMEOUT_MS,
      );
      const scope = client.recoveryScope;
      const sendStart = () => {
        dispatched = true;
        session.onTerminalResult = this.options.onStart?.(
          startMethod,
          "kind" in params
            ? params
            : startMethod === "openclaw.setup.auth.start" && "authChoice" in params
              ? { ...params, kind: "provider-auth", wizard }
              : startMethod === "models.authLogin"
                ? { kind: "provider-login", wizard }
                : undefined,
        );
        return client.request<WizardStartResult>(
          startMethod,
          { sessionId: session.sessionId, ...params, ...(agentId ? { agentId } : {}) },
          {
            timeoutMs: addTimerTimeoutGraceMs(startMs, cleanupMs),
            signal: session.abortController.signal,
            retainSentResultOnAbort: true,
            onLateResponse: (payload) => void this.handleRetiredStart(session, scope, payload),
            background: true,
          },
        );
      };
      const started = await this.awaitWizardStart(session, sendStart, startMs);
      if (started.done) {
        return this.applyResult(session, started, onAdmissionRefusal);
      }
      session.admitted = true;
      if (session !== this.session) {
        await this.cancelSession(session);
        return null;
      }
      return await this.requestNext(session);
    } catch (error) {
      this.handleError(error, session, dispatched);
      return null;
    }
  }

  async answer(value: unknown, includeValue = true): Promise<ModelSetupWizardCompletion | null> {
    const state = this.currentState;
    const session = this.session;
    if (state.phase !== "step" || state.busy || !session) {
      return null;
    }
    this.setState({ ...state, busy: true, validationError: null });
    const answer = includeValue ? { stepId: state.step.id, value } : { stepId: state.step.id };
    try {
      return await this.requestNext(session, answer);
    } catch (error) {
      const pending = session.externalInputRequest;
      if (pending) {
        session.externalInputRequest = undefined;
        const completion = await pending;
        if (completion || session !== this.session) {
          return completion;
        }
      }
      this.handleError(error, session);
      return null;
    }
  }

  dispose(): void {
    if (this.session?.cardSignIn && this.session.openedUrl) {
      this.close();
    } else {
      void this.cancel();
    }
  }

  async cancel(): Promise<void> {
    const session = this.session;
    this.clearSession();
    if (session) {
      await this.cancelSession(session);
    }
  }

  async requestCancellation(): Promise<"cancelled" | "running" | undefined> {
    const session = this.session;
    if (!session) {
      this.close();
      return "cancelled";
    }
    session.cancellationRequested = true;
    const isCurrent = () =>
      session === this.session && !this.isRetired(session) && !session.suspended;
    let result: WizardStatusResult | undefined;
    try {
      result = await this.sendCancellation(session);
    } catch (error) {
      if (!isCurrent()) {
        return undefined;
      }
      if (isWizardNotFoundError(error)) {
        this.handleError(error, session);
        return undefined;
      }
      throw error;
    }
    if (!isCurrent()) {
      return undefined;
    }
    if (result?.status === "cancelled" || result?.status === "error") {
      if (
        session.startMethod === "models.authLogin" ||
        session.startMethod === "mcp.authLogin" ||
        session.startMethod === "openclaw.setup.runtime.start"
      ) {
        try {
          await session.client.request<WizardStatusResult>(
            "wizard.status",
            { sessionId: session.sessionId },
            {
              timeoutMs: MODEL_SETUP_WIZARD_NEXT_TIMEOUT_MS,
              signal: session.abortController.signal,
            },
          );
        } catch (error) {
          if (!isCurrent()) {
            return undefined;
          }
          if (!isWizardNotFoundError(error)) {
            throw error;
          }
        }
        if (!isCurrent()) {
          return undefined;
        }
      }
      this.close();
      return "cancelled";
    }
    if (result?.status === "running") {
      session.cancellationRequested = false;
      const state = this.currentState;
      if (
        session.startMethod === "models.authLogin" &&
        state.phase === "step" &&
        !state.busy &&
        !state.externalAuthInput &&
        state.step.executor === "client" &&
        ((state.step.type === "text" && !state.step.sensitive) ||
          (state.step.type === "note" && state.step.format === "plain"))
      ) {
        // Skipping a post-sign-in step leaves no active poll for the saved sign-in receipt.
        await this.completeInBackground(await this.requestNext(session));
      }
      return isCurrent() ? "running" : undefined;
    }
    return undefined;
  }

  close(options: { retireOwner?: boolean } = {}): void {
    if (options.retireOwner) {
      this.retirementGeneration += 1;
    }
    this.clearSession();
  }

  private clearSession(): void {
    this.pendingSignIn?.handoff?.window?.close();
    this.pendingSignIn = undefined;
    this.session?.handoff?.window?.close();
    clearTimeout(this.session?.externalInputTimer);
    this.session?.abortController.abort();
    this.session = null;
    this.authLabel = undefined;
    this.authBrandId = undefined;
    this.setState({ phase: "idle" });
  }

  fail(message: string): void {
    const { authLabel, authBrandId } = this;
    this.close();
    this.authLabel = authLabel;
    this.authBrandId = authBrandId;
    this.setState({ phase: "error", message });
  }

  private async awaitWizardStart(
    session: WizardSession,
    sendStart: () => Promise<WizardStartResult>,
    timeoutMs: number,
  ): Promise<ModelSetupWizardResult> {
    const {
      client,
      abortController: { signal },
    } = session;
    const scope = client.recoveryScope;
    signal.throwIfAborted();
    const previous = Array.from(expiredAdmissions.get(client) ?? []);
    for (const [, reconcile] of previous) {
      const settled = await reconcile();
      signal.throwIfAborted();
      if (!settled || client.recoveryScope !== scope || this.options.getClient() !== client) {
        return {
          done: true,
          status: "not-admitted",
          error: this.options.gatewayNotRespondingMessage(),
        };
      }
    }
    let awaitingReply = true;
    let timedOut = false;
    const remember = () => {
      if (this.isRetired(session) || client.recoveryScope !== scope) {
        return false;
      }
      const pending =
        expiredAdmissions.get(client) ?? new Map<WizardSession, () => Promise<boolean>>();
      pending.set(session, async () => {
        if (this.isRetired(session) || client.recoveryScope !== scope) {
          forgetExpiredAdmission(session);
          return true;
        }
        return !awaitingReply && this.cancelSession(session, true);
      });
      expiredAdmissions.set(client, pending);
      return true;
    };
    const start = async (): Promise<ModelSetupWizardResult> => {
      try {
        const result = await sendStart();
        for (const [expired] of previous) {
          forgetExpiredAdmission(expired);
        }
        return result;
      } catch (error) {
        if (
          error instanceof GatewayProtocolRequestTimeoutError &&
          error.requestSent &&
          !session.cancellationSettled &&
          remember()
        ) {
          void this.cancelSession(session);
        } else {
          forgetExpiredAdmission(session);
        }
        if (!isSetupAdmissionBusyError(error)) {
          throw error;
        }
        return {
          done: true,
          status: "not-admitted",
          error: formatUiError(error, this.options.requestFailedMessage()),
        };
      } finally {
        awaitingReply = false;
      }
    };
    const retainedRequest = start().then(async (result) => {
      if (result.done) {
        forgetExpiredAdmission(session);
        if (timedOut) {
          this.reportTerminalResult(session, result);
        }
      } else if (timedOut) {
        await this.cancelSession(session);
      }
      return result;
    });
    return await raceWithTimeout(retainedRequest, timeoutMs, () => {
      timedOut = true;
      if (awaitingReply && this.session === session) {
        remember();
      }
      throw new Error(this.options.gatewayNotRespondingMessage());
    });
  }

  private async handleRetiredStart(
    session: WizardSession,
    scope: string,
    payload: unknown,
  ): Promise<void> {
    const result = asNullableRecord(payload);
    if (result?.sessionId !== session.sessionId || typeof result.done !== "boolean") {
      return;
    }
    await (session.inputClosurePromise ?? session.cancellationPromise)?.catch(() => undefined);
    if (
      this.isRetired(session) ||
      session.client.recoveryScope !== scope ||
      session.cancellationSettled
    ) {
      return;
    }
    if (result.done) {
      forgetExpiredAdmission(session);
      if (result.status === "cancelled" || result.status === "error") {
        this.reportTerminalResult(session, { ...result, done: true, status: result.status });
      }
    } else {
      await this.cancelSession(session);
    }
  }

  private async requestNext(
    session: WizardSession,
    answer?: { stepId: string; value?: unknown },
    acceptResult?: () => boolean,
  ): Promise<ModelSetupWizardCompletion | null> {
    if (session.suspended || this.isRetired(session)) {
      return null;
    }
    const { client, sessionId, abortController, authChoice } = session;
    const signal = abortController.signal;
    let nextAnswer = answer;
    let acceptsFirstResult = acceptResult;
    while (true) {
      const result = await client.request<WizardNextResult>(
        "wizard.next",
        { sessionId, ...(nextAnswer ? { answer: nextAnswer } : {}) },
        { timeoutMs: MODEL_SETUP_WIZARD_NEXT_TIMEOUT_MS, signal },
      );
      if (acceptsFirstResult && !acceptsFirstResult() && !result.done) {
        return null;
      }
      acceptsFirstResult = undefined;
      if (
        session === this.session &&
        !session.suspended &&
        !this.isRetired(session) &&
        !result.done &&
        result.step?.type === "note" &&
        !(session.startMethod === "models.authLogin" && result.step.format === "plain") &&
        (session.authKind === "oauth" || session.authKind === "device-code")
      ) {
        if (result.step.externalUrl || result.step.deviceCode) {
          this.setState({
            phase: "step",
            authChoice,
            step: result.step,
            busy: true,
            validationError: null,
          });
        }
        this.openSignInUrl(session, result.step.externalUrl);
        nextAnswer = { stepId: result.step.id };
        continue;
      }
      const completion = this.applyResult(session, result);
      if (session !== this.session || completion) {
        return completion;
      }
      const next = this.currentState;
      if (next.phase !== "step" || next.step.executor !== "gateway") {
        return null;
      }
      nextAnswer = undefined;
    }
  }

  private applyResult(
    session: WizardSession,
    result: ModelSetupWizardResult,
    onAdmissionRefusal?: (message: string) => void,
  ): ModelSetupWizardCompletion | null {
    if (session === this.session && session.suspended && result.done) {
      session.terminalResult = result;
      return null;
    }
    const isCurrent = this.reportTerminalResult(session, result);
    if (session !== this.session || session.suspended) {
      return null;
    }
    if (
      isCurrent?.() === false ||
      (result.done && result.status === "cancelled" && session.cancellationRequested)
    ) {
      this.close();
      return null;
    }
    let next = wizardStateFromResult(
      session.authChoice,
      result,
      result.status === "cancelled"
        ? this.options.cancelledMessage()
        : this.options.requestFailedMessage(),
    );
    if (
      next.phase === "step" &&
      (session.authKind === "oauth" ||
        session.authKind === "device-code" ||
        session.startMethod === "openclaw.setup.runtime.start") &&
      next.step.type === "text" &&
      next.step.externalUrl
    ) {
      next = { ...next, externalAuthInput: true };
    }
    const previous = this.currentState;
    if (
      next.phase === "step" &&
      !next.validationError &&
      previous.phase === "step" &&
      previous.step.id === next.step.id
    ) {
      next = { ...next, validationError: previous.validationError };
    }
    if (result.done) {
      clearTimeout(session.externalInputTimer);
      session.handoff?.window?.close();
      this.session = null;
    }
    if (result.status === "not-admitted" && onAdmissionRefusal && next.phase === "error") {
      onAdmissionRefusal(next.message);
      return null;
    }
    this.setState(next);
    if (next.phase === "step") {
      this.openSignInUrl(session, next.step.externalUrl);
      if (next.externalAuthInput) {
        this.watchExternalInput(session, next);
      } else if (next.step.executor !== "gateway") {
        session.handoff?.window?.close();
        session.handoff = undefined;
      }
    }
    if (!result.done || result.status !== "done") {
      return null;
    }
    return {
      startMethod: session.startMethod,
      ...(session.activationTargetId ? { activationTargetId: session.activationTargetId } : {}),
      ...(isCurrent ? { isCurrent } : {}),
      ...(result.preparedModelRef ? { preparedModelRef: result.preparedModelRef } : {}),
      ...(result.modelActivation ? { modelActivation: result.modelActivation } : {}),
    };
  }

  private openSignInUrl(session: WizardSession, url: string | undefined): void {
    if (!url || session.openedUrl === url) {
      return;
    }
    const safeUrl = resolveSafeExternalUrl(url, window.location.href);
    if (!safeUrl) {
      return;
    }
    const handoff = session.handoff;
    if (handoff?.kind === "native") {
      if (!isHttpUrl(url)) {
        return;
      }
      postNativeExternalLink(safeUrl);
    } else if (handoff?.window && !handoff.window.closed) {
      handoff.window.location.replace(safeUrl);
    } else if (!hasNativeExternalLink()) {
      openExternalUrlSafe(safeUrl);
    }
    session.handoff = undefined;
    session.openedUrl = url;
  }

  private watchExternalInput(session: WizardSession, state: ModelSetupWizardState): void {
    const poll = async () => {
      const current = () =>
        session === this.session && this.currentState === state && !session.suspended;
      if (!current()) {
        return;
      }
      try {
        const request = this.requestNext(session, undefined, current);
        session.externalInputRequest = request;
        const completion = await request;
        if (session.externalInputRequest !== request) {
          return;
        }
        session.externalInputRequest = undefined;
        await this.completeInBackground(completion);
      } catch (error) {
        if (current()) {
          this.handleError(error, session);
        }
      }
    };
    session.externalInputTimer = setTimeout(() => {
      void poll();
    }, 1000);
  }

  private handleError(error: unknown, session: WizardSession, cancel = true): void {
    if (session !== this.session || session.suspended) {
      return;
    }
    clearTimeout(session.externalInputTimer);
    session.handoff?.window?.close();
    this.session = null;
    session.abortController.abort();
    const sessionExpired = isWizardNotFoundError(error);
    if (sessionExpired) {
      this.options.onSessionMissing?.();
    } else if (cancel) {
      void this.cancelSession(session);
    }
    const message = sessionExpired
      ? this.options.sessionExpiredMessage()
      : formatUiError(error, this.options.requestFailedMessage());
    this.setState({ phase: "error", message });
  }

  private async cancelSession(session: WizardSession, allowMissing = false): Promise<boolean> {
    try {
      const result = await this.sendCancellation(
        session,
        session.startMethod === "models.authLogin" ||
          session.startMethod === "mcp.authLogin" ||
          session.startMethod === "openclaw.setup.runtime.start",
      );
      if (!isSettledCancellation(result)) {
        return false;
      }
    } catch (error) {
      return allowMissing && isWizardNotFoundError(error);
    }
    forgetExpiredAdmission(session);
    return true;
  }

  private async sendCancellation(
    session: WizardSession,
    closeInput = false,
  ): Promise<WizardStatusResult | undefined> {
    if (this.isRetired(session)) {
      return undefined;
    }
    const promiseKey = closeInput ? "inputClosurePromise" : "cancellationPromise";
    if (!session[promiseKey]) {
      const scope = session.client.recoveryScope;
      session[promiseKey] = session.client
        .request<WizardStatusResult>(
          "wizard.cancel",
          { sessionId: session.sessionId, ...(closeInput ? { closeInput: true } : {}) },
          resolveUiRequestTimeoutMs(
            "ui.model-setup.wizard-cancel",
            MODEL_SETUP_AUTH_START_TIMEOUT_MS,
          ),
        )
        .then((result) => {
          if (isSettledCancellation(result)) {
            session.cancellationSettled = true;
          }
          if (
            session.client.recoveryScope === scope &&
            (result.status === "cancelled" || result.status === "error")
          ) {
            this.reportTerminalResult(session, { done: true, ...result });
          }
          return result;
        })
        .finally(() => {
          session[promiseKey] = undefined;
        });
    }
    return session[promiseKey];
  }

  private async completeInBackground(completion: ModelSetupWizardCompletion | null) {
    if (!completion) {
      return;
    }
    const completedState = this.currentState;
    await this.options.onBackgroundCompletion?.({
      ...completion,
      isCurrent: () => this.currentState === completedState && completion.isCurrent?.() !== false,
    });
  }

  private reportTerminalResult(
    session: WizardSession,
    result: ModelSetupWizardResult,
  ): (() => boolean) | void {
    if (this.isRetired(session) || session.suspended) {
      return;
    }
    const failed =
      result.status === "cancelled" ||
      result.status === "error" ||
      result.status === "not-admitted";
    if (result.done && (session === this.session || failed)) {
      return session.onTerminalResult?.(result);
    }
  }

  private isRetired(session: WizardSession): boolean {
    return session.retired === true || session.retirementGeneration !== this.retirementGeneration;
  }

  private setState(state: ModelSetupWizardState): void {
    clearTimeout(this.session?.externalInputTimer);
    if (this.authLabel) {
      state.authLabel = this.authLabel;
    }
    if (this.authBrandId) {
      state.authBrandId = this.authBrandId;
    }
    this.currentState = state;
    this.options.onChange(state);
  }
}
