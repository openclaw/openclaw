import type { ProjectsAddResult } from "../../../../packages/gateway-protocol/src/index.js";
import { t } from "../../i18n/index.ts";
import { registerNewSessionSetupEnglish } from "../../i18n/locales/en-new-session-setup.ts";
import type { HumanMention } from "../../lib/chat/chat-types.ts";
import { createComposerDraftSource } from "../../lib/chat/composer-draft-changes.ts";
import { updateHumanMentions } from "../../lib/chat/human-mentions.ts";
import { formatUiError } from "../../lib/format-error.ts";
import {
  readSessionMethodAccess,
  type SessionMethodAccess,
} from "../../lib/session-method-access.ts";
import type { SessionCreateParams } from "../../lib/sessions/create.ts";
import type { SessionPlacementRecovery } from "../../lib/sessions/session-placement-recovery.ts";
import type { GatewaySpeechPlayback } from "../../lib/speech-playback.ts";
import { assertUploadsEnabled, uploadsEnabled, uploadsDisabledMessage } from "../../lib/uploads.ts";
import { chatComposerDraftStorageError } from "../chat/composer-persistence-feedback.ts";
import type { buildLocalUserMessage } from "../chat/user-message-content.ts";
import { NewSessionAttachmentDraft } from "./attachment-draft.ts";
import { BackgroundCreatePreview } from "./background-create-preview.ts";
import { promptNewSessionNotifications } from "./background-session-notice.ts";
import { NewSessionCapabilities } from "./capabilities.ts";
import * as catalog from "./catalog-target.ts";
import { createNewSessionComposerTextarea } from "./composer-textarea.ts";
import type { DraftSessionCreateOverrides, NewSessionVisibility } from "./create-params.ts";
import { retainCreatedComposer } from "./creation-composer-registry.ts";
import { CreationComposer } from "./creation-composer.ts";
import { buildSelectedSessionCreateParams } from "./draft-create-params.ts";
import type { DraftGatewayState } from "./draft-gateway-state.ts";
import { NewSessionDraftPersistence, type NewSessionDraftHandoff } from "./draft-persistence.ts";
import type { DraftPlaceState } from "./draft-place-state.ts";
import {
  completeDraftSessionPlacement,
  projectDraftSessionPlacementRecovery,
  resolveDraftSessionPlacement,
} from "./draft-session-placement.ts";
import { DraftSessionStartup, type DraftStartupResumption } from "./draft-session-startup.ts";
import type {
  DraftSubmissionCallbacks,
  RestoredDraftState,
  DraftSubmissionSnapshot,
} from "./draft-submission-contract.ts";
import { prepareDraftSubmission } from "./draft-submission-input.ts";
import { completeInitialSessionTurn } from "./initial-session-turn-handoff.ts";
import {
  type InstantThreadHandoff,
  prepareInstantThreadHandoff,
} from "./instant-thread-handoff.ts";
import {
  PendingSessionPlacementRecoveryState,
  type SubmissionOutcomeReason,
} from "./session-placement-recovery-state.ts";
import { StartedSessionNavigation } from "./started-session-navigation.ts";
import {
  PAGE_RENDERED_GATES,
  readNewSessionSubmissionAccess,
  requiresNewSessionModelSetup,
  resolveNewSessionSubmitBlock,
  type NewSessionSubmitBlock,
} from "./submit-gates.ts";
import { submitDraftInTerminal } from "./terminal-start.ts";

registerNewSessionSetupEnglish();

export class DraftSubmissionFlow {
  private visibilityValue: NewSessionVisibility = "normal";
  private messageText = "";

  private updateMessage(message: string) {
    if (message !== this.messageText) {
      this.messageText = message;
      // Search is a projection of this draft. Owner changes and acceptance must
      // retire its pending query just like an explicit edit does.
      this.callbacks.onMessageChange?.(message);
    }
  }
  private mentionsValue: readonly HumanMention[] = [];
  private activeSubmission: {
    phase: "creating" | "accepted";
    message: ReturnType<typeof buildLocalUserMessage>;
  } | null = null;
  private blockedSubmitAttempt = false;
  submissionOutcomeUnknown: SubmissionOutcomeReason | null = null;
  private readonly startedSession = new StartedSessionNavigation();
  private readonly backgroundPreview = new BackgroundCreatePreview();
  error: string | null = null;
  readonly sessionStartup: DraftSessionStartup;
  readonly pendingPlacement = new PendingSessionPlacementRecoveryState(() => this.read().context);
  readonly attachmentDraft: NewSessionAttachmentDraft;
  readonly composerDraft = createComposerDraftSource(() => ({
    draft: this.messageText,
    mentions: this.mentionsValue,
    attachments: this.attachmentDraft.attachments,
    pendingAttachmentReads: this.attachmentDraft.reads.pendingReads,
    attachmentReadRevision: this.attachmentDraft.reads.revision,
  }));
  private readonly draftChanged = () => {
    this.composerDraft.publish();
    this.callbacks.changed();
  };
  private creationComposerValue: CreationComposer | undefined;

  get creationComposer(): CreationComposer | undefined {
    return this.creationComposerValue?.canDisplay() ? this.creationComposerValue : undefined;
  }
  readonly composerTextarea = createNewSessionComposerTextarea();
  permissionMode: SessionCreateParams["permissionMode"];
  readonly draftPersistence: NewSessionDraftPersistence;
  readonly capabilities: NewSessionCapabilities;

  constructor(
    private readonly gateway: DraftGatewayState,
    private readonly place: DraftPlaceState,
    private readonly read: () => DraftSubmissionSnapshot,
    private readonly callbacks: DraftSubmissionCallbacks,
  ) {
    this.capabilities = new NewSessionCapabilities(
      callbacks.changed,
      () => (this.startedSession.current = null),
    );
    this.sessionStartup = new DraftSessionStartup(gateway, () => ({
      context: this.read().context,
      client: this.gateway.client,
      params: this.buildDraftSessionCreateParams(),
      access: this.submissionAccess(),
      changed: this.callbacks.changed,
    }));
    this.draftPersistence = new NewSessionDraftPersistence(
      () => ({
        message: this.messageText,
        mentions: this.mentionsValue,
        attachments: this.attachmentDraft.attachments,
        incognito: this.visibilityValue === "incognito",
        permissionMode: this.permissionMode,
      }),
      (state, resetVisibility) =>
        this.restoreDraftState({
          ...state,
          visibility: resetVisibility ? "normal" : this.visibilityValue,
        }),
      () => this.setError(chatComposerDraftStorageError()),
    );
    this.attachmentDraft = new NewSessionAttachmentDraft(this.draftChanged, () => {
      this.startedSession.current = null;
      this.draftPersistence.noteUserMutation();
    });
  }

  get visibility(): NewSessionVisibility {
    return this.visibilityValue;
  }

  get message(): string {
    return this.messageText;
  }

  get mentions(): readonly HumanMention[] {
    return this.mentionsValue;
  }

  get submitting(): boolean {
    return this.activeSubmission !== null || this.sessionStartup.active;
  }

  get pendingMessage() {
    return this.activeSubmission?.message ?? this.completedSubmission?.message ?? null;
  }

  get completedSubmission() {
    return !this.activeSubmission ? this.startedSession.submission(this.read().context) : null;
  }

  openSubmittedSession() {
    return this.startedSession.openSubmission(this.read().context, this.completedSubmission, {
      capture: () => {
        const requestSignal = this.sessionStartup.captureRequest();
        return () => !requestSignal.aborted;
      },
      publish: (message, error) => {
        this.activeSubmission = message ? { phase: "accepted", message } : null;
        if (error !== undefined) {
          this.error = error;
        }
        this.callbacks.changed();
      },
    });
  }

  synchronizeSubmission() {
    this.blockedSubmitAttempt = this.blockedSubmitAttempt && Boolean(this.submitBlock()?.reason);
    const startup = this.sessionStartup.resume();
    if (startup.kind === "resume") {
      void this.submit(startup);
    } else if (startup.kind !== "wait") {
      this.activeSubmission = null;
      this.submissionOutcomeUnknown = "gateway-changed";
      this.callbacks.changed();
    }
  }

  setMessage(message: string, mentions?: readonly HumanMention[]) {
    this.startedSession.current = null;
    this.mentionsValue =
      mentions ?? updateHumanMentions(this.messageText, message, this.mentionsValue);
    this.updateMessage(message);
    this.draftPersistence.noteUserMutation();
    this.draftChanged();
  }

  restoreMessage(message: string, mentions: readonly HumanMention[] = []) {
    this.draftPersistence.noteDraftReplaced();
    this.updateMessage(message);
    this.mentionsValue = mentions;
    this.draftChanged();
  }

  restoreDraftState(state: RestoredDraftState) {
    this.draftPersistence.noteDraftReplaced();
    this.updateMessage(state.message);
    this.mentionsValue = state.mentions ?? [];
    this.visibilityValue = state.visibility;
    if (state.toolOverrides !== undefined) {
      this.capabilities.setToolOverrides(state.toolOverrides);
    }
    if ("permissionMode" in state) {
      this.permissionMode = state.permissionMode;
    }
    this.attachmentDraft.restore(state.attachments);
  }

  setPermissionMode(permissionMode: SessionCreateParams["permissionMode"]) {
    this.permissionMode = permissionMode;
    this.startedSession.current = null;
    this.draftPersistence.noteSelectionMutation("permission");
    this.callbacks.changed();
  }

  setVisibility(visibility: NewSessionVisibility) {
    this.startedSession.current = null;
    const wasIncognito = this.visibilityValue === "incognito";
    const publish = this.callbacks.changed;
    this.visibilityValue = visibility;
    this.draftPersistence.transitionIncognito(wasIncognito, visibility === "incognito", publish);
  }

  setError(error: string | null) {
    if (error !== null || this.error === t("newSession.cloudRecoveryUnavailable")) {
      this.error = error;
    }
    this.callbacks.changed();
  }

  clearError(expected?: string) {
    if (expected === undefined || this.error === expected) {
      this.error = null;
      this.callbacks.changed();
    }
  }

  markPendingPlacementUnavailable(outcome: SubmissionOutcomeReason) {
    this.pendingPlacement.retryAllowed = false;
    this.submissionOutcomeUnknown = outcome;
    this.callbacks.changed();
  }

  noteBlockedSubmitAttempt() {
    this.blockedSubmitAttempt = Boolean(this.submitBlock()?.reason);
    this.callbacks.changed();
  }

  /** Audience retirement needs an explicit choice; other gates follow a submit attempt. */
  blockedSubmitNotice(options: { includePageRendered?: boolean } = {}): string | undefined {
    const block = this.submitBlock();
    if (block?.gate === "draft-unavailable") {
      return block.reason;
    }
    const showNotice = options.includePageRendered || !PAGE_RENDERED_GATES.has(block?.gate ?? "");
    return this.blockedSubmitAttempt && showNotice ? block?.reason : undefined;
  }

  private buildDraftSessionCreateParams = (options: DraftSessionCreateOverrides = {}) =>
    buildSelectedSessionCreateParams(this.place, {
      ...options,
      message: options.message ?? "",
      toolOverrides: this.capabilities.toolOverrides,
      permissionMode: this.permissionMode,
      visibility: options.visibility ?? this.visibility,
      catalogId: this.read().data?.catalogId,
      category: catalog.resolvedGroupName(this.read().data, this.read().context?.sessions),
    });

  submissionAccess = (
    createParams: Record<string, unknown> = this.pendingPlacement.createParams ??
      this.buildDraftSessionCreateParams(),
  ): SessionMethodAccess =>
    readNewSessionSubmissionAccess({
      gateway: this.read().context?.gateway.snapshot,
      place: this.place,
      pendingPlacement: this.pendingPlacement,
      hasInitialTurn: Boolean(this.messageText.trim() || this.attachmentDraft.attachments.length),
      createParams,
    });

  submitDisabledReason = (): string | undefined => this.submitBlock()?.reason;

  incognitoDisabledReason(): string | undefined {
    const access = readSessionMethodAccess(this.read().context?.gateway.snapshot, {
      method: "sessions.create",
      params: this.buildDraftSessionCreateParams({ visibility: "incognito" }),
      missingScopeReasonKey: "newSession.incognitoPermissionDenied",
    });
    return access.allowed ? undefined : access.reason;
  }

  canSubmit = (): boolean => this.submitBlock() === undefined;

  canStartTalk(): boolean {
    return (
      !this.pendingPlacement.sessionKey &&
      this.submitBlock()?.gate === "empty-draft" &&
      // Placement recovery needs a first message or attachment.
      !resolveDraftSessionPlacement(this.pendingPlacement, this.place)
    );
  }

  /** Single owner for submit state, tooltips, and blocked-Enter notices. */
  submitBlock(): NewSessionSubmitBlock | undefined {
    if (
      !catalog.isTarget(this.read().data) &&
      this.attachmentDraft.reads.pendingReads === 0 &&
      this.startedSession.isCurrent(this.read().context, this.place.agentId)
    ) {
      return this.activeSubmission ? { gate: "submitting" } : undefined;
    }
    return this.activeSubmission
      ? { gate: "submitting" }
      : resolveNewSessionSubmitBlock(this.gateway, this.place, this, this.read());
  }

  requiresModelSetup = (): boolean =>
    requiresNewSessionModelSetup({
      snapshot: this.read(),
      gateway: this.gateway,
      place: this.place,
      pendingPlacement: this.pendingPlacement,
    });

  invalidate(outcomeUnknown: SubmissionOutcomeReason | null = null) {
    this.sessionStartup.clearPreparation();
    this.sessionStartup.abortRequest();
    this.startedSession.current = null;
    const creating = this.activeSubmission?.phase === "creating";
    const interrupted = outcomeUnknown !== null && creating && this.sessionStartup.interrupt();
    if ((outcomeUnknown && creating && !interrupted) || this.sessionStartup.retireChangedOwner()) {
      this.submissionOutcomeUnknown = outcomeUnknown;
    }
    // A recoverable reconnect still owns the submission; do not flash the draft
    // while the same frozen create request waits to resume.
    if (!interrupted) {
      this.activeSubmission = null;
    }
    this.callbacks.changed();
  }

  resetDraft() {
    this.creationComposerValue?.releaseDraft();
    this.creationComposerValue = undefined;
    this.startedSession.clearSubmission();
    this.backgroundPreview.clear();
    this.sessionStartup.clear();
    this.blockedSubmitAttempt = false;
    const preservePendingPlacement = Boolean(this.pendingPlacement.sessionKey);
    this.invalidate();
    this.submissionOutcomeUnknown = preservePendingPlacement
      ? (this.submissionOutcomeUnknown ?? "placement-interrupted")
      : null;
    this.visibilityValue = "normal";
    this.capabilities.reset();
    this.permissionMode = undefined;
    this.attachmentDraft.reset();
    if (preservePendingPlacement) {
      if (!this.pendingPlacement.restored) {
        this.pendingPlacement.retryAllowed = false;
      }
      this.applyRecoveryDraft(this.pendingPlacement.capture());
      this.pendingPlacement.restored = false;
    } else {
      this.clearPendingPlacementRecovery();
      this.draftPersistence.noteDraftReplaced();
      this.updateMessage("");
      this.mentionsValue = [];
    }
    this.clearError();
    this.composerDraft.publish();
  }

  clearPendingPlacementRecovery() {
    this.pendingPlacement.clear();
    this.submissionOutcomeUnknown = null;
    this.callbacks.changed();
  }

  releasePendingPlacementOwner() {
    this.pendingPlacement.reset();
    this.submissionOutcomeUnknown = null;
    this.callbacks.changed();
  }

  restorePendingPlacementRecovery(gatewayUrl: string, recoveryScope: string) {
    this.applyRecoveryDraft(this.pendingPlacement.restore(gatewayUrl, recoveryScope));
  }

  async submit(
    startup?: DraftStartupResumption,
    backgroundRequested = false,
    requestedTalkPlayback?: GatewaySpeechPlayback,
  ) {
    if (requestedTalkPlayback && !this.canStartTalk()) {
      return;
    }
    const talkPlayback = startup?.talkPlayback ?? requestedTalkPlayback;
    if (!startup && catalog.isTarget(this.read().data)) {
      return this.startInTerminal();
    }
    const pending = this.pendingPlacement;
    const background =
      startup?.background ?? (backgroundRequested && this.visibilityValue !== "draft");
    const context = this.read().context;
    if (!context || (!startup && !talkPlayback && !this.canSubmit())) {
      this.noteBlockedSubmitAttempt();
      return;
    }
    this.blockedSubmitAttempt = false;
    if (
      !uploadsEnabled(context.config) &&
      (this.attachmentDraft.attachments.length ||
        pending.attachments?.length ||
        startup?.params.attachments?.length)
    ) {
      this.error = uploadsDisabledMessage();
      this.callbacks.changed();
      return;
    }
    const input = prepareDraftSubmission(context, this, this.place, startup, background);
    if (!input) {
      return;
    }
    const preparedTitle = this.callbacks.takePreparedTitle?.();
    const requestSignal = this.sessionStartup.captureRequest();
    const submittedDraft = this.draftPersistence.captureSubmission();
    const submittedMessage = this.startedSession.messageForTurn(context, input.agentId, input.turn);
    // Background starts belong to their own chat route, not a preview on /new.
    // Keep the source composer in place until admission consumes its draft.
    const foregroundMessage = background ? null : submittedMessage;
    if (background) {
      this.startedSession.clearSubmission();
    }
    const retainSubmittedSession = this.startedSession.captureSubmission(
      context,
      input.agentId,
      foregroundMessage,
      () => !requestSignal.aborted,
    );
    // The draft keeps custody until creation succeeds; this snapshot only makes
    // foreground submission visible while the Gateway is still admitting it.
    this.activeSubmission = { phase: "creating", message: foregroundMessage };
    this.error = null;
    this.place.browser.close();
    this.callbacks.closeTransientUi();
    this.callbacks.changed();
    let instant: InstantThreadHandoff | undefined;
    let worktreeNameCleanup: void | Promise<void> = undefined;
    try {
      const started = this.startedSession.current;
      if (started && this.startedSession.isCurrent(context, this.place.agentId)) {
        await this.startedSession.navigate(context, started);
        return;
      }
      this.startedSession.current = null;
      if (
        !background &&
        !talkPlayback &&
        this.callbacks.retainForHandoff &&
        (!this.creationComposer || this.creationComposer.acceptedSessionKey)
      ) {
        this.creationComposerValue?.releaseDraft();
        this.creationComposerValue = new CreationComposer(
          context,
          input.agentId,
          this.visibilityValue === "incognito",
          this.callbacks.changed,
        );
      }
      if (this.creationComposer && this.visibilityValue === "incognito") {
        this.creationComposer.incognito = true;
      }
      const placementTarget = startup ? null : resolveDraftSessionPlacement(pending, this.place);
      const remoteProject =
        !this.place.hostedEnvironment &&
        !startup &&
        !input.pendingPlacement &&
        !placementTarget &&
        !input.hasInitialTurn
          ? this.place.browser.remoteProject
          : null;
      if (remoteProject && !remoteProject.projectId && !this.place.browser.projectId) {
        const project = await input.client.request<ProjectsAddResult>(
          "projects.add",
          { gitUrl: remoteProject.cloneUrl },
          { timeoutMs: null },
        );
        if (requestSignal.aborted || this.gateway.client !== input.client) {
          return;
        }
        this.place.browser.recordRemoteProjectId(remoteProject.cloneUrl, project.id);
      }
      const createParams =
        startup?.params ??
        this.buildDraftSessionCreateParams({
          message: input.message,
          mentions: input.mentions,
          displayName: preparedTitle,
          visibility: this.visibilityValue,
          attachments: input.draftAttachments,
        });
      const beginInstant = prepareInstantThreadHandoff({
        context,
        params: createParams,
        resumed: Boolean(startup),
        enabled: !background && !placementTarget && !talkPlayback,
        agentId: input.agentId,
        retainDraft: this.callbacks.retainForHandoff,
        message: this.pendingMessage,
        composer: this.creationComposer,
      });
      const placementCreateParams = placementTarget
        ? input.pendingPlacement
          ? pending.createParams
          : pending.stageCreate({
              agentId: input.agentId,
              target: placementTarget,
              message: input.message,
              mentions: input.mentions,
              attachments: input.apiAttachments,
              gatewayUrl: input.gatewayUrl,
              recoveryScope: input.recoveryScope,
              createParams,
              persistent: this.visibilityValue !== "incognito",
            })
        : undefined;
      const requestAccess = startup
        ? readSessionMethodAccess(context.gateway.snapshot, {
            method: "sessions.create",
            params: createParams,
            sessionScope: true,
          })
        : this.submissionAccess(placementCreateParams ?? createParams);
      if (!requestAccess.allowed) {
        this.sessionStartup.clear();
        this.error = requestAccess.reason;
        return;
      }
      const submissionPlacementRecovery = placementTarget ? pending.capture() : null;
      if (placementTarget && !submissionPlacementRecovery) {
        this.error = t("newSession.placementCreateFailed");
        return;
      }
      if (input.apiAttachments?.length) {
        assertUploadsEnabled(context.config);
      }
      if (background && !placementTarget) {
        this.backgroundPreview.begin({
          context,
          agentId: input.agentId,
          params: createParams,
          resumed: Boolean(startup),
          message: submittedMessage,
          displayName: preparedTitle,
          retry: () => void this.submit(undefined, true),
        });
      }
      const createRequest = this.sessionStartup.create(context, createParams, {
        pendingKey:
          input.pendingPlacement && pending.phase !== "creating" ? pending.sessionKey : undefined,
        resumedParams: placementCreateParams ?? startup?.params,
        background,
        talkPlayback,
        allowPrepared: !placementTarget && !talkPlayback,
        signal: requestSignal,
      });
      promptNewSessionNotifications(context, input, !startup, background, createRequest);
      instant = beginInstant?.();
      const result = await createRequest;
      if (result && !placementTarget && result.initialRun.status !== "rejected") {
        worktreeNameCleanup = input.consumeWorktreeName?.();
      }
      if (requestSignal.aborted && !placementTarget) {
        // Leaving the view cancels navigation, not a confirmed send. Retire only
        // the captured source draft; the current route may already hold new input.
        if (result && result.initialRun.status !== "rejected") {
          await this.clearSubmittedDraft(true, submittedDraft, false);
        }
        return;
      }
      if (!result) {
        if (requestSignal.aborted) {
          return;
        }
        this.sessionStartup.clear();
        this.error = context.sessions.state.error ?? t("newSession.createFailed");
        if (instant) {
          await instant.rollback();
        }
        return;
      }
      if (placementTarget && submissionPlacementRecovery) {
        await completeDraftSessionPlacement({
          context,
          client: input.client,
          agentId: input.agentId,
          pending,
          submittedRecovery: submissionPlacementRecovery,
          sessionKey: result.key,
          createdAt: input.turn.createdAt,
          startupError:
            result.initialRun.status === "rejected" ? result.initialRun.error : undefined,
          isRequestCurrent: () => !requestSignal.aborted,
          isLifecycleCurrent: () =>
            this.read().isConnected &&
            input.client.recoveryScopeReady &&
            !requestSignal.aborted &&
            this.gateway.client === input.client &&
            this.gateway.gatewayUrl === input.gatewayUrl &&
            this.gateway.recoveryScope === input.recoveryScope,
          clearRecovery: () => this.clearPendingPlacementRecovery(),
          setError: (error) => this.setError(error),
          onRecoveryUnavailable: () => {
            this.error = t("newSession.placementStartFailed", {
              error: "placement recovery storage is unavailable",
            });
          },
          clearDraft: () => {
            const composer = this.creationComposer;
            if (composer) {
              composer.accept(result);
              retainCreatedComposer(context, result.key, composer);
            }
            retainSubmittedSession(result.key);
            return this.clearSubmittedDraft(true, submittedDraft);
          },
          consumeWorktreeName: input.consumeWorktreeName,
          completeInBackground: input.completeInBackground,
          onAccepted: () => this.callbacks.onAccepted?.({ ...result, agentId: input.agentId }),
          navigate: () =>
            this.startedSession.navigate(context, {
              ...result,
              client: input.client,
              agentId: input.agentId,
              talkPlayback,
            }),
        });
        return;
      }
      await completeInitialSessionTurn({
        context,
        client: input.client,
        agentId: input.agentId,
        result,
        turn: input.turn,
        instant,
        composer: this.creationComposer,
        navigation: this.startedSession,
        talkPlayback,
        isCurrent: () => !requestSignal.aborted,
        clearDraft: (release, keepPending) => {
          if (keepPending !== false) {
            retainSubmittedSession(
              result.key,
              result.initialRun.status === "rejected" ? result.initialRun.error : undefined,
            );
          }
          return this.clearSubmittedDraft(release, submittedDraft, keepPending);
        },
        completeInBackground: this.backgroundPreview.admitBefore(input.completeInBackground),
        onAccepted: () => this.callbacks.onAccepted?.({ ...result, agentId: input.agentId }),
        finishNavigation: () => this.sessionStartup.clear(),
      });
    } catch (error) {
      if (!requestSignal.aborted && this.gateway.client === input.client) {
        this.sessionStartup.clear();
        this.error = formatUiError(error);
        if (instant) {
          await instant.rollback();
        }
      }
    } finally {
      // Accepted preference writes outlive the draft; they must not hold chat admission.
      if (worktreeNameCleanup || instant) {
        await Promise.all([worktreeNameCleanup, instant?.finish()]);
      }
      if (!requestSignal.aborted) {
        this.activeSubmission = null;
        this.callbacks.changed();
      }
      this.backgroundPreview.settle(this.error, this.submitting);
    }
  }

  private startInTerminal() {
    return submitDraftInTerminal({
      snapshot: this.read(),
      place: this.place,
      flow: this,
      closeTransientUi: this.callbacks.closeTransientUi,
      capture: (client) => {
        this.blockedSubmitAttempt = false;
        this.error = null;
        const requestSignal = this.sessionStartup.captureRequest();
        const submitted = this.draftPersistence.captureSubmission();
        const isRequestCurrent = () => !requestSignal.aborted;
        return {
          isRequestCurrent,
          isCurrent: () => isRequestCurrent() && this.gateway.client === client,
          publish: (message, active) => {
            this.activeSubmission = active ? { phase: "creating", message } : null;
            this.callbacks.changed();
          },
          consume: () => {
            this.startedSession.current = null;
            return this.clearSubmittedDraft(true, submitted);
          },
        };
      },
    });
  }

  private clearSubmittedDraft(release: boolean, draft: NewSessionDraftHandoff, keepPending = true) {
    return this.draftPersistence.clearSubmittedDraft(draft, () => {
      // Acceptance consumes only the captured mutation, not a newer route's input.
      if (!keepPending) {
        this.activeSubmission = null;
      } else if (this.activeSubmission) {
        this.activeSubmission.phase = "accepted";
      }
      this.updateMessage("");
      this.mentionsValue = [];
      this.permissionMode = undefined;
      this.draftPersistence.noteDraftReplaced();
      this.attachmentDraft.clearAfterSubmit(release);
      this.sessionStartup.clear();
    });
  }

  disconnect() {
    this.sessionStartup.abortRequest();
    this.backgroundPreview.clear();
    this.creationComposerValue?.releaseDraft();
    this.pendingPlacement.releaseClaim();
    this.startedSession.current = null;
    this.draftPersistence.disconnect();
    this.attachmentDraft.reset();
    this.composerTextarea.disconnect();
  }

  private applyRecoveryDraft(recovery: SessionPlacementRecovery | null) {
    if (recovery) {
      const projection = projectDraftSessionPlacementRecovery(recovery);
      this.place.applyPendingPlacement(projection.placement);
      this.restoreDraftState(projection.draft);
    }
  }
}
