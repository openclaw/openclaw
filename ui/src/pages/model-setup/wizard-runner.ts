import { isHttpUrl } from "@openclaw/net-policy/url-protocol";
import { raceWithTimeout } from "@openclaw/retry";
import type {
  WizardStartResult,
  WizardStatusResult,
} from "../../../../packages/gateway-protocol/src/schema/wizard.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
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
import { generateUUID } from "../../lib/uuid.ts";
import type { FirstRunSetup } from "./first-run-setup.ts";
import {
  MODEL_SETUP_AUTH_START_TIMEOUT_MS,
  MODEL_SETUP_WIZARD_NEXT_TIMEOUT_MS,
  type ModelSetupWizardResult,
  type ModelSetupWizardStartMethod,
  type ModelSetupWizardRecovery,
  type ModelSetupWizardState,
  wizardStateFromResult,
} from "./state.ts";

export type McpCardOrigin = { agentId: string; sessionKey: string };

export type ModelSetupWizardCompletion = {
  startMethod: ModelSetupWizardStartMethod;
  preparedModelRef?: string;
  activationTargetId?: string;
  modelActivation?: WizardNextResult["modelActivation"];
  isCurrent?: () => boolean;
};

type WizardTerminalObserver = (result: ModelSetupWizardResult) => (() => boolean) | void;

type SignInHandoff = { kind: "native"; window?: never } | { kind: "tab"; window: WindowProxy };

function reserveSignInHandoff(deferBrowserTab = false): SignInHandoff | undefined {
  if (hasNativeExternalLink()) {
    // WKWebView cannot reserve a blank tab. Keep this click's one handoff on the live wizard.
    return navigator.userActivation?.isActive ? { kind: "native" } : undefined;
  }
  const tab = deferBrowserTab ? null : reserveExternalWindowForDeferredNavigation();
  return tab ? { kind: "tab", window: tab } : undefined;
}

export type WizardRunnerOptions = {
  deferBrowserTab?: boolean;
  getClient: () => GatewayBrowserClient | null;
  getAgentId: () => string | null;
  onChange: (state: ModelSetupWizardState) => void;
  onBackgroundCompletion?: (completion: ModelSetupWizardCompletion) => Promise<void>;
  onSessionMissing?: () => void;
  onStart?: (
    method: ModelSetupWizardStartMethod,
    activation?: Parameters<FirstRunSetup["beginActivation"]>[0],
  ) => WizardTerminalObserver | undefined;
  requestFailedMessage: () => string;
  cancelledMessage: () => string;
  sessionExpiredMessage: () => string;
  gatewayNotRespondingMessage: () => string;
};

type WizardSession = {
  client: GatewayBrowserClient;
  sessionId: string;
  authChoice: string;
  authKind?: ProviderLoginOption["kind"];
  handoff?: SignInHandoff;
  openedUrl?: string;
  cardSignIn?: boolean;
  externalInputTimer?: ReturnType<typeof setTimeout>;
  externalInputRequest?: Promise<ModelSetupWizardCompletion | null>;
  admitted?: boolean;
  suspended?: boolean;
  retired?: boolean;
  retirementGeneration: number;
  terminalResult?: ModelSetupWizardResult;
  cancellationRequested?: boolean;
  cancellationPromise?: Promise<WizardStatusResult>;
  inputClosurePromise?: Promise<WizardStatusResult>;
  abortController: AbortController;
  startMethod: ModelSetupWizardStartMethod;
  activationTargetId?: string;
  onTerminalResult?: WizardTerminalObserver;
};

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
    // A new attempt replaces a settled one's result or typed failure; a live session stays.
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
    // A suspended wizard cannot receive its sign-in URL; a resumed step still
    // offers that URL as an explicit link.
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
    // Retire the old request handle, not its Gateway-owned wizard. A reply or
    // timeout from the old transport must not cancel the resumed operation.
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
      // Never repeat start or the last answer: either may have committed before
      // the socket closed. The existing wizard owns the next visible step.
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
      onTerminalResult: this.options.onStart?.(
        startMethod,
        "kind" in params
          ? params
          : startMethod === "openclaw.setup.auth.start" && "authChoice" in params
            ? { ...params, kind: "provider-auth", wizard }
            : startMethod === "models.authLogin"
              ? { kind: "provider-login", wizard }
              : undefined,
      ),
    };
    this.pendingSignIn = undefined;
    this.session = session;
    this.setState({ phase: "starting", authChoice });
    try {
      const agentId =
        "agentId" in params
          ? params.agentId
          : startMethod === "mcp.authLogin"
            ? null
            : this.options.getAgentId();
      const request = client
        .request<WizardStartResult>(
          startMethod,
          {
            sessionId: session.sessionId,
            ...params,
            ...(agentId ? { agentId } : {}),
          },
          { timeoutMs: null },
        )
        .catch((error: unknown): ModelSetupWizardResult => {
          if (!isSetupAdmissionBusyError(error)) {
            throw error;
          }
          // Normalize only the retained start's proven non-admission, including
          // late replies after deadline/disposal, through exact terminal cleanup.
          return {
            done: true,
            status: "not-admitted",
            error: formatUiError(error, this.options.requestFailedMessage()),
          };
        });
      const started = await this.awaitWizardStart(session, request);
      if (started.done) {
        return this.applyResult(session, started, onAdmissionRefusal);
      }
      session.admitted = true;
      if (session !== this.session) {
        // Admission can finish after cancellation; release only its original session.
        await this.cancelSession(session);
        return null;
      }
      return await this.requestNext(session);
    } catch (error) {
      this.handleError(error, session);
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
    // After handing a card sign-in to the browser, leaving this chat only retires its UI.
    // The Gateway still owns the callback, explicit cancellation and connection lifetime.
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
        // Cancellation acknowledges the abort before provider teardown releases
        // admission. Status waits for that release; a purged session is settled.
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
    // Protected preparation may decline cancellation. Keep the admitted wizard
    // and its outstanding next request so the same auth flow can reach a checkpoint.
    if (result?.status === "running") {
      session.cancellationRequested = false;
      return "running";
    }
    return undefined;
  }

  close(options: { retireOwner?: boolean } = {}): void {
    // Only owner loss retires detached cleanup. Ordinary close still lets a
    // late same-owner admission be cancelled and its exact receipt be cleared.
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
    request: Promise<ModelSetupWizardResult>,
  ): Promise<ModelSetupWizardResult> {
    let timedOut = false;
    // Gateway request abort/deadline retirement discards the late session needed for cleanup.
    const retainedRequest = request.then(async (result) => {
      if (timedOut) {
        if (result.done) {
          this.reportTerminalResult(session, result);
        } else {
          await this.cancelSession(session);
        }
      }
      return result;
    });
    return await raceWithTimeout(retainedRequest, MODEL_SETUP_AUTH_START_TIMEOUT_MS, () => {
      timedOut = true;
      throw new Error(this.options.gatewayNotRespondingMessage());
    });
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
        (session.authKind === "oauth" || session.authKind === "device-code")
      ) {
        if (result.step.externalUrl || result.step.deviceCode) {
          // The next request can wait for the browser callback without another
          // step. Keep its recovery actions visible while acknowledging this note.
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
      // Gateway-owned progress has no user control to trigger the next poll.
      // Keep it in this request chain so its mutation owner settles with it.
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
    // A device-code sign-in falls back to this browser step when its provider has no device code;
    // a native runtime's own sign-in asks for its code the same way during runtime setup.
    if (
      next.phase === "step" &&
      (session.authKind === "oauth" ||
        session.authKind === "device-code" ||
        session.startMethod === "openclaw.setup.runtime.start") &&
      next.step.type === "text" &&
      !next.step.sensitive &&
      next.step.externalUrl
    ) {
      next = { ...next, externalAuthInput: true };
    }
    // Only the reply to a rejected answer names its reason; the automatic callback read of the
    // same step keeps it. A new answer clears it before its request.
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
      this.openSignInUrl(session, next.step.privateSetupViewer ? undefined : next.step.externalUrl);
      if (next.externalAuthInput) {
        this.watchExternalInput(session, next);
      } else if (next.step.privateSetupViewer || next.step.executor !== "gateway") {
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
    // Only the browser callback can settle this input without an answer. One
    // wizard read per second stops as soon as this exact presentation changes.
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
        if (completion) {
          const completedState = this.currentState;
          const isCurrent = completion.isCurrent;
          await this.options.onBackgroundCompletion?.({
            ...completion,
            isCurrent: () => this.currentState === completedState && isCurrent?.() !== false,
          });
        }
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

  private handleError(error: unknown, session: WizardSession): void {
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
    } else {
      void this.cancelSession(session);
    }
    const message = sessionExpired
      ? this.options.sessionExpiredMessage()
      : formatUiError(error, this.options.requestFailedMessage());
    this.setState({ phase: "error", message });
  }

  private async cancelSession(session: WizardSession): Promise<void> {
    try {
      await this.sendCancellation(
        session,
        session.startMethod === "models.authLogin" ||
          session.startMethod === "mcp.authLogin" ||
          session.startMethod === "openclaw.setup.runtime.start",
      );
    } catch {
      // Detached cleanup is best effort; explicit cancellation surfaces failures.
    }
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
      // Disposal must close input even when a pending user cancellation can
      // still return running for a protected credential write.
      session[promiseKey] = session.client
        .request<WizardStatusResult>(
          "wizard.cancel",
          { sessionId: session.sessionId, ...(closeInput ? { closeInput: true } : {}) },
          { timeoutMs: MODEL_SETUP_AUTH_START_TIMEOUT_MS },
        )
        .then((result) => {
          if (result.status === "cancelled" || result.status === "error") {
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

  private reportTerminalResult(
    session: WizardSession,
    result: ModelSetupWizardResult,
  ): (() => boolean) | void {
    // Confirmed failure/cancellation owns exact receipt cleanup after presentation retires.
    // Success and visible state still require this runner's live session.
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
