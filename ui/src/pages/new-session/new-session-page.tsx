import {
  children,
  createMemo,
  createSignal,
  Errored,
  isPending,
  lazy,
  Loading,
  onSettled,
  Show,
} from "solid-js";
import type { SolidRouteProps } from "../../app-route-types.tsx";
import { createGatewayControlUiReloadOptions } from "../../app/gateway-control-ui-reload.ts";
import {
  isMobileNavLayout,
  mergeChatPageChrome,
  mergeNewSessionPageChrome,
} from "../../app/mobile-nav-layout.ts";
import {
  cancelStaleChunkRecovery,
  isStaleChunkImportError,
  reloadAfterRenderErrorOnce,
  retryStaleChunkReloadWhenReachable,
} from "../../app/stale-chunk-reload.ts";
import { ImageLightboxItemView } from "../../components/image-lightbox.tsx";
import {
  resolveLobsterPetMode,
  resolveLobsterRunOutcome,
} from "../../components/lobster-pet-contract.ts";
import type { PickerInteractionHandle } from "../../components/select-picker-types.ts";
import { SessionBackgroundLayoutScope } from "../../components/session-background-layout-context.tsx";
import { SessionBackgroundView } from "../../components/session-background-view.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { AgentIdentityAvatar } from "../../components/solid/identity-avatar.tsx";
import { LazyViewError } from "../../components/solid/lazy-view-error.tsx";
import { registerNewSessionSetupEnglish } from "../../i18n/locales/en-new-session-setup.ts";
import { focusComposerInput } from "../../lib/composer-input.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { useOptionalApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { createMediaQuerySource } from "../../lib/reactive/platform.ts";
import "../../styles/chat/composer.css";
import "../../styles/chat/composer-surface.css";
import "../../styles/new-session.css";
import "../../styles/new-session-attachment-panel.css";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { normalizeAgentId } from "../../lib/sessions/session-key.ts";
import { defineSolidBridge } from "../../lib/solid-bridge.ts";
import { focusChatComposerFromKeydown } from "../chat/chat-pane-shared.ts";
import { chatStartupStatusLabel } from "../chat/chat-run-startup.ts";
import { ChatPermissionPicker } from "../chat/components/chat-permission-picker.tsx";
import { installChatComposerPickerDismissal } from "../chat/components/chat-picker-overlay.ts";
import { ComposerDictationStatus } from "../chat/components/chat-voice-activity.tsx";
import { resolveAssistantDisplayAvatar } from "../chat/components/chat-welcome.ts";
import { DirectDictationView } from "../chat/components/direct-dictation-view.tsx";
import { CatalogBar } from "./catalog-target-view.tsx";
import * as catalog from "./catalog-target.ts";
import { NewSessionComposerTextareaContext } from "./composer-textarea-context.ts";
import { NewSessionComposer } from "./composer.tsx";
import { ConnectMachineDialog } from "./connect-machine-dialog-view.tsx";
import { isWorktreeNameValid } from "./create-params.ts";
import {
  CreationComposer,
  CreationComposerLoading,
  DraftError,
  NewSessionBody,
  preloadNewSessionSubmission,
} from "./draft-body.solid.tsx";
import { DraftMobileHeader } from "./draft-mobile-header.tsx";
import type { DraftSubmissionFlow } from "./draft-submission-flow.ts";
import { createNewSessionTitle } from "./draft-title.ts";
import { DraftWelcome } from "./draft-welcome.tsx";
import {
  DraftWelcomeHint,
  NEW_SESSION_DOCKED_LAYOUT_QUERY,
  NewSessionIncognitoControl,
  NewSessionIncognitoNotice,
} from "./incognito-control-view.tsx";
import { restoredInstantThreadPage } from "./instant-thread-restore.ts";
import type { NewSessionRouteData } from "./location.ts";
import { createNewChatShownSignal } from "./new-chat-shown.ts";
import {
  NewSessionPageOwner,
  type NewSessionPageProps,
  type PageHost,
} from "./new-session-page-owner.ts";
import { PickerSkeleton } from "./picker.tsx";
import { createSubmissionAction } from "./submission-action.ts";
import { AgentSelect, NewSessionPlaceControls } from "./target-controls-view.tsx";
import type { NewSessionPlaceControlsOptions } from "./target-controls.ts";

registerNewSessionSetupEnglish();

const DraftAgentArc = lazy(() => import("./agent-arc.tsx"), { export: "DraftAgentArc" });
const AttachmentDetailPanel = lazy(
  async () => {
    await import("../../styles/chat/sidebar.css");
    return import("../chat/components/chat-detail-panel.tsx");
  },
  { export: "ChatDetailPanel" },
);
const preloadSubmissionViews = () => {
  preloadNewSessionSubmission();
  void CreationComposer.preload().catch(() => undefined);
};

export function NewSessionRoute(props: SolidRouteProps<NewSessionRouteData>) {
  // Instant-thread handoff parks and restores this exact registered host across route roots.
  return (
    <Show
      when={restoredInstantThreadPage(props.data)}
      fallback={<openclaw-new-session-page prop:data={props.data} />}
      keyed
    >
      {(page) => page}
    </Show>
  );
}

const pageOwners = new WeakMap<PageHost, NewSessionPageOwner>();
// Retained draft hosts can reconnect under a fresh native bridge root.
const renderedPages = new WeakSet<PageHost>();

function DraftAgentSelect(props: {
  interactionRef?: (picker: PickerInteractionHandle | undefined) => void;
  page: () => NewSessionPageOwner;
  ref?: (element: HTMLSpanElement) => void;
}) {
  const place = () => props.page().place;
  const submission = () => props.page().submission;
  return (
    <Show when={place().agents().length > 1}>
      <AgentSelect
        interactionRef={props.interactionRef}
        ref={(node) => {
          props.page().agentPicker = node;
          props.ref?.(node);
        }}
        params={{
          agents: place().agents(),
          agentId: place().agentId,
          agentIdentity: props.page().context?.agentIdentity,
          disabled: submission().submitting || Boolean(submission().pendingPlacement.sessionKey),
          onSelect: (agentId) => place().selectAgentId(agentId),
          identityTargetsRef: (read) => {
            props.page().readAgentIdentityTargets = read;
          },
          onIdentityTargetsChange: () => props.page().changed(),
        }}
      />
    </Show>
  );
}

function DraftBlock(props: {
  page: () => NewSessionPageOwner;
  revision: () => object;
  options: () => ReturnType<NewSessionPageOwner["composerOptions"]>;
  submitting: boolean;
}) {
  const submission = () => props.page().submission;
  const place = () => props.page().place;
  let root: HTMLDivElement | undefined;
  let agent: HTMLSpanElement | undefined;
  let notice: HTMLDivElement | undefined;
  let catalogElements: () => readonly HTMLElement[] = () => [];
  let placeElements: () => readonly HTMLElement[] = () => [];
  const surroundings = () =>
    root
      ? {
          root,
          obstacles: [
            agent,
            ...catalogElements(),
            ...placeElements(),
            ...(submission().visibility === "incognito" ? [notice] : []),
          ].filter((element): element is HTMLElement => element?.isConnected === true),
        }
      : undefined;
  const placeOptions = createMemo((): NewSessionPlaceControlsOptions => ({
    context: props.page().context,
    data: props.page().data,
    gateway: props.page().gateway,
    place: place(),
    submitting: submission().submitting,
    pendingPlacement: Boolean(submission().pendingPlacement.sessionKey),
    onConnectMachine: () => props.page().openConnectMachine(),
    onNavigate: (route, routeOptions) => props.page().context?.navigate(route, routeOptions),
    onFocusComposer: () =>
      focusComposerInput(submission().composerTextarea.getTextarea(), { preventScroll: true }),
    onChange: () => props.page().changed(),
  }));
  const permissionControl = (
    <Show when={!catalog.isTarget(props.page().data)}>
      <ChatPermissionPicker
        canSelectFull={place().isAdmin()}
        defaultMode={
          place().selectedAgent()?.newSessionPermissionMode ??
          place().selectedAgent()?.defaultPermissionMode
        }
        disabled={submission().submitting || Boolean(submission().pendingPlacement.sessionKey)}
        disabledReason={submission().submitting ? t("newSession.starting") : undefined}
        mode={submission().permissionMode}
        onSelect={(mode) => submission().setPermissionMode(mode ?? undefined)}
      />
    </Show>
  );
  const dictationStatus = (
    <ComposerDictationStatus readDictation={() => props.page().dictation.dictation} />
  );
  const voiceControl = (
    <DirectDictationView
      control={props.page().dictation}
      ownerKey={props.page().routeOwnerKey()}
      inputDeviceId={props.page().context?.theme.settings.realtimeTalkInputDeviceId}
      idleLabel={t("newSession.dictate")}
      renderRevision={props.revision()}
    />
  );
  return (
    <div
      class="new-session-page__draft"
      ref={(element) => {
        root = element;
      }}
      aria-busy={props.submitting ? "true" : "false"}
      onCompositionStart={() => props.page().titlePreparation?.setComposing(true)}
      onCompositionEnd={() => props.page().titlePreparation?.setComposing(false)}
      onFocusOut={() => props.page().titlePreparation?.setComposing(false)}
    >
      <CatalogBar
        ref={(read) => {
          catalogElements = read;
        }}
        data={props.page().data}
        groupPending={catalog.isGroupRoutePending(
          props.page().data,
          props.page().context?.sessions,
        )}
        retrying={
          props.page().gateway.catalogRetrying ||
          Boolean(
            props.page().data?.group && props.page().context?.sessions.groupsStatus() === "loading",
          )
        }
        retryRead={props.page().gateway.catalogRetryRead}
        onRetry={() => props.page().gateway.handleCatalogRetry()}
        agentSelect={
          <Show when={Boolean(props.page().submission.completedSubmission)}>
            <DraftAgentSelect
              page={props.page}
              ref={(element) => {
                agent = element;
              }}
            />
          </Show>
        }
        placeSelect={null}
      />
      <Show when={place().worktree && !isWorktreeNameValid(place().worktreeName)}>
        <DraftError message={t("newSession.worktreeNameInvalid")} />
      </Show>
      <Show when={catalog.isTarget(props.page().data) && submission().capabilities.toolOverrides}>
        <DraftError
          message={t("newSession.terminalCapabilityOverridesUnsupported")}
          action={{
            label: t("common.reset"),
            onClick: () => submission().capabilities.setToolOverrides(null),
          }}
        />
      </Show>
      <Show when={submission().submissionOutcomeUnknown}>
        <DraftError
          message={t(
            submission().submissionOutcomeUnknown === "gateway-changed"
              ? "newSession.createOutcomeUnknown"
              : "newSession.placementSetupInterrupted",
          )}
          action={
            submission().pendingPlacement.sessionKey
              ? {
                  label: t("common.reset"),
                  onClick: () => submission().clearPendingPlacementRecovery(),
                }
              : undefined
          }
        />
      </Show>
      <NewSessionComposer
        contextControls={
          <div class="new-session-page__triggers">
            <Loading fallback={<PickerSkeleton tray checkout={place().checkoutVisible} />}>
              <NewSessionPlaceControls
                params={placeOptions()}
                ref={(read) => {
                  placeElements = read;
                }}
              />
            </Loading>
          </div>
        }
        surroundings={surroundings}
        options={Object.assign(props.options(), {
          permissionControl,
          dictationStatus,
          voiceControl,
        })}
      />
      <Show when={submission().blockedSubmitNotice()}>
        <div
          class="new-session-page__blocked-submit agent-chat__composer-status"
          data-tone="info"
          role="status"
        >
          <div class="agent-chat__composer-status-band">
            <span class="agent-chat__composer-status-icon" aria-hidden="true">
              <Icon name="info" />
            </span>
            <span class="agent-chat__composer-status-text">
              {submission().blockedSubmitNotice()}
            </span>
          </div>
        </div>
      </Show>
      <Show when={!catalog.isTarget(props.page().data)}>
        <NewSessionIncognitoNotice
          active={submission().visibility === "incognito"}
          ref={(element) => {
            notice = element;
          }}
        />
      </Show>
    </div>
  );
}

function PageContent(shell: NewSessionPageProps, host: PageHost) {
  const context = useOptionalApplication();
  // Native bridge roots do not inherit the router's error boundary.
  const Content = () => renderPageContent(host, shell);
  const RenderError = (props: { error: unknown; reset: () => void }) => {
    onSettled(() => {
      let active = true;
      if (context && !renderedPages.has(host)) {
        // Only failed initial mounts reload; later errors must preserve active drafts.
        void reloadAfterRenderErrorOnce(
          createGatewayControlUiReloadOptions(context.gateway, () => active && host.isConnected),
        );
      }
      return () => {
        active = false;
      };
    });
    return <LazyViewError error={props.error} onRetry={props.reset} />;
  };
  return (
    <SessionBackgroundLayoutScope>
      <Errored fallback={(error, reset) => <RenderError error={error()} reset={reset} />}>
        <Content />
      </Errored>
    </SessionBackgroundLayoutScope>
  );
}

function renderPageContent(host: PageHost, shell: NewSessionPageProps) {
  const owner = pageOwners.get(host) ?? new NewSessionPageOwner(host);
  pageOwners.set(host, owner);
  owner.context = useOptionalApplication();
  const pageState = projectOwner(owner, (value) => value);
  const page = pageState.read;
  const initialConnectionReady = () => page().isConnected;
  const context = owner.context;
  const sessionFacts = context
    ? projectOwner(
        context.sessions,
        (sessions) => ({
          defaults: Object.entries(sessions.state.result?.defaults ?? {}),
          groupStatus: sessions.groupsStatus(),
          petMode: resolveLobsterPetMode(
            !context.gateway.snapshot.offlineStable,
            sessions.state.result?.sessions,
          ),
          runOutcome: resolveLobsterRunOutcome(sessions.state.result?.sessions),
        }),
        (previous, next) =>
          previous.groupStatus === next.groupStatus &&
          previous.petMode === next.petMode &&
          previous.runOutcome === next.runOutcome &&
          previous.defaults.length === next.defaults.length &&
          previous.defaults.every(
            ([key, value], index) =>
              key === next.defaults[index]?.[0] && value === next.defaults[index]?.[1],
          ),
      )
    : undefined;
  // Recents own their row subscription; only draft-wide session facts reconcile the page.
  onSettled(() => sessionFacts?.subscribe(owner.changed));
  onSettled(() => {
    owner.connect();
    return () => owner.disconnect();
  });
  const revision = createMemo(() => ({ value: pageState.revision() }));
  const submissionError = createMemo(() => page().submission.error);
  const saving = createSubmissionAction(
    () => owner,
    pageState.revision,
    submissionError,
    (failure) => owner.submission.setError(formatUiError(failure)),
  );
  onSettled(() => {
    const preparation = createNewSessionTitle(() => ({
      context: owner.context,
      data: owner.data,
      place: owner.place,
      submission: owner.submission,
      dictating: owner.dictation.active,
    }));
    owner.titlePreparation = preparation;
    preparation.synchronize();
    return () => {
      preparation.dispose();
      if (owner.titlePreparation === preparation) {
        owner.titlePreparation = undefined;
      }
    };
  });
  onSettled(() => {
    const shown = createNewChatShownSignal(() => ({
      context: owner.context,
      data: owner.data,
      place: owner.place,
      ready: owner.readyToShowNewChat(),
    }));
    owner.newChatShown = shown;
    shown.synchronize();
    return () => {
      shown.dispose();
      if (owner.newChatShown === shown) {
        owner.newChatShown = undefined;
      }
    };
  });
  // Both draft presentations share one preparation per revision, not one per binding.
  const options = createMemo(() => page().composerOptions());
  const Draft = () => (
    <NewSessionComposerTextareaContext value={owner.submission.composerTextarea}>
      <DraftBlock
        page={page}
        revision={revision}
        options={options}
        submitting={saving() || page().submission.submitting}
      />
    </NewSessionComposerTextareaContext>
  );
  onSettled(() => {
    const document = host.ownerDocument;
    // Model configuration does not need the deferred submission views.
    const preloadOnIntent = (event: Event) => {
      if (event.target instanceof Element && event.target.closest(".chat-composer-model-control")) {
        return;
      }
      preloadStops.forEach((stop) => stop());
      preloadSubmissionViews();
    };
    const preloadStops = (["pointerdown", "keydown"] as const).map((type) =>
      listen(host, type, preloadOnIntent, true),
    );
    const stops = [
      installChatComposerPickerDismissal(document),
      listen(
        document,
        "keydown",
        (event) =>
          focusChatComposerFromKeydown(
            host,
            event,
            owner.submission.composerTextarea.getTextarea(),
          ),
        true,
      ),
      listen(document.defaultView!, "beforeunload", owner.flushDraft),
      ...preloadStops,
    ];
    return () => stops.forEach((stop) => stop());
  });
  const dockedLayout = createMediaQuerySource(NEW_SESSION_DOCKED_LAYOUT_QUERY);
  const [noteOpen, setNoteOpen] = createSignal(false);
  const visibilityControl = {
    get visibility() {
      return page().submission.visibility;
    },
    get submitting() {
      return page().submission.submitting;
    },
    get pendingPlacement() {
      return page().submission.pendingPlacement;
    },
    incognitoDisabledReason: () => page().submission.incognitoDisabledReason(),
    setVisibility: (visibility: Parameters<DraftSubmissionFlow["setVisibility"]>[0]) => {
      owner.submission.setVisibility(visibility);
      // Say what Incognito means when it is turned on; restored drafts stay quiet.
      setNoteOpen(owner.submission.visibility === "incognito" && dockedLayout.read());
    },
  };
  const completed = () => page().submission.completedSubmission;
  const creationComposer = createMemo(() => {
    const submission = page().submission;
    const composer = submission.creationComposer;
    // Rollback restores the initial composer; keep a second one only for retained input.
    return submission.pendingMessage || composer?.hasInput ? composer : undefined;
  });
  const userId = () => {
    const identity = page().context?.gateway.snapshot.selfUser?.identity;
    return identity?.type === "profile" ? identity.id : null;
  };
  const completion = () => {
    const current = completed();
    if (!current) {
      return undefined;
    }
    const startup = page().context?.placementStartup.get(current.key);
    return {
      label:
        current.error ??
        startup?.error ??
        chatStartupStatusLabel(null, startup) ??
        t("newSession.created"),
      onOpen: () => void owner.submission.openSubmittedSession(),
      disabled: page().context?.gateway.snapshot.phase !== "connected",
    };
  };
  const readChatHeader = () =>
    mergeNewSessionPageChrome(host.closest(".shell--onboarding") !== null);
  const [chatHeader, setChatHeader] = createSignal(readChatHeader());
  const readMobileComposer = () =>
    mergeChatPageChrome(isMobileNavLayout(), host.closest(".shell--onboarding") !== null);
  const [mobileComposer, setMobileComposer] = createSignal(readMobileComposer());
  onSettled(() =>
    listen(host.ownerDocument.defaultView!, "resize", () => {
      setChatHeader(readChatHeader());
      setMobileComposer(readMobileComposer());
    }),
  );
  const panel = () => page().attachmentPanel;
  const lightbox = () => page().imageLightbox;
  const panelContent = () => {
    const attachment = panel();
    return attachment ? { ...attachment.content } : null;
  };
  // The draft binds Gateway facts before its first child reads defaults.
  return (
    <Show when={initialConnectionReady()}>
      {(_ready) => {
        const [picker, setPicker] = createSignal<PickerInteractionHandle>();
        let name: HTMLDivElement | undefined;
        const bindName = (element: HTMLDivElement) => (name = element);
        const canSwitchAgents = () =>
          !catalog.isTarget(page().data) && page().place.agents().length > 1;
        const assistantNameControl = children(() => (
          <Show when={canSwitchAgents()}>
            <DraftAgentSelect page={page} interactionRef={setPicker} />
          </Show>
        ));
        const waitingAvatar = () => (
          <div class="agent-chat__welcome-avatar agent-arc">
            <button
              class="agent-arc__face"
              type="button"
              tabindex={-1}
              aria-label={`${t("newSession.agent")}: ${page().welcomeOptions().assistantName}`}
              aria-haspopup="listbox"
              disabled={
                !picker() ||
                page().submission.submitting ||
                Boolean(page().submission.pendingPlacement.sessionKey)
              }
              onClick={() => picker()?.toggle()}
            >
              <AgentIdentityAvatar agent={resolveAssistantDisplayAvatar(page().welcomeOptions())} />
            </button>
          </div>
        );
        const assistantAvatarControl = children(() => (
          <Show
            when={
              canSwitchAgents() &&
              page()
                .place.agents()
                .some(
                  (agent) => normalizeAgentId(agent.id) === normalizeAgentId(page().place.agentId),
                )
            }
          >
            <Errored fallback={waitingAvatar}>
              <Loading fallback={waitingAvatar()}>
                <DraftAgentArc page={page} picker={picker()} nameElement={() => name} />
              </Loading>
            </Errored>
          </Show>
        ));
        const welcomeHint = children(() => (
          <DraftWelcomeHint page={page()} open={noteOpen()} setOpen={setNoteOpen} />
        ));
        onSettled(() => {
          renderedPages.add(host);
        });
        return (
          <>
            <div
              class={[
                "new-session-page",
                {
                  chat: Boolean(page().submission.pendingMessage),
                  "new-session-page--incognito": page().submission.visibility === "incognito",
                  "new-session-page--chat-header": chatHeader(),
                },
              ]}
              style={{ "--chat-thread-max-width": options().chatMessageMaxWidth ?? "48rem" }}
            >
              <Show when={chatHeader()}>
                <DraftMobileHeader page={page} shell={shell} submission={visibilityControl} />
              </Show>
              <SessionBackgroundView context={page().context} surface="new-session" />
              <Show when={!chatHeader() && !catalog.isTarget(page().data)}>
                <NewSessionIncognitoControl
                  submission={visibilityControl}
                  draftAvailable={page().submission.capabilities.canStartAsDraft(page().context)}
                />
              </Show>
              <NewSessionBody
                error={submissionError()}
                pendingMessage={page().submission.pendingMessage}
                userId={userId()}
                submitting={saving() || page().submission.submitting}
                statusLabel={
                  page().context?.gateway.snapshot.phase === "connected"
                    ? undefined
                    : t("connection.reconnecting")
                }
                completion={completion()}
                showDraft={Boolean(completed())}
                renderDraft={() => (
                  <Show
                    when={Boolean(completed())}
                    fallback={
                      <DraftWelcome
                        sessions={page().context?.sessions}
                        options={{
                          ...page().welcomeOptions(),
                          hint: welcomeHint(),
                          assistantNameRef: bindName,
                        }}
                        assistantNameControl={assistantNameControl()}
                        assistantAvatarControl={assistantAvatarControl()}
                        composer={<Draft />}
                      />
                    }
                  >
                    <Draft />
                  </Show>
                )}
                onOpenImage={owner.setImageLightbox}
              />
              <Show when={creationComposer()}>
                {(composer) => (
                  <Errored
                    fallback={(error, reset) => (
                      <LazyViewError error={error()} onRetry={reset} inline />
                    )}
                  >
                    <Loading fallback={<CreationComposerLoading />}>
                      <CreationComposer
                        composer={composer()}
                        mobileComposer={mobileComposer()}
                        onOpenImage={owner.setImageLightbox}
                      />
                    </Loading>
                  </Errored>
                )}
              </Show>
              <ConnectMachineDialog
                {...page().connectMachine.view(page().place.isAdmin(), () => {
                  owner.connectMachine.close();
                  owner.context?.navigate("devices");
                })}
              />
              <ImageLightboxItemView
                item={lightbox()}
                onClose={() => owner.setImageLightbox(null)}
              />
            </div>
            <Show when={panel()}>
              {(_attachment) => {
                const content = children(() => (
                  <AttachmentDetailPanel
                    content={panelContent()}
                    onChat-detail-panel-close={owner.closeAttachmentPanel}
                  />
                ));
                const loading = () => <div role="status">{t("common.loading")}</div>;
                return (
                  <aside class="new-session-attachment-panel">
                    <Errored
                      fallback={(error, reset) => {
                        let active = true;
                        const [retrying, setRetrying] = createSignal(false);
                        const stale = isStaleChunkImportError(error());
                        const canRetry = () =>
                          active && owner.isConnected && owner.attachmentPanel !== null;
                        onSettled(() => () => {
                          active = false;
                          if (stale) {
                            cancelStaleChunkRecovery();
                          }
                        });
                        const retry = async () => {
                          if (!canRetry()) {
                            return;
                          }
                          setRetrying(true);
                          if (
                            stale &&
                            (await retryStaleChunkReloadWhenReachable({ canReload: canRetry }))
                          ) {
                            return;
                          }
                          if (canRetry()) {
                            setRetrying(false);
                            reset();
                          }
                        };
                        return (
                          <Show when={!retrying() && !isPending(content)} fallback={loading()}>
                            <LazyViewError
                              error={error()}
                              stale={stale}
                              onRetry={() => void retry()}
                              onClose={owner.closeAttachmentPanel}
                            />
                          </Show>
                        );
                      }}
                    >
                      <Loading fallback={loading()}>{content()}</Loading>
                    </Errored>
                  </aside>
                );
              }}
            </Show>
          </>
        );
      }}
    </Show>
  );
}

defineSolidBridge<
  NewSessionPageProps,
  {
    focusComposer(): void;
  }
>("openclaw-new-session-page", PageContent, {
  properties: {
    data: { default: undefined, attribute: false },
    navDrawerOpen: { default: false, attribute: false },
    gatewayStatus: { default: null, attribute: false },
  },
  propertyChanged: (host, key) => {
    if (key !== "data") {
      return;
    }
    const owner = pageOwners.get(host);
    owner?.retireSubmissionPresentation();
    owner?.browser.close();
    owner?.changed();
  },
  disconnected: (host) => {
    const owner = pageOwners.get(host);
    owner?.retireSubmissionPresentation();
    owner?.browser.close();
  },
  methods: {
    focusComposer: (host) => pageOwners.get(host)?.focusComposer(),
  },
});

declare global {
  interface HTMLElementTagNameMap {
    "openclaw-new-session-page": PageHost;
  }
}

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-new-session-page": HTMLAttributes<PageHost> & {
        "prop:data"?: NewSessionRouteData | undefined;
      };
    }
  }
}
