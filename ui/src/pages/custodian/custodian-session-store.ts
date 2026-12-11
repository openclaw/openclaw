import type { SystemAgentChatParams, SystemAgentChatResult } from "@openclaw/gateway-protocol";
import { isExplicitAgentChatStart } from "../../../../src/shared/explicit-agent-chat.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";
import type { CustodianTurnAdmission } from "../../components/custodian-alert-contract.ts";
import { t } from "../../i18n/index.ts";
import { initialWizardValue } from "../model-setup/state.ts";
import { CustodianAutoSetup } from "./custodian-auto-setup.ts";
import { CustodianInputDrafts } from "./custodian-input-drafts.ts";
import {
  navigateFromCustodianSetup,
  performCustodianAgentHandoff,
} from "./custodian-navigation.ts";
import {
  createCustodianSessionId,
  loadCustodianSessionId,
  persistCustodianSessionId,
} from "./custodian-session-identity.ts";
import { CustodianSessionOwner } from "./custodian-session-owner.ts";
import type { CustodianConfiguredInferenceState } from "./custodian-session-variant.ts";
import {
  custodianWizardSubmission,
  isCustodianWizardCancelAvailable,
} from "./custodian-wizard-step.ts";
import * as eventNudgeState from "./event-nudge.ts";
import type { CustodianSendOutcome } from "./event-nudge.ts";
import {
  canCallCustodianChat,
  custodianChatParams,
  custodianFailure,
  hasCustodianUserInput,
  type CustodianSessionVariant,
} from "./session-lifecycle.ts";
import {
  createCustodianMessage,
  createCustodianReplyMessage,
  custodianErrorMessage,
  dismissCustodianQuestion,
  CustodianTranscriptLoader,
  hasUnresolvedCustodianQuestion,
  retireCustodianQuestions,
  type CustodianMessage,
} from "./transcript.ts";

const SYSTEM_AGENT_CHAT_TIMEOUT_MS = 190_000;

/** One process-local conversation owner shared by the full page and dock surface. */
export class CustodianSessionStore {
  messages: CustodianMessage[] = [];
  sending = false;
  sensitive = false;
  wizardInputPending = false;
  wizardValue: unknown;
  wizardSecretVisible = false;
  questionReplyUncertain = false;
  error: string | null = null;
  transcript = new CustodianTranscriptLoader(
    () => this.emit(),
    () => this.context?.gateway.snapshot,
  );
  dismissedQuestions = new Set<string>();
  answeredQuestions = new Set<string>();
  activeClient: GatewayBrowserClient | null = null;
  chatAvailable = false;
  eventNudge: eventNudgeState.CustodianEventNudge | null = null;
  eventNudgePending: eventNudgeState.CustodianEventNudge | null = null;
  eventNudgeClosed = false;
  healthNudgeSource: eventNudgeState.CustodianHealthNudgeSource | null = null;
  channelOnboardingNudgeClosed = false;
  earlierBoundaryAfterId: number | null = null;
  abandonedTurnOutcomeUnknown = false;

  readonly autoSetup = new CustodianAutoSetup(() => {
    this.synchronizeClient();
    this.emit();
  });

  private inferenceState: "unverified" | "ready" = "unverified";
  private inputDrafts = new CustodianInputDrafts();
  private context: ApplicationContext | null = null;
  private variant: CustodianSessionVariant = "caretaker";
  private sessionVariant: CustodianSessionVariant | null = null;
  private sessionId = loadCustodianSessionId();
  // Owed after a reconnect or interruption; survives until chat is available again.
  private catchUpPending = false;
  // An interrupted turn may still hold the Gateway's task queue. The next input-free
  // request queues behind it, so history read after that reply includes the turn.
  private rejoinBarrierPending = false;
  private requestEpoch = 0;
  private requestAbort: AbortController | null = null;
  private nextMessageId = 1;
  private retryParams: SystemAgentChatParams | null = null;
  private retryHandoff: {
    client: GatewayBrowserClient;
    epoch: number;
    run: () => Promise<void>;
  } | null = null;
  private sessionClient: GatewayBrowserClient | null = null;
  private sessionOwnershipKey: string | null = null;
  private readonly sessionOwner = new CustodianSessionOwner();
  private sessionStarted = false;
  private configuredInferenceState: CustodianConfiguredInferenceState = "unresolved";
  private gatewayCleanup: (() => void) | null = null;
  private agentCleanup: (() => void) | null = null;
  private eventCleanup: (() => void) | null = null;
  private readonly listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  connect(context: ApplicationContext, variant: CustodianSessionVariant): void {
    const contextChanged = this.context !== context;
    if (!contextChanged && this.variant === variant) {
      return;
    }
    // Subscriptions may publish synchronously, so install the requested mode first.
    this.variant = variant;
    if (contextChanged) {
      this.gatewayCleanup?.();
      this.agentCleanup?.();
      this.eventCleanup?.();
      this.context = context;
      this.inputDrafts.connect(context, () => this.emit());
      const recover = this.transcript.watchAvailability(() => void this.refreshTranscriptIfIdle());
      // Every Gateway transition retires conversation requests and reconciles reconnect recovery synchronously.
      this.gatewayCleanup = context.gateway.subscribe(() => {
        // Reconnect hydration supersedes the queued availability recovery.
        recover();
        this.synchronizeClient();
        this.synchronizeHealthNudge();
        this.emit();
      });
      // Agent receipts reconcile configured inference and conversation admission before another turn can start.
      this.agentCleanup = context.agents.subscribe(() => {
        this.synchronizeClient();
        this.synchronizeHealthNudge();
        this.emit();
      });
      this.eventCleanup = context.gateway.subscribeEvents((event) => {
        if (this.variant !== "caretaker" || this.eventNudgeClosed) {
          return;
        }
        if (event.event === "health") {
          if (this.healthNudgeSource) {
            this.healthNudgeSource.pending = false;
          }
          this.eventNudge = eventNudgeState.classifyCustodianHealthNudge(event.payload);
          this.emit();
        } else if (event.event === "tick") {
          this.synchronizeHealthNudge();
        }
      });
    }
    this.synchronizeClient();
    this.synchronizeHealthNudge();
    this.emit();
  }

  private synchronizeHealthNudge(): void {
    eventNudgeState.synchronizeCustodianHealthNudge(
      this,
      () => this.sessionOwner.key(this.context?.gateway ?? null),
      () => this.emit(),
    );
  }

  get input(): string {
    return this.inputDrafts[this.sensitive ? "sensitive" : "ordinary"].value;
  }

  set input(value: string) {
    this.inputDrafts[this.sensitive ? "sensitive" : "ordinary"] = { value };
  }

  setInput(value: string): void {
    this.input = value;
    this.emit();
  }

  setWizardValue(value: unknown): void {
    this.wizardValue = value;
    this.emit();
  }

  toggleWizardSecretVisibility(): void {
    this.wizardSecretVisible = !this.wizardSecretVisible;
    this.emit();
  }

  hasRealUserTurn(): boolean {
    return this.messages.some((message) => message.role === "user");
  }

  get activeVariant(): CustodianSessionVariant {
    return this.variant;
  }

  get operationEpoch(): number {
    return this.requestEpoch;
  }

  reportError(error: unknown): void {
    this.error = custodianErrorMessage(error);
    this.emit();
  }

  hasUnresolvedQuestion(): boolean {
    return hasUnresolvedCustodianQuestion(
      this.messages,
      this.dismissedQuestions,
      this.answeredQuestions,
      this.wizardInputPending,
      this.questionReplyUncertain,
    );
  }

  private get transcriptBlocked(): boolean {
    return this.sending || this.hasUnresolvedQuestion() || this.transcript.refreshing;
  }

  async refreshTranscriptIfIdle(): Promise<void> {
    const client = this.activeClient;
    if (!client || !this.sessionStarted || !this.chatAvailable) {
      return;
    }
    if (this.transcriptBlocked) {
      if (this.transcript.status.awaitingGateway || this.transcript.status.error !== null) {
        this.transcript.deferRecovery();
      }
      return;
    }
    const refreshed = await this.refreshTranscriptHistory(client, this.requestEpoch);
    if (refreshed && this.abandonedTurnOutcomeUnknown) {
      this.abandonedTurnOutcomeUnknown = false;
      this.emit();
    }
  }

  canRetry(): boolean {
    return (
      (this.retryHandoff?.client === this.activeClient &&
        this.retryHandoff?.epoch === this.requestEpoch) ||
      (this.retryParams !== null && !hasCustodianUserInput(this.retryParams))
    );
  }

  get setupRequired(): boolean {
    return this.configuredInferenceState === "required";
  }

  get canSend(): boolean {
    return (
      this.activeClient !== null &&
      this.chatAvailable &&
      !this.sending &&
      (this.configuredInferenceState === "ready" || this.configuredInferenceState === "utility") &&
      this.inferenceState === "ready"
    );
  }

  get wizardCancelAvailable(): boolean {
    return isCustodianWizardCancelAvailable(this.context);
  }

  async retry(): Promise<void> {
    const handoff = this.retryHandoff;
    if (
      handoff &&
      handoff.client === this.activeClient &&
      handoff.epoch === this.requestEpoch &&
      this.chatAvailable &&
      !this.sending
    ) {
      this.sending = true;
      this.error = null;
      this.emit();
      try {
        await handoff.run();
        if (this.retryHandoff === handoff) {
          this.retryHandoff = null;
        }
      } catch (error) {
        if (handoff.client === this.activeClient && handoff.epoch === this.requestEpoch) {
          this.error = custodianErrorMessage(error);
        }
      } finally {
        if (handoff.epoch === this.requestEpoch) {
          this.sending = false;
          this.emit();
        }
      }
      return;
    }
    const client = this.activeClient;
    const params = this.retryParams;
    if (client && params && !hasCustodianUserInput(params) && this.chatAvailable && !this.sending) {
      return this.initializeSession(client, params, false);
    }
  }

  async send(
    text?: string,
    display?: string,
    questionReply = this.hasUnresolvedQuestion(),
    admission?: CustodianTurnAdmission,
  ): Promise<CustodianSendOutcome> {
    // Trim decides emptiness only; sensitive values may carry meaningful whitespace.
    const input = text ?? this.input;
    const message = this.sensitive ? input : input.trim();
    const client = this.activeClient;
    if (!message.trim() || !client || !this.canSend) {
      this.emit();
      return "rejected";
    }
    const displayText = this.sensitive ? t("custodian.sensitiveReply") : (display ?? message);
    const params = {
      sessionId: this.sessionId,
      ...custodianChatParams(this.variant, message, this.inputDrafts.pluginReference),
    };
    return await this.sendUserTurn(client, params, displayText, questionReply, () => {
      if (admission && (!admission.isCurrent() || !admission.admit())) {
        return false;
      }
      // Explicit actions do not submit the operator's unsent composer draft.
      if (text === undefined) {
        this.input = "";
      }
      return true;
    });
  }

  private async sendUserTurn(
    client: GatewayBrowserClient,
    params: SystemAgentChatParams,
    displayText: string,
    questionReply: boolean,
    admit?: () => boolean,
  ): Promise<CustodianSendOutcome> {
    const questionState = [this.answeredQuestions, this.questionReplyUncertain] as const;
    let replyEpoch: number | undefined;
    const outcome = await this.requestReply(client, params, () => {
      const ordinaryDraft = this.inputDrafts.ordinary;
      if (admit && !admit()) {
        return false;
      }
      const consumedDraft = this.inputDrafts.ordinary;
      this.inputDrafts.resetPrompt(this, this.sensitive);
      replyEpoch = this.requestEpoch;
      if (questionReply) {
        this.questionReplyUncertain = true;
      }
      this.abandonedTurnOutcomeUnknown = false;
      this.answeredQuestions = retireCustodianQuestions(this.messages, this.answeredQuestions);
      const message = createCustodianMessage(this.nextMessageId++, "user", displayText);
      this.messages = [...this.messages, message];
      return () => {
        this.messages = this.messages.filter((entry) => entry !== message);
        this.answeredQuestions = questionState[0];
        if (ordinaryDraft !== consumedDraft && this.inputDrafts.ordinary === consumedDraft) {
          this.inputDrafts.ordinary = ordinaryDraft;
        }
      };
    });
    if (questionReply && this.requestEpoch === replyEpoch) {
      this.questionReplyUncertain = eventNudgeState.questionUncertainty(questionState[1], outcome);
      if (outcome === "rejected") {
        this.answeredQuestions = questionState[0];
      }
      this.emit();
    }
    return outcome;
  }

  sendEventNudge(): Promise<void> {
    return eventNudgeState.sendCustodianEventNudge(this, () => this.emit());
  }

  dismissEventNudge(): void {
    [this.eventNudge, this.eventNudgeClosed] = [null, true];
    this.emit();
  }

  dismissChannelOnboardingNudge(): void {
    this.channelOnboardingNudgeClosed = true;
    this.emit();
    this.context?.replace("custodian");
  }

  openChannelsFromOnboarding(): void {
    this.channelOnboardingNudgeClosed = true;
    this.revokeNavigationAuthority();
    this.emit();
    this.context?.navigate("channels");
  }

  dismissQuestion(message: CustodianMessage): Promise<void> {
    return dismissCustodianQuestion(this, message, () => this.emit());
  }

  answerQuestion(message: CustodianMessage, label: string): Promise<CustodianSendOutcome> {
    const question = message.question;
    if (!question) {
      return Promise.resolve("rejected");
    }
    const option = question.options.find((candidate) => candidate.label === label);
    return this.send(option?.reply ?? label, label, true);
  }

  answerWizardStep(message: CustodianMessage, value: unknown): Promise<CustodianSendOutcome> {
    if (!message.step || !this.wizardInputPending) {
      return Promise.resolve("rejected");
    }
    const submission = custodianWizardSubmission(message.step, value);
    const client = this.activeClient;
    if (!submission || !client || !this.canSend) {
      this.emit();
      return Promise.resolve("rejected");
    }
    const displayText = message.step.sensitive ? t("custodian.sensitiveReply") : submission.display;
    return this.sendUserTurn(
      client,
      { sessionId: this.sessionId, wizardAnswer: submission.answer },
      displayText,
      true,
    );
  }

  cancelWizardStep(message: CustodianMessage): Promise<CustodianSendOutcome> {
    const step = message.step;
    const client = this.canSend ? this.activeClient : null;
    if (!step || !this.wizardInputPending || !client || !this.wizardCancelAvailable) {
      this.emit();
      return Promise.resolve("rejected");
    }
    return this.sendUserTurn(
      client,
      { sessionId: this.sessionId, wizardCancel: { stepId: step.id } },
      t("custodian.cancel"),
      true,
    );
  }

  exitSetup(destination: "chat" | "model-setup" | "profile" = "chat"): void {
    // Leaving setup revokes navigation authority from every in-flight reply.
    // The destination surface separately decides whether to retain or rotate context.
    this.revokeNavigationAuthority();
    navigateFromCustodianSetup(this.context, destination, this.configuredInferenceState);
  }

  private revokeNavigationAuthority(): void {
    this.requestAbort?.abort();
    this.requestAbort = null;
    this.transcript.clearRecovery();
    this.advanceRequestEpoch();
    this.sending = false;
    this.questionReplyUncertain = false;
    this.retryParams = null;
    this.error = null;
  }

  private advanceRequestEpoch(): number {
    this.transcript.invalidate();
    return ++this.requestEpoch;
  }

  private emit(): void {
    this.inputDrafts.reconcile(this);
    this.transcript.settleRecovery(
      this.transcriptBlocked,
      () => void this.refreshTranscriptIfIdle(),
    );
    for (const listener of this.listeners) {
      listener();
    }
  }

  private startSession(client: GatewayBrowserClient, loadTranscript: boolean): void {
    this.sessionVariant = this.variant;
    this.sessionClient = client;
    this.sessionOwnershipKey = this.sessionOwner.key(this.context?.gateway ?? null);
    this.sessionStarted = true;
    this.catchUpPending = false;
    void this.initializeSession(client, this.initialChatParams(), loadTranscript);
  }

  private initialChatParams(): SystemAgentChatParams {
    return { sessionId: this.sessionId, ...custodianChatParams(this.variant) };
  }

  private replaceSessionId(sessionId?: string): void {
    this.sessionId = sessionId ?? createCustodianSessionId();
    persistCustodianSessionId(this.sessionId);
  }

  private abandonPendingUserTurn(pendingParams: SystemAgentChatParams | null): void {
    if (!pendingParams || !hasCustodianUserInput(pendingParams)) {
      return;
    }
    this.retryParams = null;
    // The gateway may already have acted, so keep the warning without retaining replayable text.
    this.abandonedTurnOutcomeUnknown = true;
  }

  private catchUp(client: GatewayBrowserClient): void {
    this.catchUpPending = false;
    const abandoned = this.abandonedTurnOutcomeUnknown;
    if (!this.rejoinBarrierPending && !this.questionReplyUncertain && !abandoned) {
      void this.refreshTranscriptIfIdle();
      return;
    }
    // A SUBMITTED reply with an unknown outcome blocks the idle refresh by
    // design; only a full rejoin can settle it — the Gateway session owns
    // whether the answer was consumed and which control is live now, and its
    // projection re-renders the authoritative state. A merely displayed
    // unanswered card keeps its state; the session still awaits it. The outcome
    // flags stay set until the barrier completes, so an interrupted rejoin
    // restarts here on the next connection.
    this.rejoinBarrierPending = true;
    // Turns persist only when they finish, so reading before the barrier would
    // replace a running turn's optimistic row with history that lacks it.
    void this.initializeSession(client, this.initialChatParams(), !abandoned);
  }

  private restartVolatileSession(client: GatewayBrowserClient): void {
    this.replaceSessionId();
    this.answeredQuestions = retireCustodianQuestions(this.messages, this.answeredQuestions);
    this.inputDrafts.resetPrompt(this, false);
    this.wizardInputPending = this.questionReplyUncertain = false;
    this.earlierBoundaryAfterId = this.messages.at(-1)?.id ?? null;
    this.startSession(client, false);
  }

  private synchronizeClient(): void {
    const context = this.context;
    if (!context) {
      return;
    }
    const snapshot = context.gateway.snapshot;
    const isMember = snapshot.hello?.auth.roleAllowsAdmin === false;
    const client = snapshot.phase === "connected" ? snapshot.client : null;
    const chatSupported = canCallCustodianChat(snapshot);
    const accessError =
      !chatSupported && this.variant === "new-agent"
        ? t(isMember ? "custodian.adminAccessRequired" : "custodian.accessRequired")
        : null;
    const ownershipKey = this.sessionOwner.key(context.gateway);
    this.autoSetup.synchronize(context, this.variant === "onboarding", ownershipKey);
    const configuredInferenceState = this.autoSetup.configuredInferenceState;
    const inferenceStateChanged = configuredInferenceState !== this.configuredInferenceState;
    this.configuredInferenceState = configuredInferenceState;
    const variantChanged = this.sessionStarted && this.sessionVariant !== this.variant;
    const reconnected = this.sessionStarted && client !== null && this.activeClient === null;
    const clientReplaced = this.sessionStarted && client !== null && client !== this.sessionClient;
    const ownershipChanged =
      this.sessionOwnershipKey !== null && ownershipKey !== this.sessionOwnershipKey;
    if (
      client === this.activeClient &&
      !variantChanged &&
      !clientReplaced &&
      !ownershipChanged &&
      this.chatAvailable === (chatSupported && configuredInferenceState !== "unresolved") &&
      (!client || chatSupported || this.error === accessError) &&
      !inferenceStateChanged
    ) {
      return;
    }
    const requestWasPending = this.sending && this.retryParams !== null;
    const pendingParams = requestWasPending ? this.retryParams : null;
    if (requestWasPending) {
      this.rejoinBarrierPending = this.catchUpPending = true;
      this.abandonPendingUserTurn(pendingParams);
    }
    if (client !== this.activeClient || ownershipChanged) {
      this.transcript.clearRecovery();
    }
    this.activeClient = client;
    this.advanceRequestEpoch();
    this.sending = false;
    this.chatAvailable = false;
    if (variantChanged || ownershipChanged) {
      // A different operator gets a new server owner binding; route changes retain
      // the stable companion id but rebuild their visible transcript projection.
      if (ownershipChanged) {
        this.replaceSessionId();
        // A freshly minted id cannot address a running turn.
        this.rejoinBarrierPending = false;
      }
      [this.eventNudge, this.eventNudgePending] = [null, null];
      this.eventNudgeClosed = false;
      this.abandonedTurnOutcomeUnknown = false;
      this.sessionStarted = false;
      this.clearConversation();
    } else if (client && (clientReplaced || reconnected)) {
      this.requestAbort?.abort();
      this.requestAbort = null;
      this.sessionClient = client;
      this.sessionOwnershipKey = ownershipKey;
      this.catchUpPending = true;
    }
    if (!client) {
      return;
    }
    if (!chatSupported) {
      if (this.catchUpPending) {
        this.sessionStarted = false;
      }
      this.error = accessError;
      return;
    }
    if (configuredInferenceState === "unresolved") {
      return;
    }
    this.chatAvailable = true;
    if (configuredInferenceState === "required") {
      this.sessionStarted = false;
      this.clearConversation();
      return;
    }
    if (this.sessionStarted) {
      if (this.catchUpPending) {
        this.catchUp(client);
      } else if (!this.retryParams) {
        this.error = null;
      }
      return;
    }
    this.clearConversation(true);
    this.startSession(client, true);
  }

  private async initializeSession(
    client: GatewayBrowserClient,
    params: SystemAgentChatParams,
    loadTranscript = true,
  ): Promise<void> {
    const epoch = this.advanceRequestEpoch();
    this.sending = true;
    this.inferenceState = "unverified";
    this.error = null;
    this.retryParams = params;
    this.emit();
    if (loadTranscript) {
      await this.refreshTranscriptHistory(client, epoch);
    }
    if (epoch !== this.requestEpoch || client !== this.activeClient) {
      return;
    }
    await this.requestReply(client, params);
  }

  private async refreshTranscriptHistory(
    client: GatewayBrowserClient,
    epoch: number,
  ): Promise<boolean> {
    const isCurrent = () => epoch === this.requestEpoch && client === this.activeClient;
    const transcript = await this.transcript.loadMessages(
      client,
      epoch,
      this.nextMessageId,
      isCurrent,
    );
    if (!transcript) {
      return false;
    }
    [this.messages, this.nextMessageId] = [transcript.messages, transcript.nextMessageId];
    this.earlierBoundaryAfterId = this.messages.at(-1)?.id ?? null;
    this.emit();
    return true;
  }

  private clearConversation(preserveDraft = false): void {
    this.messages = [];
    this.dismissedQuestions = new Set();
    this.answeredQuestions = new Set();
    this.retryParams = null;
    this.retryHandoff = null;
    this.error = null;
    this.transcript.reset();
    this.inferenceState = "unverified";
    // Initial metadata may arrive after a local draft; only replacement owners clear it.
    if (!preserveDraft) {
      this.inputDrafts.ordinary = { value: "" };
    }
    this.inputDrafts.resetPrompt(this, false);
    this.wizardInputPending = this.questionReplyUncertain = false;
    this.earlierBoundaryAfterId = null;
  }

  private async requestReply(
    client: GatewayBrowserClient,
    params: SystemAgentChatParams,
    admit?: () => false | (() => void),
  ): Promise<CustodianSendOutcome> {
    const context = this.context;
    if (!context) {
      return "rejected";
    }
    const explicitStart =
      !this.sensitive && !this.wizardInputPending && isExplicitAgentChatStart(params.message);
    const requestedSessionKey = context.gateway.snapshot.sessionKey?.trim();
    const requestedPath = context.router.getState().location.pathname;
    const canRequest = () =>
      client === this.activeClient &&
      context.gateway.snapshot.client === client &&
      canCallCustodianChat(context.gateway.snapshot);
    if (!canRequest()) {
      return "rejected";
    }
    this.requestAbort?.abort();
    const requestAbort = new AbortController();
    this.requestAbort = requestAbort;
    const epoch = this.advanceRequestEpoch();
    this.retryHandoff = null;
    let delivery: eventNudgeState.CustodianSendDelivery = "unsent";
    let rollbackUnsent: false | (() => void) | undefined;
    this.sending = true;
    this.error = null;
    this.retryParams = params;
    this.emit();
    try {
      if (epoch !== this.requestEpoch || !canRequest() || (rollbackUnsent = admit?.()) === false) {
        if (this.retryParams === params) {
          this.retryParams = null;
        }
        return "rejected";
      }
      // Admission publishes the turn; dispatch before observers can rotate its owner.
      const pending = client.request<SystemAgentChatResult>("openclaw.chat", params, {
        timeoutMs: SYSTEM_AGENT_CHAT_TIMEOUT_MS,
        onSent: () => {
          delivery = "sent";
        },
        signal: requestAbort.signal,
      });
      this.emit();
      const result = await pending;
      delivery = "received";
      if (epoch !== this.requestEpoch || client !== this.activeClient) {
        return "sent";
      }
      this.replaceSessionId(result.sessionId);
      this.inputDrafts.resetPrompt(this, result.sensitive === true);
      this.wizardInputPending = result.wizardInputPending === true;
      this.inferenceState = "ready";
      if (this.rejoinBarrierPending && !hasCustodianUserInput(params)) {
        // Runs before the reply is appended, so a projected live control stays
        // below the reconciled rows. An interrupted read re-arms through retryParams.
        const refreshed = await this.refreshTranscriptHistory(client, epoch);
        if (epoch !== this.requestEpoch || client !== this.activeClient) {
          return "sent";
        }
        // This reply settled the live control; only history settles the turn.
        this.questionReplyUncertain = false;
        if (refreshed) {
          this.rejoinBarrierPending = this.abandonedTurnOutcomeUnknown = false;
        } else {
          this.transcript.deferRecovery();
        }
      }
      this.retryParams = null;
      const step = result.step;
      this.wizardValue = step ? initialWizardValue(step) : undefined;
      if (step?.type === "text" && !step.sensitive && params.wizardAnswer?.stepId === step.id) {
        this.wizardValue = params.wizardAnswer.value;
      }
      const message = createCustodianReplyMessage(this.nextMessageId++, result);
      this.messages = [...this.messages, message];
      if (result.handoff?.kind === "model-accounts") {
        this.exitSetup("profile");
      } else if (result.action === "open-agent") {
        const handoffParams = {
          context,
          ...(result.agentId ? { agentId: result.agentId } : {}),
          hatchDraft: result.agentDraft === "hatch",
          startFirstTurn: explicitStart,
          ...(explicitStart ? { sessionKey: requestedSessionKey } : {}),
          isCurrent: () =>
            epoch === this.requestEpoch &&
            client === this.activeClient &&
            (!explicitStart || context.router.getState().location.pathname === requestedPath),
        };
        const retry = {
          client,
          epoch,
          run: async () => {
            const handoff = await performCustodianAgentHandoff(handoffParams);
            if (handoff === "exit-setup") {
              this.exitSetup();
            }
          },
        };
        this.retryHandoff = retry;
        await retry.run();
        if (this.retryHandoff === retry) {
          this.retryHandoff = null;
        }
      } else if (result.action === "exit") {
        this.exitSetup();
      }
      return "sent";
    } catch (error) {
      if (epoch === this.requestEpoch && client === this.activeClient) {
        // Only a known-unsent turn may restore its unchanged draft; newer edits,
        // receipts, sensitive input and replacement conversations stay untouched.
        if (delivery === "unsent" && rollbackUnsent) {
          rollbackUnsent();
        }
        this.error = custodianErrorMessage(error);
        const { inferenceUnavailable, sessionInvalidated } = custodianFailure(error);
        if (inferenceUnavailable) {
          this.inferenceState = "unverified";
          // Recheck the runtime without replaying a user turn that may have reached the Gateway.
          this.retryParams = this.initialChatParams();
        }
        if (sessionInvalidated && hasCustodianUserInput(params)) {
          // Retained transcript rows are display context only; the next turn needs a fresh id.
          this.restartVolatileSession(client);
          this.error = t("custodian.sessionRestarted", { error: custodianErrorMessage(error) });
        } else if (sessionInvalidated) {
          this.replaceSessionId();
          this.retryParams = { ...params, sessionId: this.sessionId };
          this.error = t("custodian.sessionRestarted", { error: custodianErrorMessage(error) });
        }
      }
      if (hasCustodianUserInput(params) && this.retryParams === params) {
        // User turns have no idempotency key and are never replayed after an ambiguous failure.
        this.retryParams = null;
      }
      return eventNudgeState.classifyCustodianSendFailure(error, delivery);
    } finally {
      if (this.requestAbort === requestAbort) {
        this.requestAbort = null;
      }
      if (epoch === this.requestEpoch) {
        this.sending = false;
      }
      this.emit();
    }
  }
}

export const custodianSessionStore = new CustodianSessionStore();
