import { dynamic } from "@solidjs/web";
import { createMemo, createSignal, lazy, onSettled, Show } from "solid-js";
import { createFooterControlRef } from "../../../app/shell-layout-traits-solid.tsx";
import { createMemberWelcomeSlot } from "../../../components/openclaw-id/member-welcome-slot.tsx";
import { createBackgroundLayoutRef } from "../../../components/session-background-layout-context.tsx";
import { isCloudWorkerPlacementState } from "../../../components/session-row-badge-presentation.ts";
import { IconButton } from "../../../components/solid/icon-button.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { McpAppContextStrip } from "../../../components/solid/mcp-app-context-strip.tsx";
import { resolveChatModelSelectValues } from "../../../lib/chat/model-select-state.ts";
import {
  composerInputHasFocus,
  preserveComposerActionTarget,
} from "../../../lib/composer-input.ts";
import { isGatewayMethodAdvertised } from "../../../lib/gateway-methods.ts";
import type { createMcpAppCatalog } from "../../../lib/mcp-app-catalog.ts";
import { resolveModelRuntimeEntry } from "../../../lib/model-runtime-choice.ts";
import { handleNavigationClick } from "../../../lib/navigation-click.ts";
import { projectGateway } from "../../../lib/reactive/application.ts";
import "../../../styles/chat/composer-surface.css";
import "../../../styles/chat/composer-mobile.css";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { elementRef } from "../../../lib/reactive/element-ref.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { createLayoutMeasurement } from "../../../lib/reactive/layout-measurement.ts";
import type {
  BindComposerActionMenu,
  ComposerMenuAction,
} from "../../../plugins/control-ui-actions.ts";
import type { ChatComposerPlusMenuView } from "../composer-capability-types.ts";
import "../../../styles/chat/composer-context-strip.css";
import { visibleChatActivityPills } from "./chat-activity-pills-visibility.ts";
import { createChatAttachmentInputHandle } from "./chat-attachment-inputs.ts";
import { ChatAttachmentInputs } from "./chat-attachment-inputs.tsx";
import { AttachmentPreview, AttachmentReadStatus } from "./chat-attachments.tsx";
import { ComposerContent } from "./chat-composer-content.tsx";
import { ContextNotice } from "./chat-composer-context.tsx";
import {
  microphonePickerWithTalk,
  renderChatPrimaryActionsSolid as ChatPrimaryActions,
} from "./chat-composer-controls.tsx";
import "../../../styles/chat/emoji-menu.css";
import "../../../styles/chat/mention-menu.css";
import { ChatComposerDisabledBanner } from "./chat-composer-disabled-banner.tsx";
import { focusComposerFromChrome, paneDomId } from "./chat-composer-dom.ts";
import type { createChatComposerContext } from "./chat-composer-frame.ts";
import { createComposerMobileInteraction } from "./chat-composer-mobile-interaction.tsx";
import { ChatComposerPluginContributions } from "./chat-composer-plugin-contributions.tsx";
import { ChatComposerPlusMenu } from "./chat-composer-plus-menu.tsx";
import { ComposerQuestionDock } from "./chat-composer-question.tsx";
import * as regions from "./chat-composer-regions.tsx";
import { presentComposerTasks } from "./chat-composer-state.ts";
import { renderFallbackIndicatorSolid } from "./chat-composer-status.tsx";
import { ComposerTaskSlot } from "./chat-composer-task-slot.tsx";
import { renderComposerTextarea, type ComposerTextareaProps } from "./chat-composer-textarea.tsx";
import type { ChatComposerProps, ChatComposerState } from "./chat-composer-types.ts";
import { ComposerWidthEdge, prepareComposerWidthEdge } from "./chat-composer-width-ref.tsx";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import { prepareChatModelCatalog } from "./chat-model-catalog-presentation.ts";
import { ChatPermissionPicker } from "./chat-permission-picker.tsx";
import { ChatVoiceStatus, ComposerDictationStatus } from "./chat-voice-activity.tsx";

type ChatComposerViewContext = ReturnType<typeof createChatComposerContext>;

const McpAppCatalog = lazy(() => import("../../../components/mcp-app-catalog.tsx"), {
  export: "McpAppCatalog",
});
const WorktreeRestoreNotice = lazy(() => import("./chat-worktree-restore-notice.tsx"), {
  export: "ChatWorktreeRestoreNotice",
});
const SlashMenu = lazy(() => import("./chat-composer-slash-menu.tsx"), { export: "SlashMenu" });
const SkillMenu = lazy(() => import("./chat-composer-skill-menu.tsx"), { export: "SkillMenu" });
const HumanMentionMenuView = lazy(() => import("./chat-composer-mention-menu.tsx"), {
  export: "HumanMentionMenuView",
});
const EmojiMenu = lazy(() => import("./chat-composer-emoji.tsx"), { export: "EmojiMenu" });
const ReplyPreview = lazy(() => import("./chat-composer-reply-preview.tsx"), {
  export: "ComposerReplyPreview",
});
const ChatGoal = lazy(() => import("./chat-composer-goal.tsx"), { export: "ChatGoal" });
const GoalComposerMode = lazy(() => import("./chat-composer-goal-mode-view.tsx"), {
  export: "GoalComposerMode",
});

const ChatActivityPills = lazy(() => import("./chat-activity-pills.tsx"), {
  export: "ChatActivityPills",
});

export function renderChatComposerView(
  context: () => ChatComposerViewContext,
  props: ChatComposerProps,
  state: ChatComposerState,
) {
  const footerControl = createFooterControlRef();
  let restoreFocusFor: string | undefined;
  const ComposerTextarea = (view: ComposerTextareaProps) =>
    renderComposerTextarea(context, props, state, view);
  const inputHandle = createChatAttachmentInputHandle();
  let shell: HTMLDivElement | undefined;
  let placeholderElement: HTMLSpanElement | undefined;
  const { mobileEditing, mobileResting, keyboardNavigation, lifecycle } =
    createComposerMobileInteraction(
      context,
      props,
      state,
      () => shell,
      () => placeholderElement,
    );
  const [readPluginActions, setReadPluginActions] =
    createSignal<() => readonly ComposerMenuAction[]>();
  const bindActionMenu: BindComposerActionMenu = (read) => {
    setReadPluginActions(() => read);
    return () => setReadPluginActions(undefined);
  };
  const [threadCatalog, setThreadCatalog] = createSignal<ReturnType<typeof createMcpAppCatalog>>();
  const [capabilityOpen, setCapabilityOpen] = createSignal(false);
  const capabilityAvailable = createMemo(() => Boolean(props.capabilityMenu));
  const [capabilityView, setCapabilityView] = createSignal<ChatComposerPlusMenuView>(
    (): ChatComposerPlusMenuView => {
      capabilityAvailable();
      return "root";
    },
  );

  const modelCatalog = createMemo(() => props.composerControls?.model.modelCatalog);
  const models = createMemo(() => prepareChatModelCatalog(modelCatalog() ?? []), { lazy: true });
  const supportsAudioInput = () => {
    const model = props.composerControls?.model;
    const catalogState = model?.modelCatalogState;
    const session = model?.selectedSession;
    if (
      !model ||
      model.snapshot ||
      model.sessionRowCurrent === false ||
      model.modelSwitching ||
      model.modelSettingsPending ||
      !catalogState?.hasSnapshot ||
      catalogState.status !== "ready" ||
      catalogState.refreshFailed ||
      session?.deviceFolder ||
      isCloudWorkerPlacementState(session?.placement?.state)
    ) {
      return false;
    }
    const { currentOverride, defaultModel } = resolveChatModelSelectValues({
      activeSession: session,
      agentDefaultModel: model.agentDefaultModel,
      chatModelCatalog: model.modelCatalog,
      modelOverrides: model.modelOverrides ?? {},
      sessionKey: model.sessionKey,
      sessionsResult: model.sessionsResult,
      modelSelectionPolicy: catalogState.modelSelectionPolicy,
    });
    const entry = models().entry(currentOverride || defaultModel);
    const runtime =
      model.selectedAgentRuntime ??
      session?.agentRuntime?.id ??
      entry?.agentRuntime?.id ??
      model.sessionsResult?.defaults.agentRuntime?.id;
    const choice = resolveModelRuntimeEntry(entry, runtime);
    return choice?.available !== false && choice?.input?.includes("audio");
  };
  const mobileMicrophoneOptions = createMemo(() =>
    props.mobileComposer && context().canCompose && !props.suggestionComposer
      ? microphonePickerWithTalk(context().runControlsProps)
      : undefined,
  );

  const resuming = () =>
    props.goalPending?.action === "resume" &&
    props.goalPending.goalId === props.selectedSession?.goal?.id;
  const composerLeadControl = (
    <Show when={props.permissionPicker}>{(picker) => <ChatPermissionPicker {...picker()} />}</Show>
  );
  const placeholder = createMemo(() =>
    context().goalComposer.active
      ? t("chat.goals.objectivePlaceholder")
      : (context().slashArgsHint ??
        t("chat.composer.placeholder", { name: props.assistantName || "agent" })),
  );
  const mirrorCameraPreview = createMemo(
    () =>
      props.realtimeTalkVideoStream?.getVideoTracks?.()[0]?.getSettings?.().facingMode !==
      "environment",
  );
  const canSwitchCamera = createMemo(
    () =>
      (props.realtimeTalkCameraDevices?.length ?? 0) >= 2 && Boolean(props.onSwitchRealtimeCamera),
  );
  const slashMenuAnnouncementId = () => paneDomId(props.paneId, "slash-active-announcement");
  const disabledBanner = (
    <Show when={props.disabledBanner?.presentation !== "hidden" ? props.disabledBanner : undefined}>
      {(banner) => (
        <ChatComposerDisabledBanner
          banner={banner()}
          showAbortableUi={context().showAbortableUi}
          runControls={context().runControlsProps}
        />
      )}
    </Show>
  );
  onSettled(() => presentComposerTasks(state));
  const application = useOptionalApplication();
  const gateway = application?.gateway && projectGateway(application.gateway);
  const loadCatalog = createMemo(
    (loaded = false) =>
      loaded ||
      (gateway !== undefined &&
        isGatewayMethodAdvertised(gateway.read().snapshot, "mcp.app.discover") === true),
  );
  const memberWelcome = createMemberWelcomeSlot(() => application);
  const removedWorkspace = createMemo(() =>
    props.selectedSession?.worktreeState && props.selectedSession.worktreeState !== "ready"
      ? props.selectedSession.worktree?.id
      : undefined,
  );
  const showComposerInput = createMemo(
    () =>
      !memberWelcome.active() &&
      !removedWorkspace() &&
      props.disabledBanner?.kind !== "composer-replacement",
  );
  const disabledReasonId = () => paneDomId(props.paneId, "disabled-reason");
  const composerAlerts = createMemo(() =>
    showComposerInput() ? (
      <>
        <ChatVoiceStatus
          status={props.realtimeTalkCameraError ? "error" : props.realtimeTalkStatus}
          detail={props.realtimeTalkDetail}
          onUseSystemDefaultMicrophone={props.onUseSystemDefaultMicrophone}
          onDismissError={
            props.realtimeTalkCameraError ? undefined : props.onDismissRealtimeTalkError
          }
        />
        {props.realtimeTalkInputNotice ? (
          <ChatVoiceStatus
            status="error"
            tone="warning"
            detail={props.realtimeTalkInputNotice}
            onDismissError={props.onDismissRealtimeTalkInputNotice}
          />
        ) : undefined}
      </>
    ) : undefined,
  );
  const dictationRecoveryOffered = () => context().dictation?.recoveredInsertOffered === true;
  const composerError = () => {
    const error = context().interaction.error();
    return (
      context().mentionError ||
      (dictationRecoveryOffered() && error === t("chat.composer.dictationDisconnected")
        ? null
        : error)
    );
  };
  const predictionAnnouncement = () => {
    const text = context().predictionText;
    return text ? t("chat.composer.predictionAvailable", { text }) : "";
  };
  const primaryComposerStatus = createMemo(() =>
    props.disabledReason
      ? {
          text: props.disabledReason,
          expandable: props.disabledReasonExpandable,
          tone: props.disabledReasonTone ?? ("danger" as const),
          icon: props.disabledReasonBusy ? (
            <span class="btn__spinner" aria-hidden="true" />
          ) : (props.disabledReasonTone ?? "danger") === "danger" ? (
            <Icon name="alertTriangle" />
          ) : (
            <Icon name="shieldQuestion" />
          ),
        }
      : composerError()
        ? {
            text: composerError(),
            tone: "danger" as const,
            icon: <Icon name="alertTriangle" />,
            dismissible: !context().mentionError,
          }
        : null,
  );
  const composerStatusEntry = createMemo(() => showComposerInput() && primaryComposerStatus(), {
    equals: (previous, next) => Boolean(previous) === Boolean(next),
  });
  const composerStatus = (
    <Show when={composerStatusEntry()} keyed>
      {(initialStatus) => {
        const status = () => primaryComposerStatus() ?? initialStatus;
        const [expanded, setExpanded] = createSignal<boolean | undefined>(undefined);
        let text: HTMLSpanElement;
        createLayoutMeasurement(
          () => (status().expandable && !expanded() ? status().text : null),
          () => {
            const next = text.scrollWidth > text.clientWidth + 1;
            return () => setExpanded(next ? false : undefined);
          },
          { targets: (reason) => (reason ? [text] : []), fonts: true },
        );
        const expandable = () => status().expandable && expanded() !== undefined;
        return (
          <div class="agent-chat__composer-status" data-tone={status().tone}>
            <div
              id={props.disabledReason ? disabledReasonId() : undefined}
              class={[
                "agent-chat__composer-status-band",
                {
                  "agent-chat__composer-status-band--wrap":
                    status().dismissible || (expandable() && expanded()),
                },
              ]}
              role={status().tone === "danger" ? "alert" : "status"}
              aria-live="polite"
              aria-busy={props.disabledReasonBusy ? "true" : "false"}
              onMouseDown={(event) => expandable() && event.preventDefault()}
              onClick={() => expandable() && setExpanded(!expanded())}
            >
              <span class="agent-chat__composer-status-icon" aria-hidden="true">
                {status().icon}
              </span>
              <span class="agent-chat__composer-status-text" ref={(element) => (text = element)}>
                {status().text}
              </span>
              <Show when={expandable()}>
                <button
                  type="button"
                  class="chat-inline-disclosure"
                  aria-expanded={expanded() ? "true" : "false"}
                  aria-label={t(expanded() ? "chat.messages.showLess" : "chat.messages.showMore")}
                >
                  <span
                    class="chat-workspace-conflict-notice__chevron"
                    style={{ transform: expanded() ? "none" : "rotate(180deg)" }}
                    aria-hidden="true"
                  >
                    <Icon name="chevronUp" />
                  </span>
                </button>
              </Show>
              <Show when={status().dismissible}>
                <IconButton
                  size={28}
                  class="agent-chat__composer-status-dismiss"
                  icon="x"
                  label={t("chat.composer.dismissVoiceInputError")}
                  tooltip={false}
                  onClick={() => context().interaction.setError(null)}
                />
              </Show>
              <Show when={props.disabledReason ? props.disabledReasonAction : undefined}>
                {(action) => (
                  <a
                    class="btn btn--sm"
                    href={action().href}
                    onClick={(event) => handleNavigationClick(event, action().onNavigate)}
                  >
                    {action().label}
                  </a>
                )}
              </Show>
            </div>
          </div>
        );
      }}
    </Show>
  );
  const fallbackStatus = createMemo(() => renderFallbackIndicatorSolid(props.fallbackStatus));
  return (
    <div
      class="agent-chat__composer-shell"
      ref={[footerControl, (element) => (shell = element), elementRef(props.onComposerShellRef)]}
      data-mobile-composer={props.mobileComposer ? "true" : undefined}
      data-composer-editing={mobileEditing() ? "true" : "false"}
      data-composer-resting={mobileResting() ? "true" : undefined}
      data-composer-keyboard={props.mobileKeyboardVisible ? "true" : undefined}
      data-composer-keyboard-navigation={keyboardNavigation() ? "true" : undefined}
      onPointerEnter={() => void prepareComposerWidthEdge()}
      onKeyDown={() => void prepareComposerWidthEdge()}
    >
      {lifecycle}
      <div class="agent-chat__composer-float" ref={[elementRef(props.onComposerFloatRef)]}>
        <div class="chat-footer__context" ref={(element) => (state.composerContext = element)}>
          {props.footerContent}
          <ComposerTaskSlot
            state={state}
            draft={context().visibleDraft}
            canCompose={context().canCompose}
            keyHints={!props.mobileComposer}
          />
          <div class="agent-chat__composer-notices">
            {props.notices} {composerStatus}
            <Show when={showComposerInput() && dictationRecoveryOffered()}>
              <div
                class="agent-chat__composer-status agent-chat__composer-status-band agent-chat__composer-status-band--wrap"
                data-tone="info"
                onMouseDown={(event) => {
                  if (event.button === 0 && composerInputHasFocus(state.composerTextarea)) {
                    event.preventDefault();
                  }
                }}
              >
                <span class="agent-chat__composer-status-text" role="status">
                  {t("chat.composer.dictationRecovered")}
                </span>
                <button
                  type="button"
                  class="btn btn--sm"
                  disabled={!context().dictation?.canInsertRecovered}
                  onClick={() => context().dictation?.insertRecovered()}
                >
                  {t("chat.composer.dictationInsertRecovered")}
                </button>
                <button
                  type="button"
                  class="btn btn--sm"
                  disabled={!context().dictation?.canInsertRecovered}
                  onClick={() => context().dictation?.dismissRecovered()}
                >
                  {t("common.dismiss")}
                </button>
              </div>
            </Show>
            {composerAlerts()} {fallbackStatus()}
            <Show when={context().cancellationCaveat}>
              {(caveat) => (
                <div
                  class="agent-chat__cancellation-notice compaction-indicator"
                  role="status"
                  aria-live="polite"
                >
                  {caveat()}
                </div>
              )}
            </Show>
          </div>
          <ComposerQuestionDock panel={context().questionPanelProps} />
          {props.disabledBanner?.kind === "above-composer" ? disabledBanner : undefined}
          <regions.ComposerProgress composer={props} shown={context().showComposerProgress} />{" "}
          <Show when={!props.mobileComposer}>
            <regions.ComposerQueue composer={props} showAbortableUi={context().showAbortableUi} />
          </Show>
          <Show when={!props.mobileActivityPills?.goal && props.selectedSession?.goal}>
            {(goal) => (
              <div class="agent-chat__goal-float">
                <ChatLazyBoundary>
                  <ChatGoal
                    goal={goal()}
                    sessionId={props.currentSessionId ?? undefined}
                    resuming={resuming()}
                    resumeBusy={props.goalResumeBusy}
                    connected={props.connected}
                    expanded={context().state.presentation.goalExpandedId === goal().id}
                    canAct={
                      props.connected &&
                      props.canSend &&
                      !props.submitDisabledReason &&
                      Boolean(props.currentSessionId) &&
                      !props.goalPending
                    }
                    onGoalAction={props.onGoalAction}
                    onGoalEdit={
                      props.onGoalSubmit
                        ? (selected) => context().goalComposer.begin(selected)
                        : undefined
                    }
                    onExpandedChange={(expanded) => {
                      context().state.updatePresentation((draft) => {
                        draft.goalExpandedId = expanded ? goal().id : null;
                      });
                    }}
                  />
                </ChatLazyBoundary>
              </div>
            )}
          </Show>
          <Show when={props.composerRecovery}>
            {(recovery) => {
              const Recovery = dynamic(() => recovery().component);
              return (
                <ComposerContent>
                  <Recovery {...recovery()} />
                </ComposerContent>
              );
            }}
          </Show>
        </div>
        <Show when={visibleChatActivityPills(props.mobileActivityPills)}>
          {(activities) => (
            <ChatLazyBoundary>
              <ChatActivityPills {...activities()} onLayout={props.onActivityPillsLayout} />
            </ChatLazyBoundary>
          )}
        </Show>
        {props.mobileApprovalContent}
      </div>
      <Show when={props.mobileComposer}>
        <regions.ComposerQueue composer={props} showAbortableUi={context().showAbortableUi} />
      </Show>
      {showComposerInput() ? (
        <regions.ComposerInputScope>
          <div
            class={[
              "agent-chat__input agent-chat__input--chat agent-chat__input--mobile-toolbar",
              {
                "agent-chat__input--offline": props.offline,
                "agent-chat__input--dictating": context().dictation?.active,
                "agent-chat__input--submit-queued": context().submitQueued,
                "agent-chat__input--disabled": !context().canCompose,
              },
            ]}
            aria-busy={props.disabledReasonBusy ? "true" : "false"}
            data-composer-layout={mobileResting() ? "single-line" : undefined}
            data-incognito={props.incognito ? "true" : undefined}
            onOpenclaw-composer-dismiss-invocations={(event) => {
              context().state.slashMenu.dismiss(event.detail);
              context().state.skillMenu.reset();
              context().state.mentionMenu.close();
              context().state.emojiMenu.dismiss(context().state.composerTextarea);
            }}
            onClick={(event: MouseEvent) =>
              focusComposerFromChrome(event, context().canCompose, state.composerTextarea)
            }
            onPointerDown={(event: PointerEvent) =>
              focusComposerFromChrome(event, context().canCompose, state.composerTextarea)
            }
            onMouseDown={(event: MouseEvent) =>
              focusComposerFromChrome(event, context().canCompose, state.composerTextarea)
            }
            ref={[
              elementRef<HTMLDivElement>((element) => {
                state.composerInputRef?.(element);
                return () => {
                  if (state.composerInput === element) {
                    state.composerInputRef?.();
                  }
                };
              }),
              createBackgroundLayoutRef("composer"),
            ]}
          >
            {context().menus.slashMenuVisible ? (
              <ChatLazyBoundary onClose={() => state.slashMenu.reset()}>
                <SlashMenu
                  menu={context().state.slashMenu}
                  host={context().slashMenuHost}
                  draft={context().visibleDraft}
                  model={props.composerControls?.model}
                />
              </ChatLazyBoundary>
            ) : undefined}
            {context().menus.skillMenuVisible ? (
              <ChatLazyBoundary onClose={() => state.skillMenu.reset()}>
                <SkillMenu menu={context().state.skillMenu} host={context().skillMenuHost} />
              </ChatLazyBoundary>
            ) : undefined}
            <Show when={state.emojiMenu.open}>
              <ChatLazyBoundary onClose={() => state.emojiMenu.close()}>
                <EmojiMenu args={[state.emojiMenu, props.paneId, state.composerTextarea]} />
              </ChatLazyBoundary>
            </Show>
            {context().menus.mentionMenuVisible ? (
              <ChatLazyBoundary onClose={() => state.mentionMenu.close()}>
                <HumanMentionMenuView
                  args={[context().state.mentionMenu, context().mentionMenuHost]}
                />
              </ChatLazyBoundary>
            ) : undefined}
            <div class="agent-chat__composer-lede">
              <regions.ComposerInviteAccess composer={props} context={context()} />
              <Show when={props.sessionAdmitted !== false && loadCatalog()}>
                <ChatLazyBoundary>
                  <McpAppCatalog
                    surface="thread"
                    sessionKey={props.sessionKey}
                    agentId={props.currentAgentId}
                    open={capabilityOpen()}
                    bindResourceCatalog={(catalog) => {
                      if (!shell?.closest(".mcp-app-workspace")) {
                        setThreadCatalog(catalog);
                      }
                      return () => setThreadCatalog(undefined);
                    }}
                  />
                </ChatLazyBoundary>
              </Show>
              <Show when={context().goalComposer.active}>
                <ChatLazyBoundary>
                  <GoalComposerMode composer={context().goalComposer} />
                </ChatLazyBoundary>
              </Show>
              <Show when={props.replyTarget}>
                {(target) => (
                  <ChatLazyBoundary>
                    <ReplyPreview composer={props} target={target()} />
                  </ChatLazyBoundary>
                )}
              </Show>
              {props.sessionAdmitted === false ? undefined : (
                <McpAppContextStrip sessionKey={props.sessionKey} agentId={props.currentAgentId} />
              )}
              <AttachmentPreview {...props} readRevision={context().attachmentReadRevision} />
              <AttachmentReadStatus
                videoStatus={context().runControlsProps.videoPreparationStatus?.message}
                pendingReads={
                  props.getPendingAttachmentReads?.() ?? props.pendingAttachmentReads ?? 0
                }
              />
              <ChatAttachmentInputs
                {...props}
                inputHandle={inputHandle}
                disabled={!context().canCompose || props.suggestionComposer}
                cameraActive={props.cameraActive !== false}
              />
              {props.realtimeTalkVideoStream ? (
                <div class="agent-chat__video-preview">
                  <video
                    class={{ "agent-chat__video-preview-mirrored": mirrorCameraPreview() }}
                    autoplay
                    muted
                    ref={(video) => (video.muted = true)}
                    playsinline
                    aria-label={t("chat.composer.cameraPreview")}
                    prop:srcObject={props.realtimeTalkVideoStream}
                  />
                  {canSwitchCamera() ? (
                    <openclaw-tooltip
                      class="agent-chat__video-preview-switch-tooltip"
                      prop:content={t("chat.composer.switchCamera")}
                    >
                      <button
                        type="button"
                        class="agent-chat__video-preview-switch"
                        aria-label={t("chat.composer.switchCamera")}
                        disabled={props.realtimeTalkVideoPending}
                        onClick={() => props.onSwitchRealtimeCamera?.()}
                      >
                        {<Icon name="switchCamera" />}
                      </button>
                    </openclaw-tooltip>
                  ) : undefined}
                </div>
              ) : undefined}
            </div>

            <div class="agent-chat__composer-input-row">
              <div
                class="agent-chat__composer-combobox"
                data-prediction={context().predictionText ? "true" : undefined}
              >
                <Show when={context().draftKey} keyed>
                  {(scopeKey) => {
                    state.restoreComposerFocus ||= restoreFocusFor === scopeKey;
                    restoreFocusFor = undefined;
                    return (
                      <ComposerTextarea
                        scopeKey={scopeKey}
                        announcementId={slashMenuAnnouncementId()}
                        disabledReasonId={disabledReasonId()}
                        placeholder={placeholder()}
                      />
                    );
                  }}
                </Show>
                <span
                  class="agent-chat__composer-placeholder"
                  aria-hidden="true"
                  style={{ display: context().slashArgsHint ? "block" : undefined }}
                  ref={[
                    elementRef<HTMLSpanElement>((element) => {
                      placeholderElement = element;
                      return () => {
                        if (placeholderElement === element) {
                          placeholderElement = undefined;
                        }
                      };
                    }),
                  ]}
                >
                  {context().dictation?.active || context().predictionText ? (
                    ""
                  ) : (
                    <>
                      {context().slashArgsHint ? (
                        <span style={{ visibility: "hidden", "white-space": "pre" }}>
                          {context().visibleDraft}
                        </span>
                      ) : undefined}
                      {placeholder()}
                    </>
                  )}
                </span>
                <Show when={context().predictionText}>
                  <span class="agent-chat__composer-prediction" aria-hidden="true">
                    {context().predictionText}{" "}
                    <span class="agent-chat__composer-prediction-hint">
                      {t("chat.composer.predictionHint")}
                    </span>
                  </span>
                </Show>
                <span class="sr-only" role="status" aria-live="polite" aria-atomic="true">
                  {predictionAnnouncement()}
                </span>
                <span class="sr-only" role="status" aria-live="polite" aria-atomic="true">
                  {state.tasks()?.announcement}
                </span>
                <span
                  id={slashMenuAnnouncementId()}
                  class="sr-only"
                  role="status"
                  aria-live="polite"
                  aria-atomic="true"
                >
                  {context().menus.activeMenuOptionLabel}
                </span>
                <span
                  class="agent-chat__run-status-announcement sr-only"
                  role="status"
                  aria-live="polite"
                  aria-atomic="true"
                >
                  {context().runStatusAnnouncement}
                </span>
              </div>
            </div>

            <div class="agent-chat__composer-footer" onMouseDown={preserveComposerActionTarget}>
              <div class="agent-chat__composer-lead agent-chat__composer-meta">
                <ChatComposerPlusMenu
                  menu={{
                    attachments: props,
                    pluginActions: readPluginActions()?.(),
                    inputHandle,
                    resourceCatalog:
                      props.composerPresented === false ? undefined : threadCatalog(),
                    capabilityMenu: props.capabilityMenu,
                    microphoneOptions: mobileMicrophoneOptions(),
                    disabled: !context().canCompose || props.suggestionComposer === true,
                    open: capabilityOpen(),
                    view: capabilityView(),
                    toolOverrides: props.toolOverrides,
                    onOpenChange: (open) => {
                      setCapabilityOpen(open);
                      if (open) {
                        threadCatalog()?.refreshDeferred();
                      } else {
                        setCapabilityView("root");
                      }
                    },
                    onViewChange: setCapabilityView,
                  }}
                />
                <ChatComposerPluginContributions
                  kind="composer-toolbar"
                  bindActionMenu={props.mobileComposer ? bindActionMenu : undefined}
                  composer={props}
                  presented={props.composerPresented ?? true}
                />
                {composerLeadControl}
              </div>
              <div class="agent-chat__composer-trail">
                <div class="agent-chat__composer-meta agent-chat__composer-context">
                  <ContextNotice
                    contextUsage={props.contextUsage}
                    session={props.selectedSession}
                    messages={props.messages}
                    providerUsage={props.providerUsage}
                    accountSelection={props.composerControls?.model.accountSelection}
                    gateway={props.contextGateway}
                    agentId={props.currentAgentId}
                    onOpenContext={props.onOpenContext}
                    onCompact={props.onCompact}
                    compactionStatus={props.compactionStatus}
                    runActive={props.runActive}
                    connected={props.connected}
                  />
                </div>
                <Show when={props.composerControls}>
                  {(controls) => {
                    const Controls = dynamic(() => controls().component);
                    return (
                      <>
                        <div class="agent-chat__composer-controls">
                          <ComposerContent>
                            <Controls model={controls().model} />
                          </ComposerContent>
                        </div>
                      </>
                    );
                  }}
                </Show>
                <ComposerDictationStatus readDictation={() => context().dictation} />
                <div class="agent-chat__composer-actions">
                  <ChatPrimaryActions
                    {...context().runControlsProps}
                    recordingControls={props}
                    supportsAudioInput={supportsAudioInput()}
                  />
                </div>
              </div>
            </div>
          </div>
          <ComposerWidthEdge options={() => props} shell={() => shell} />
        </regions.ComposerInputScope>
      ) : memberWelcome.active() ? (
        memberWelcome.step()
      ) : (
        <Show when={removedWorkspace()} keyed fallback={disabledBanner}>
          <ChatLazyBoundary>
            <WorktreeRestoreNotice
              {...props}
              onRestore={() => {
                restoreFocusFor = context().draftKey;
              }}
            />
          </ChatLazyBoundary>
        </Show>
      )}
    </div>
  );
}
