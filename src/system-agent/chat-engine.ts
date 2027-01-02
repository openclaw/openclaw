import type {
  SystemAgentChatParams,
  SystemAgentWizardCancel,
  WizardAnswer,
} from "../../packages/gateway-protocol/src/index.js";
import { runOutsidePreparedModelRuntimePluginGenerationScope } from "../agents/prepared-model-runtime-generation-scope.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { RuntimeEnv } from "../runtime.js";
import {
  cleanupSystemAgentSession,
  createSystemAgentSession,
  runSystemAgentTurn,
  type SystemAgentSession,
  type SystemAgentTurnRunner,
} from "./agent-turn.js";
import type { SystemAgentAssistantTurn } from "./assistant.js";
import { reviewChannelBotSetting } from "./channel-bot-setting.js";
import { SystemAgentChatHistory } from "./chat-history.js";
import {
  ChatWizardHost,
  type ChatWizardResult,
  type SystemAgentChatReply,
} from "./chat-wizard-host.js";
import {
  describeSystemAgentConfigApproval,
  formatSystemAgentConfigApprovalRefusal,
  isSystemAgentSensitiveConfigValue,
} from "./config-redaction.js";
import {
  applyTurnDirective,
  agentHandoffReturnHint,
  createSystemAgentApprovalReply,
  createCaptureRuntime,
  formatSystemAgentTurnInput,
  finishSystemAgentPersistentOperation,
  resolveSystemAgentConfigWriteRepair,
  verifySystemAgentConfigAfterWrite,
  type CaptureRuntime,
} from "./dialogue.js";
import {
  explainPastedSystemAgentError,
  SYSTEM_AGENT_ERROR_HISTORY_TEXT,
} from "./error-explanation.js";
import type { SystemAgentGreetingPlanner } from "./greeting.js";
import {
  SystemAgentInferenceUnavailableError,
  isSystemAgentInferenceUnavailableError,
} from "./inference-error.js";
import {
  requireSystemAgentInferenceRoute,
  requireSystemAgentPersistentApplyInference,
} from "./inference-guard.js";
import { isSystemAgentNavigationOperation } from "./operation-types.js";
import {
  getRegularAgentSetupNotice,
  resolveTuiAgentId,
  SystemAgentOperationExitError,
} from "./operations-execution-helpers.js";
import { isInvalidConfigSetOperation } from "./operations-internal.js";
import {
  describeSystemAgentPersistentOperation,
  executeSystemAgentOperation,
  isPersistentSystemAgentOperation,
  parseSystemAgentHostCommand,
  parseSystemAgentOperation,
  redactSensitiveCommandText,
  SYSTEM_AGENT_OPERATOR_NAVIGATION_HANDOFF,
  type SystemAgentCommandDeps,
  type SystemAgentOperation,
  type SystemAgentOperatorProposal,
  type SystemAgentOperationResult,
} from "./operations.js";
import {
  hashSystemAgentOperation,
  classifySystemAgentApprovalText,
  isSystemAgentStandaloneDecline,
  resolveOperatorApprovalDecision,
  resolvePendingOperatorProposal,
  SYSTEM_AGENT_APPROVAL_APPLICATION_UNCONFIRMED_TEXT,
  SYSTEM_AGENT_APPROVAL_TERMINAL_MESSAGES,
  type SystemAgentApprovalIntent,
} from "./operator-approval.js";
import { loadSystemAgentOverview, type SystemAgentOverview } from "./overview.js";
import type { SystemAgentVerifiedInferenceBinding } from "./verified-inference.js";

export { SystemAgentWizardAnswerError } from "./chat-wizard-host.js";

export type SystemAgentChatTurnOptions = {
  uiContext?: SystemAgentChatParams["context"];
  askWorker?: (message: string) => Promise<string>;
  assertCurrent?: () => void;
};

export type SystemAgentChatEngineOptions = {
  readonly verifiedInference?: SystemAgentVerifiedInferenceBinding;
  prepareInference?: () => Promise<SystemAgentVerifiedInferenceBinding>;
  disposeWorkerSession?: () => Promise<void>;
  yes?: boolean;
  deps?: SystemAgentCommandDeps;
  runAgentTurn?: SystemAgentTurnRunner;
  surface?: "cli" | "gateway";
  operatorApprovalOnly?: boolean;
  requesterAgentId?: string;
};

type PersistentApplyGuard = () => void;

export class SystemAgentChatEngine {
  private readonly history = new SystemAgentChatHistory();
  private inference?: {
    binding: SystemAgentVerifiedInferenceBinding;
    session: SystemAgentSession;
  };
  private readonly wizard: ChatWizardHost;
  private pending: SystemAgentOperation | null = null;
  private pendingExactConfig = false;
  private pendingDescription?: string;
  private proposalResolution: "approved" | "declined" | undefined;
  private turnQueue: Promise<unknown> = Promise.resolve();

  private get inferenceRuntime() {
    if (!this.inference) {
      throw new SystemAgentInferenceUnavailableError("conversation");
    }
    return this.inference;
  }

  constructor(private readonly options: SystemAgentChatEngineOptions) {
    const binding = options?.verifiedInference;
    if (!binding && !options?.prepareInference && !options?.disposeWorkerSession) {
      throw new SystemAgentInferenceUnavailableError("conversation");
    }
    if (binding) {
      this.inference = { binding, session: createSystemAgentSession(binding) };
    }
    this.wizard = new ChatWizardHost({
      surface: options.surface,
      beforePersistentApply: async (runtime) => {
        await this.requirePersistentApplyInference(runtime);
      },
    });
  }

  propose(operation: SystemAgentOperation): string {
    this.clearPendingProposals();
    this.pending = this.recordCreateAgentRequester(operation);
    return describeSystemAgentPersistentOperation(this.pending);
  }

  getPendingOperatorProposal(): SystemAgentOperatorProposal | null {
    const proposal = resolvePendingOperatorProposal(
      this.pending,
      this.inference?.session.proposalRef ?? {},
    );
    if (!proposal) {
      return null;
    }
    const operation = this.recordCreateAgentRequester(proposal.operation);
    const described = this.pendingDescription
      ? { ...proposal, description: this.pendingDescription }
      : proposal;
    return operation === proposal.operation
      ? described
      : { ...described, operation, hash: hashSystemAgentOperation(operation) };
  }

  async resolveOperatorApproval(
    decision: "allow-once" | "allow-always" | "deny" | null,
    proposalHash: string,
    beforePersistentApply?: () => void,
    terminalStatus?: "expired" | "cancelled",
  ): Promise<SystemAgentChatReply | null> {
    return await this.enqueueTurn(async () => {
      const exactConfig = this.pendingExactConfig;
      const reply = await resolveOperatorApprovalDecision<SystemAgentChatReply>({
        decision,
        proposalHash,
        getProposal: () => this.getPendingOperatorProposal(),
        clear: () => this.clearPendingProposals(),
        apply: async (operation) => {
          this.proposalResolution = "approved";
          return await this.applyApprovedPersistentOperation(
            operation,
            beforePersistentApply,
            exactConfig,
          );
        },
        denied: () => {
          this.proposalResolution = "declined";
          return { text: "Denied. No change.", action: "none" as const, applied: false };
        },
      });
      if (reply && terminalStatus && !reply.applied) {
        reply.text = SYSTEM_AGENT_APPROVAL_TERMINAL_MESSAGES[terminalStatus];
      }
      const reviewingPlugin =
        this.pending?.kind === "plugin-install" && this.pending.capabilityReview;
      if (reply && decision === "allow-once" && !reply.applied && !reviewingPlugin) {
        reply.text += ` ${SYSTEM_AGENT_APPROVAL_APPLICATION_UNCONFIRMED_TEXT}`;
      }
      this.history.appendAssistant(reply?.text || undefined);
      return reply;
    });
  }

  noteAssistantMessage(text: string): void {
    this.history.appendAssistant(text);
  }

  seedHistory(turns: readonly SystemAgentAssistantTurn[]): void {
    this.history.seed(turns);
  }

  historyLength(): number {
    return this.history.length;
  }

  historySince(index: number): SystemAgentAssistantTurn[] {
    return this.history.since(index);
  }

  async dispose(): Promise<void> {
    try {
      this.wizard.dispose();
      if (this.inference) {
        await cleanupSystemAgentSession(this.inference.session);
      }
    } finally {
      await this.options.disposeWorkerSession?.();
    }
  }

  decorateRejoinReply(reply: SystemAgentChatReply): SystemAgentChatReply {
    return this.decorateReply(reply);
  }

  async handle(text: string, options?: SystemAgentChatTurnOptions): Promise<SystemAgentChatReply> {
    return await this.enqueueTurn(async () => {
      const explanation = !this.options.operatorApprovalOnly && explainPastedSystemAgentError(text);
      if (explanation) {
        return this.completeTurn(
          { text: explanation, action: "none" },
          SYSTEM_AGENT_ERROR_HISTORY_TEXT,
        );
      }
      const exactConfig =
        !this.wizard.active &&
        (parseSystemAgentHostCommand(text, this.options.requesterAgentId) ||
          (this.pendingExactConfig && classifySystemAgentApprovalText(text) !== "other"));
      const delegatedApprovalPending =
        !this.wizard.active &&
        this.options.operatorApprovalOnly &&
        this.getPendingOperatorProposal();
      if (!exactConfig && !delegatedApprovalPending && !options?.askWorker) {
        await this.requireVerifiedInference();
      }
      const sensitiveTurn = this.wizard.sensitiveInputPending;
      const reply = await this.resolveTurn(text, options);
      return this.completeTurn(
        reply,
        sensitiveTurn ? "<redacted secret>" : redactSensitiveCommandText(text),
      );
    });
  }

  async answerWizard(answer: WizardAnswer): Promise<SystemAgentChatReply> {
    return await this.enqueueTurn(async () => {
      await this.requireVerifiedInference();
      const result = await this.wizard.answer(answer);
      return this.completeTurn(
        { text: await this.finishWizardText(result), action: "none" },
        result.userHistoryText,
      );
    });
  }

  async cancelWizard(cancel: SystemAgentWizardCancel): Promise<SystemAgentChatReply> {
    return await this.enqueueTurn(async () => {
      const result = await this.wizard.cancel(cancel);
      return this.completeTurn(
        { text: await this.finishWizardText(result), action: "none" },
        result.userHistoryText,
      );
    });
  }

  private enqueueTurn<T>(run: () => Promise<T>): Promise<T> {
    const turn = this.turnQueue.then(run);
    this.turnQueue = turn.catch(() => undefined);
    return turn;
  }

  private decorateReply(reply: SystemAgentChatReply): SystemAgentChatReply {
    const pending =
      !this.options.operatorApprovalOnly &&
      !this.wizard.active &&
      reply.action === "none" &&
      !reply.question &&
      !reply.handoff
        ? this.getPendingOperatorProposal()
        : null;
    const approval = pending
      ? createSystemAgentApprovalReply(pending.operation, undefined, pending.description)
      : null;
    return this.wizard.decorateReply(
      approval
        ? {
            ...reply,
            text: [reply.text, approval.text].filter(Boolean).join("\n\n"),
            question: approval.question,
          }
        : reply,
    );
  }

  private completeTurn(reply: SystemAgentChatReply, userHistoryText: string): SystemAgentChatReply {
    const completed = this.decorateReply(reply);
    this.history.appendTurn(userHistoryText, completed.text);
    return completed;
  }

  async loadOverview(): Promise<SystemAgentOverview> {
    const route = await this.requireVerifiedInference();
    const overview = await (this.options.deps?.loadOverview ?? loadSystemAgentOverview)({
      agentId: route.agentId,
    });
    return route.modelTarget === "utility"
      ? { ...overview, setupModel: route.modelLabel }
      : { ...overview, defaultModel: route.modelLabel };
  }

  async planGreeting(
    params: Parameters<SystemAgentGreetingPlanner>[0],
  ): ReturnType<SystemAgentGreetingPlanner> {
    await this.requireVerifiedInference();
    const runPlanner = async () =>
      await import("./assistant.js").then(({ planSystemAgentGreetingWithConfiguredModel }) =>
        planSystemAgentGreetingWithConfiguredModel({
          ...params,
          verifiedInference: this.inferenceRuntime.binding,
        }),
      );
    const requesterAgentId = this.options.requesterAgentId?.trim();
    const plan =
      requesterAgentId && requesterAgentId !== this.inferenceRuntime.binding.execution.agentId
        ? await runOutsidePreparedModelRuntimePluginGenerationScope(runPlanner)
        : await runPlanner();
    if (plan) {
      await this.requireVerifiedInference();
    }
    return plan;
  }

  private async requireVerifiedInference() {
    await this.prepareInferenceSession();
    const binding = this.inferenceRuntime.binding;
    if (this.inferenceRuntime.session.verifiedInference !== binding) {
      return this.throwInferenceUnavailable();
    }
    return await requireSystemAgentInferenceRoute(binding, "conversation", (failures) =>
      this.throwInferenceUnavailable(failures),
    );
  }

  private async requirePersistentApplyInference(runtime: RuntimeEnv) {
    await this.prepareInferenceSession();
    const binding = this.inferenceRuntime.binding;
    if (this.inferenceRuntime.session.verifiedInference !== binding) {
      return this.throwInferenceUnavailable();
    }
    return await requireSystemAgentPersistentApplyInference({ binding, runtime }, (failures) =>
      this.throwInferenceUnavailable(
        isSystemAgentInferenceUnavailableError(failures[0]) ? failures[0].failures : failures,
        false,
      ),
    );
  }

  private async prepareInferenceSession(): Promise<void> {
    if (!this.inference) {
      const binding = await this.options.prepareInference?.();
      if (!binding) {
        throw new SystemAgentInferenceUnavailableError("conversation");
      }
      this.inference = { binding, session: createSystemAgentSession(binding) };
    }
  }

  private rebindVerifiedInference(binding: SystemAgentVerifiedInferenceBinding): void {
    if (binding.execution.agentId !== this.inferenceRuntime.binding.execution.agentId) {
      return;
    }
    delete this.inferenceRuntime.session.cliSession;
    this.inference = { binding, session: this.inferenceRuntime.session };
    this.inferenceRuntime.session.verifiedInference = binding;
  }

  private throwInferenceUnavailable(failures: readonly unknown[] = [], cancelWizard = true): never {
    this.clearPendingProposals();
    this.proposalResolution = undefined;
    this.wizard.clearHandoff();
    if (this.inference) {
      delete this.inference.session.cliSession;
    }
    if (cancelWizard) {
      this.wizard.dispose();
    }
    this.history.clear();
    throw new SystemAgentInferenceUnavailableError("conversation", failures, "route-changed");
  }

  private async resolveTurn(
    text: string,
    options?: SystemAgentChatTurnOptions,
  ): Promise<SystemAgentChatReply> {
    if (this.wizard.active) {
      const result = await this.wizard.resolveReply(text);
      return { text: await this.finishWizardText(result), action: "none" };
    }
    const trimmed = text.trim();
    if (!trimmed) {
      return {
        text: "Tiny claw tap: tell me what you want — setup, repair, channels, anything config.",
        action: "none",
      };
    }
    if (/^(quit|exit)$/i.test(trimmed)) {
      return { text: "OpenClaw retracts into shell. Bye.", action: "exit" };
    }
    const channelHandoff = this.wizard.resolveChannelHandoffInput(trimmed);
    if (channelHandoff) {
      return "kind" in channelHandoff ? await this.runOperation(channelHandoff) : channelHandoff;
    }
    if (this.options.operatorApprovalOnly && this.getPendingOperatorProposal()) {
      return { text: "Approval pending. Human must decide in OpenClaw UI.", action: "none" };
    }
    const configCommand = parseSystemAgentHostCommand(text, this.options.requesterAgentId);
    if (configCommand?.kind === "recommendations-acknowledge") {
      const { loadPendingRecommendationOffer } =
        await import("../commands/onboard-recommendations.js");
      const offer = await loadPendingRecommendationOffer(configCommand.agentId);
      if (!offer) {
        return { text: "No pending onboarding recommendations.", action: "none" };
      }
      return await this.runOperation({ ...configCommand, offerHash: offer.hash }, true);
    }
    if (configCommand) {
      return isInvalidConfigSetOperation(configCommand)
        ? { text: configCommand.message, action: "none" }
        : await this.runOperation(configCommand, true);
    }
    const typed = parseSystemAgentOperation(text);
    if (
      !options?.askWorker &&
      (typed.kind === "model-setup" || isSystemAgentNavigationOperation(typed))
    ) {
      return await this.runOperation(typed);
    }

    const intent = this.options.operatorApprovalOnly ? "other" : this.classifyApprovalIntent(text);
    if (this.pending) {
      if (intent === "approve") {
        if (!this.pendingExactConfig) {
          await this.requireVerifiedInference();
        }
        return await this.applyPendingProposal(this.pending, options?.assertCurrent);
      }
    }
    if (intent === "decline") {
      this.clearPendingProposals();
      this.proposalResolution = "declined";
      if (isSystemAgentStandaloneDecline(text)) {
        return {
          text: "Skipped. No barnacles on config today.",
          action: "none",
        };
      }
    }
    if (options?.askWorker) {
      const question = formatSystemAgentTurnInput(text, null, undefined, options.uiContext);
      return { text: await options.askWorker(question), action: "none" };
    }
    return await this.resolveAssistantTurn(
      text,
      this.options.operatorApprovalOnly ? false : intent === "approve",
      options?.uiContext,
    );
  }

  private classifyApprovalIntent(text: string): SystemAgentApprovalIntent {
    const hasProposal =
      this.pending !== null || this.inference?.session.proposalRef.current !== undefined;
    return hasProposal ? classifySystemAgentApprovalText(text) : "other";
  }

  private async applyPendingProposal(
    pending: SystemAgentOperation,
    assertCurrent?: PersistentApplyGuard,
  ): Promise<SystemAgentChatReply> {
    const exactConfig = this.pendingExactConfig;
    this.clearPendingProposals();
    this.proposalResolution = "approved";
    return await this.applyApprovedPersistentOperation(
      pending,
      pending.kind === "channel-bot-setting" ? assertCurrent : undefined,
      exactConfig,
    );
  }

  private async applyApprovedPersistentOperation(
    operation: SystemAgentOperation,
    beforePersistentApply?: PersistentApplyGuard,
    exactConfig = false,
  ): Promise<SystemAgentChatReply> {
    if (!isPersistentSystemAgentOperation(operation)) {
      throw new Error("OpenClaw host received a non-persistent approved operation.");
    }
    const capture = createCaptureRuntime();
    const result = await this.executeOperation(
      operation,
      capture,
      beforePersistentApply,
      exactConfig,
    );
    if (operation.kind === "plugin-install" && result?.pluginCapabilityReview) {
      return await this.runOperation({
        ...operation,
        capabilityReview: result.pluginCapabilityReview,
      });
    }
    const reply = await finishSystemAgentPersistentOperation({
      operation,
      result,
      text: capture.read(),
      exactConfig,
      surface: this.options.surface,
      resolveAssistantTurn: (text) => this.resolveAssistantTurn(text, false),
      loadOverview: () => this.loadOverview(),
    });
    if (operation.kind === "template-install") {
      this.inferenceRuntime.session.templateResult = reply.text;
    }
    return reply;
  }

  private async resolveAssistantTurn(
    text: string,
    approvalArmed: boolean,
    uiContext?: SystemAgentChatParams["context"],
  ): Promise<SystemAgentChatReply> {
    await this.requireVerifiedInference();
    const agentTurn = this.options.runAgentTurn ?? runSystemAgentTurn;
    const loopInput = formatSystemAgentTurnInput(
      text,
      this.pending,
      this.proposalResolution,
      uiContext,
      this.inferenceRuntime.session.templateResult,
    );
    const runTurn = () =>
      agentTurn({
        input: loopInput,
        surface: this.options.surface ?? "cli",
        approvalArmed,
        ...(this.options.operatorApprovalOnly ? { operatorApprovalOnly: true } : {}),
        session: this.inferenceRuntime.session,
      });
    const requesterAgentId = this.options.requesterAgentId?.trim();
    let loopReply =
      requesterAgentId &&
      requesterAgentId !== this.inferenceRuntime.session.verifiedInference.execution.agentId
        ? await runOutsidePreparedModelRuntimePluginGenerationScope(runTurn)
        : await runTurn();
    if (!loopReply?.text) {
      throw new SystemAgentInferenceUnavailableError("agent-turn");
    }
    this.proposalResolution = undefined;
    await this.requireVerifiedInference();
    if (approvalArmed && loopReply.directive?.kind !== "approved-operation") {
      return {
        text: this.getPendingOperatorProposal()
          ? "The change you approved wasn't applied. Choose Yes to try again or No to cancel."
          : "The change you approved wasn't applied. Ask for a new proposal.",
        action: "none",
        applied: false,
      };
    }
    const proposed = this.inferenceRuntime.session.proposalRef.operation;
    if (loopReply.directive) {
      this.clearPendingProposals();
    } else if (this.inferenceRuntime.session.proposalRef.current !== undefined) {
      this.pending = null;
      this.pendingExactConfig = false;
      this.pendingDescription = undefined;
    }
    if (
      (proposed?.kind === "config-set" &&
        isSystemAgentSensitiveConfigValue(proposed.path, proposed.value)) ||
      (proposed?.kind === "config-set-ref" && proposed.secret === undefined)
    ) {
      const review = describeSystemAgentConfigApproval(proposed);
      if (!review || "unavailable" in review) {
        if (this.options.operatorApprovalOnly) {
          return {
            text: "The Gateway will check this proposed configuration change.",
            action: "none",
          };
        }
        this.clearPendingProposals();
        this.proposalResolution = "declined";
        const refusal = formatSystemAgentConfigApprovalRefusal(proposed, review?.retry);
        if (!loopReply.directive) {
          return { text: refusal, action: "none", applied: false };
        }
        loopReply = { ...loopReply, text: refusal };
      } else if (!this.options.operatorApprovalOnly && !loopReply.directive) {
        this.pendingDescription = review.description;
      }
    }
    if (!loopReply.directive && proposed?.kind === "channel-bot-setting") {
      this.clearPendingProposals();
      try {
        this.pending = await reviewChannelBotSetting(proposed, this.options.deps);
      } catch (error) {
        return { text: `No change was made. ${formatErrorMessage(error)}`, action: "none" };
      }
    }
    const reply = await applyTurnDirective({
      loopReply,
      runOperation: (operation) => this.runOperation(operation),
      applyApproved: (operation) => this.applyApprovedPersistentOperation(operation),
    });
    if (loopReply.directive?.kind === "template-operation") {
      this.inferenceRuntime.session.templateResult = reply.text;
    }
    return reply;
  }

  private async runOperation(
    operation: SystemAgentOperation,
    exactConfig = false,
  ): Promise<SystemAgentChatReply> {
    const recordedOperation = this.recordCreateAgentRequester(operation);
    if (!exactConfig) {
      await this.requireVerifiedInference();
    }
    if (this.options.operatorApprovalOnly && isSystemAgentNavigationOperation(recordedOperation)) {
      return {
        text: SYSTEM_AGENT_OPERATOR_NAVIGATION_HANDOFF,
        action: "none",
      };
    }
    if (recordedOperation.kind === "open-tui") {
      this.clearPendingProposals();
      const overview = await this.loadOverview();
      const setupNotice = getRegularAgentSetupNotice(
        overview,
        resolveTuiAgentId({
          requestedAgentId: recordedOperation.agentId,
          requestedWorkspace: recordedOperation.workspace,
          overview,
        }),
      );
      if (setupNotice) {
        return { text: setupNotice, action: "none" };
      }
      return {
        text: `Opening a chat with your agent. ${agentHandoffReturnHint(this.options.surface)}`,
        action: "open-tui",
        handoff: recordedOperation,
      };
    }
    if (recordedOperation.kind === "model-accounts") {
      this.clearPendingProposals();
      return {
        text:
          this.options.surface === "gateway"
            ? "Opening Settings → Profile → Connected accounts. Check the Gateway, person, and Personal scope, then sign in or select a saved account. Nothing has changed yet."
            : "Run `openclaw models accounts list` to see your personal accounts, or `openclaw models accounts login <provider>` for protected sign-in. Check the Gateway and person shown before signing in. You can also use Settings → Profile → Connected accounts in the Control UI. Nothing has changed.",
        action: "none",
        ...(this.options.surface === "gateway" ? { handoff: recordedOperation } : {}),
      };
    }
    if (recordedOperation.kind === "open-setup") {
      this.clearPendingProposals();
      return this.wizard.openSetup(recordedOperation);
    }
    if (recordedOperation.kind === "channel-setup") {
      return await this.startWizard(this.wizard.startChannel(recordedOperation.channel));
    }
    if (recordedOperation.kind === "skills-setup") {
      return await this.startWizard(this.wizard.startSetup("skills"));
    }
    if (recordedOperation.kind === "search-setup") {
      return await this.startWizard(this.wizard.startSetup("search"));
    }
    if (recordedOperation.kind === "gateway-config-setup") {
      return await this.startWizard(this.wizard.startSetup("gateway"));
    }
    if (recordedOperation.kind === "memory-import") {
      return await this.startWizard(this.wizard.startMemoryImport());
    }
    if (recordedOperation.kind === "model-setup") {
      if (!recordedOperation.provider) {
        this.clearPendingProposals();
      }
      const capture = createCaptureRuntime();
      await executeSystemAgentOperation(recordedOperation, capture);
      return { text: capture.read(), action: "none" };
    }

    const capture = createCaptureRuntime();
    if (
      isPersistentSystemAgentOperation(recordedOperation) &&
      (!this.options.yes ||
        (recordedOperation.kind === "plugin-install" && recordedOperation.capabilityReview))
    ) {
      this.clearPendingProposals();
      const proposal = await executeSystemAgentOperation(recordedOperation, capture, {
        approved: false,
        operatorApprovalOnly: this.options.operatorApprovalOnly,
        deps: this.commandDeps(),
      });
      this.pending = proposal.preparedTemplateOperation ?? recordedOperation;
      this.pendingExactConfig = exactConfig;
      if (recordedOperation.kind === "template-install") {
        this.pendingDescription = proposal.message;
      }
      return this.options.operatorApprovalOnly
        ? { text: capture.read(), action: "none" }
        : createSystemAgentApprovalReply(
            recordedOperation,
            capture.read(),
            this.pendingDescription,
          );
    }
    if (isPersistentSystemAgentOperation(recordedOperation)) {
      return await this.applyApprovedPersistentOperation(recordedOperation, undefined, exactConfig);
    }
    const result = await this.executeOperation(recordedOperation, capture, undefined, exactConfig);
    const reply = capture.read();
    if (result?.exitsInteractive === true) {
      return { text: reply, action: "exit" };
    }
    return { text: reply, action: "none" };
  }

  private async executeOperation(
    operation: SystemAgentOperation,
    capture: CaptureRuntime,
    beforePersistentApply?: PersistentApplyGuard,
    exactConfig = false,
  ): Promise<SystemAgentOperationResult | undefined> {
    try {
      if (!exactConfig) {
        await this.requirePersistentApplyInference(capture);
      }
      return await executeSystemAgentOperation(operation, capture, {
        approved: true,
        ...(this.options.requesterAgentId
          ? { requesterAgentId: this.options.requesterAgentId }
          : {}),
        deps: this.commandDeps(),
        beforePersistentApply,
        onVerifiedInferenceChanged: (binding) => this.rebindVerifiedInference(binding),
      });
    } catch (error) {
      if (isSystemAgentInferenceUnavailableError(error)) {
        throw error;
      }
      if (!(error instanceof SystemAgentOperationExitError)) {
        const message = error instanceof Error ? error.message : String(error);
        capture.error(`That did not go through: ${message}`);
      }
      return undefined;
    }
  }

  private async startWizard(result: Promise<ChatWizardResult>): Promise<SystemAgentChatReply> {
    this.clearPendingProposals();
    const resolved = await result;
    return { text: await this.finishWizardText(resolved), action: "none" };
  }

  private async finishWizardText(result: ChatWizardResult): Promise<string> {
    const verify = result.configWritten
      ? await verifySystemAgentConfigAfterWrite((issuesText, applied) =>
          resolveSystemAgentConfigWriteRepair(issuesText, applied, (text) =>
            this.resolveAssistantTurn(text, false),
          ),
        )
      : null;
    return [result.text, verify].filter(Boolean).join("\n");
  }

  private commandDeps(): SystemAgentCommandDeps {
    return {
      ...this.options.deps,
      loadOverview: async () => await this.loadOverview(),
      ...(this.options.surface ? { setupSurface: this.options.surface } : {}),
    };
  }

  private clearPendingProposals(): void {
    this.pending = null;
    this.pendingExactConfig = false;
    this.pendingDescription = undefined;
    if (this.inference) {
      this.inference.session.proposalRef.current = undefined;
      this.inference.session.proposalRef.operation = undefined;
    }
  }

  private recordCreateAgentRequester(operation: SystemAgentOperation): SystemAgentOperation {
    const requesterAgentId = this.options.requesterAgentId?.trim();
    if (
      operation.kind !== "create-agent" ||
      !requesterAgentId ||
      operation.requesterAgentId === requesterAgentId
    ) {
      return operation;
    }
    return { ...operation, requesterAgentId };
  }
}
