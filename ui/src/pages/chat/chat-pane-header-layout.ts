import { merge, type Element } from "solid-js";
import type { GatewaySessionRow } from "../../api/types.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { t } from "../../i18n/index.ts";
import { registerChatSessionEnglish } from "../../i18n/locales/en-chat-session.ts";
import { openExternalUrlSafe } from "../../lib/open-external-url.ts";
import type { PresentationValue } from "../../lib/presentation.ts";
import { runSessionNavigationIntent } from "../../lib/sessions/navigation-handoff.ts";
import { sessionNavigationTarget } from "../../lib/sessions/route-navigation.ts";
import { captureChatDetailsSnapshot } from "./chat-details-snapshot.ts";
import { chatGoalPresentation } from "./chat-goals.ts";
import {
  canLoadChatBranches,
  getChatBranchesQueryState,
  loadChatBranches,
} from "./chat-history-branches.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";
import type { ChatMobileHost, MobileDetailsRoute } from "./chat-mobile-host.ts";
import { ChatPaneBrowserAnnotationRender } from "./chat-pane-browser-annotation-render.ts";
import { chatDetailsDockingLayout } from "./chat-snapshot-prewarm.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { resolveChatAgentId } from "./chat-state-route.ts";
import { listSubagents } from "./chat-subagent-wait.ts";
import type { ChatProps } from "./chat-view.tsx";
import type { ChatDetailsElements } from "./components/chat-details-geometry.ts";
import type { ChatDetailsProps } from "./components/chat-details-types.ts";
import type { ChatDetailsViewProps } from "./components/chat-details.tsx";
import type { ChatPaneHeaderProps } from "./components/chat-pane-header.types.ts";
import {
  chatPullRequestId,
  publicationPullRequest,
  retainedPublication,
} from "./components/chat-pull-requests.ts";
import {
  getSessionWorkspace,
  isCurrentSessionWorkspace,
  trackSessionCheckoutSidebar,
} from "./components/chat-session-workspace-state.ts";
import { resolveSessionDiffSidebarContent } from "./components/chat-session-workspace.ts";
import type { SidebarPanelDefinition } from "./components/chat-sidebar-region-types.ts";
import {
  sidebarActivePanel,
  sidebarMainPanel,
  isSidebarSlotVisible,
  isSidebarNewTabActive,
  type SidebarLayout,
} from "./sidebar-layout.ts";

registerChatSessionEnglish();

/** One PR keeps one pill: once its PR is listed, the PR pill continues the lifecycle. */
function publicationPillEligible(chatProps: ChatProps): boolean {
  return Boolean(
    chatProps.githubPublication &&
    ((!chatProps.pullRequestsBranchDismissed && chatProps.pullRequestsBranch) ||
      retainedPublication(chatProps.githubPublication)) &&
    !publicationPullRequest(chatProps.githubPublication, chatProps.pullRequests ?? []),
  );
}

export type PaneDetailsActions = Pick<
  ChatDetailsProps,
  | "onShowTaskProgressChange"
  | "onHideTaskProgress"
  | "onCollapseTaskProgressChange"
  | "onOpenTaskProgressSettings"
  | "onClearSavedProgressCard"
  | "progressCardRefresh"
  | "progressCardRefreshReserved"
>;

export abstract class ChatPaneHeaderLayout extends ChatPaneBrowserAnnotationRender {
  protected readonly showDetailsProcess = (instanceId?: string) => {
    this.requestBackgroundPanel("processes", "open", {
      instanceId: instanceId ?? null,
      fromDetails: instanceId !== undefined,
    });
    this.navigateMobileHost({
      area: "panels",
      slot: "processes",
      backTo: { area: "details" },
    });
  };

  /**
   * Processes belong to a session row. A pane learns the row from the roster, its cached
   * transcript or its history read; a main conversation has none until its first turn.
   */
  protected processesOpener(state: ChatPageHost, session: GatewaySessionRow | undefined) {
    return session || state.currentSessionId ? this.showDetailsProcess : undefined;
  }

  protected readonly returnToProcessDetails = (instanceId: string, source: HTMLButtonElement) => {
    if (!this.state) {
      return;
    }
    if (this.usesMobileHost) {
      this.mobileHost(this.state.sidebarLayout)?.back();
    } else {
      this.requestBackgroundPanel("processes", "close");
      this.headerDetailsRef.value?.open(this.element);
    }
    this.headerDetailsRef.value?.focusReturnedProcess(instanceId, source);
  };

  dashboardControls: Element | undefined = undefined;
  protected readonly setDashboardControls = (action: Element | undefined) => {
    if (this.dashboardControls === action) {
      return;
    }
    this.dashboardControls = action;
  };

  protected mobileChatActivities(
    state: ChatPageHost,
    selectedSession: GatewaySessionRow | undefined,
    chatProps: ChatProps,
  ): ChatProps["mobileActivities"] {
    const goalPresentation = chatGoalPresentation(state, selectedSession?.goal ?? undefined);
    const openDetailsPage = (details: MobileDetailsRoute, title: string, source?: HTMLElement) =>
      this.navigateMobileHost(
        {
          area: "details",
          ...(details.kind === "task-progress" || details.kind === "people"
            ? { backTo: { area: "details" as const } }
            : {}),
          page: {
            key: details.kind === "pull-request" ? details.id : details.kind,
            title: details.kind === "publication" ? t("chat.pullRequests.publishPr") : title,
            details,
          },
        },
        source,
      );
    return {
      goal: goalPresentation
        ? {
            executionConfirmed: goalPresentation.executionConfirmed,
            onOpen: (source) => openDetailsPage({ kind: "goal" }, t("sessionsView.goal"), source),
          }
        : undefined,
      onOpenSubagents: () => {
        const working = listSubagents(chatProps).filter(
          (agent) => agent.status === "running" || agent.status === "waiting",
        );
        this.showSubagents(working.length === 1 ? working[0]!.key : null);
      },
      onOpenProgress: (source) =>
        openDetailsPage({ kind: "task-progress" }, t("sessionProgressCard.composerTitle"), source),
      onOpenPullRequest: (request) =>
        openDetailsPage({ kind: "pull-request", id: chatPullRequestId(request) }, request.title),
      publication: chatProps.githubPublication
        ? {
            eligible: publicationPillEligible(chatProps),
            onOpen: (source) =>
              openDetailsPage(
                { kind: "publication" },
                t("chat.activityPills.publication.review"),
                source,
              ),
          }
        : undefined,
    };
  }

  /**
   * The Home dock has no Details of its own. A pull request opens on GitHub; the other
   * pills open this conversation's full page, whose Details shows the same activity.
   */
  protected homeDockChatActivities(
    state: ChatPageHost,
    selectedSession: GatewaySessionRow | undefined,
    chatProps: ChatProps,
  ): ChatProps["mobileActivities"] {
    const goalPresentation = chatGoalPresentation(state, selectedSession?.goal ?? undefined);
    const openFullPage = () => this.openDockConversationPage(state);
    return {
      navigates: true,
      goal: goalPresentation
        ? { executionConfirmed: goalPresentation.executionConfirmed, onOpen: openFullPage }
        : undefined,
      onOpenSubagents: openFullPage,
      onOpenProgress: openFullPage,
      onOpenPullRequest: (request) => void openExternalUrlSafe(request.url),
      publication: chatProps.githubPublication
        ? { eligible: publicationPillEligible(chatProps), onOpen: openFullPage }
        : undefined,
    };
  }

  private openDockConversationPage(pageState: ChatPageHost): void {
    const sessionKey = pageState.sessionKey;
    const agentId = resolveChatAgentId(pageState);
    const client = pageState.client;
    const target = sessionNavigationTarget({
      context: this.context,
      face: "chat",
      sessionKey,
      agentId,
      focusComposer: true,
    });
    runSessionNavigationIntent(this.element, {
      agentId,
      face: "chat",
      sessionKey,
      commit: () => {
        if (this.state !== pageState || this.context.gateway.snapshot.client !== client) {
          return false;
        }
        this.context.navigate("chat", target.options);
        return true;
      },
    });
  }

  protected configureHeaderPanelPresentation(input: {
    nativeHeader: Pick<
      ChatPaneHeaderProps,
      | "externalPanelsToggle"
      | "panelActionDestinations"
      | "setDashboardControls"
      | "mobilePeople"
      | "mobilePeopleMentions"
      | "branches"
      | "branchSwitchDisabledReason"
      | "onBranchSelect"
    >;
    headerDetails: ChatDetailsViewProps | undefined;
    state: ChatPageHost;
    currentAgentId: string;
    sidebarLayout: SidebarLayout;
    panelDefinitions: readonly SidebarPanelDefinition[];
    catalog: boolean;
    externalPanelsToggle: boolean;
  }): void {
    const {
      nativeHeader,
      headerDetails,
      state,
      currentAgentId,
      sidebarLayout,
      panelDefinitions,
      catalog,
      externalPanelsToggle,
    } = input;
    nativeHeader.externalPanelsToggle = externalPanelsToggle;
    const desktopFrame =
      this.sessionPresentation === "desktop" && !catalog && !this.compact && !this.subagentReader;
    const main = sidebarMainPanel(sidebarLayout);
    const side = sidebarActivePanel(sidebarLayout);
    const destinations = {
      main:
        desktopFrame &&
        Boolean(
          main && main.slot !== "conversation" && isSidebarSlotVisible(sidebarLayout, main.slot),
        ),
      side:
        desktopFrame &&
        sidebarLayout.open === true &&
        (!sidebarLayout.expanded || sidebarLayout.expandedSide === true) &&
        !isSidebarNewTabActive(sidebarLayout) &&
        Boolean(side),
    };
    const showDashboardControls =
      this.dashboardControls !== undefined &&
      ((destinations.main && main?.slot === "dashboard") ||
        (destinations.side && side?.slot === "dashboard") ||
        (this.usesMobileHost && isSidebarSlotVisible(sidebarLayout, "dashboard")));
    nativeHeader.panelActionDestinations = destinations;
    nativeHeader.setDashboardControls = this.setDashboardControls;
    const dashboard = panelDefinitions.find((definition) => definition.slot === "dashboard");
    if (dashboard?.view?.dashboard && showDashboardControls) {
      dashboard.view.dashboard.controls = this.dashboardControls;
    }
    if (headerDetails?.mobileBindings) {
      headerDetails.mobileBindings.people = nativeHeader.mobilePeople;
      headerDetails.mobileBindings.peopleMentions = nativeHeader.mobilePeopleMentions;
      const branchesQuery = getChatBranchesQueryState(state);
      headerDetails.mobileBindings.versions = {
        scopeKey: JSON.stringify([
          gatewayPresentationScope(this.context.gateway).key,
          currentAgentId,
          state.sessionKey,
        ]),
        branches: nativeHeader.branches,
        query: branchesQuery.status === "idle" ? { status: "loading" } : branchesQuery,
        onRetry: canLoadChatBranches(state)
          ? () => {
              void loadChatBranches(state);
            }
          : undefined,
        branchSwitchDisabledReason: nativeHeader.branchSwitchDisabledReason,
        onBranchSelect: nativeHeader.onBranchSelect,
      };
    }
  }

  protected renderHeaderDetails(input: {
    elements: ChatDetailsElements;
    state: ChatPageHost;
    selectedSession: GatewaySessionRow | undefined;
    chatProps: ChatProps;
    paneChatProps: ChatProps;
    detailsActions: PaneDetailsActions;
    subagentStop: { target: string; onAbort: () => void } | undefined;
    ownsSubagentsPanel: boolean;
    mobileHost: ChatMobileHost | undefined;
    sidebarLayout: SidebarLayout;
    headerPresentation: PresentationValue;
    panePresentation: PresentationValue;
    conversationVisible: boolean;
  }) {
    const {
      elements,
      state,
      selectedSession,
      chatProps,
      paneChatProps,
      detailsActions,
      subagentStop,
      ownsSubagentsPanel,
      mobileHost,
      sidebarLayout,
      headerPresentation,
      panePresentation,
      conversationVisible,
    } = input;
    const detailsOutputs = this.captureDetailsOutputs();
    const diffWorkspace = getSessionWorkspace(state);
    const diffContent = resolveSessionDiffSidebarContent(state);
    const environment =
      diffContent?.kind === "session-diff"
        ? {
            uncommitted: diffContent.uncommitted,
            onRequestUncommitted: state.connected ? diffContent.requestUncommitted : undefined,
            onOpenUncommitted: (source: HTMLButtonElement) => {
              if (
                !isCurrentSessionWorkspace(state, diffWorkspace) ||
                diffWorkspace.diffContent !== diffContent
              ) {
                return;
              }
              const content = {
                ...diffContent,
                presentation: {
                  ...diffContent.presentation,
                  scopeRequest: {
                    owner: diffContent.owner,
                    scope: { scope: "uncommitted" as const },
                  },
                },
              };
              trackSessionCheckoutSidebar(content);
              diffWorkspace.diffContent = content;
              this.reviewReturn = { content, source };
              state.handleOpenSidebar(content);
              this.navigateMobileHost({
                area: "panels",
                slot: "detail",
                backTo: mobileHost?.destination,
              });
            },
          }
        : undefined;
    const detailsProgress = this.detailsProgressCardPresentation;
    const cached =
      !selectedSession?.sessionId || selectedSession.sessionId === state.currentSessionId
        ? captureChatDetailsSnapshot(state)
        : undefined;
    const conversationMain =
      (sidebarMainPanel(sidebarLayout)?.slot ?? "conversation") === "conversation";
    const headerDetails: ChatDetailsViewProps | undefined = ownsSubagentsPanel
      ? {
          elements,
          dockingLayout: chatDetailsDockingLayout([
            window.innerWidth,
            this.context.navigation.snapshot.navWidth,
            this.context.navigation.snapshot.navCollapsed,
            this.context.theme.settings.chatSplitLayout,
            this.paneId,
            sidebarLayout,
          ]),
          chat: merge(paneChatProps, detailsActions, detailsOutputs, {
            sharing: selectedSession
              ? this.collaboration.sharingStates.get(
                  this.sessionSharingCacheKey(selectedSession.key),
                )
              : undefined,
            cachedDetails: cached?.details,
            displayPullRequests: this.visibleDetailsPullRequests,
            sessionFactsReady:
              this.resourceSessionObservation()?.hasObserved === true &&
              state.sessionWorkspaceReadDisabledReason !== undefined,
            onDetailsSnapshot: cached?.write,
            selectedSession: paneChatProps.transcriptMetadata
              ? {
                  ...selectedSession,
                  ...paneChatProps.transcriptMetadata,
                  sessionId: state.currentSessionId ?? undefined,
                }
              : selectedSession,
            environment,
            outputs: detailsOutputs.outputs
              ? {
                  ...detailsOutputs.outputs,
                  onOpenArtifact: (id) => {
                    detailsOutputs.outputs?.onOpenArtifact(id);
                    this.navigateMobileHost({
                      area: "panels",
                      slot: "workspace",
                      backTo: mobileHost?.destination,
                    });
                  },
                  onViewAll: () => {
                    if (this.sessionPresentation === "desktop") {
                      this.headerDetailsRef.value?.close();
                    }
                    detailsOutputs.outputs?.onViewAll();
                    this.navigateMobileHost({
                      area: "panels",
                      slot: "workspace",
                      backTo: mobileHost?.destination,
                    });
                  },
                  dashboard: detailsOutputs.outputs.dashboard
                    ? {
                        ...detailsOutputs.outputs.dashboard,
                        onOpen: () => {
                          detailsOutputs.outputs?.dashboard?.onOpen();
                          this.navigateMobileHost({
                            area: "panels",
                            slot: "dashboard",
                            backTo: mobileHost?.destination,
                          });
                        },
                      }
                    : detailsOutputs.outputs.dashboard,
                }
              : undefined,
            progressCard:
              this.cachedSessionStatePending() && this.cachedSessionState()?.archived
                ? null
                : (detailsProgress?.card ??
                  (this.detailsProgressCardInitialLoading ? cached?.snapshot.progressCard : null)),
            progressCardIdentity: detailsProgress?.identity,
            progressCardLifetime: detailsProgress?.lifetime,
            progressCardInitialLoading: this.detailsProgressCardInitialLoading,
            progressCardError: this.detailsProgressCardError ?? undefined,
            showTaskProgress: this.showTaskProgress,
            desktopPresentation: {
              peopleLabel: t("chat.mobileDetails.people"),
              outputsLabel: t("chat.mobileDetails.outputs"),
              subagentsWorkingLabel: t("chat.subagentsPanel.desktopWorking"),
            },
            onSessionSelect: (key) => this.onPaneSessionChange?.(this.paneId, key),
            onOpenSubagent: (key) => {
              this.showSubagents(key);
              this.navigateMobileHost({
                area: "panels",
                slot: "subagents",
                backTo: { area: "details" },
              });
            },
            onOpenSubagents: () => {
              this.showSubagents(null);
              this.navigateMobileHost({
                area: "panels",
                slot: "subagents",
                backTo: { area: "details" },
              });
            },
            onOpenProcesses: this.processesOpener(state, selectedSession),
          } satisfies Partial<ChatDetailsProps>),
          mobileBindings: {
            sharing: this.prepareSessionSharing(selectedSession, {
              personActivity: chatProps.personActivity,
            }),
            goal: {
              connected: chatProps.connected,
              resumeBusy: chatProps.goalResumeBusy,
              canAct:
                chatProps.connected &&
                chatProps.canSend &&
                !chatProps.submitDisabledReason &&
                Boolean(chatProps.currentSessionId) &&
                !chatProps.goalPending,
              sessionId: chatProps.currentSessionId ?? undefined,
              pending: chatProps.goalPending,
              onGoalAction: chatProps.onGoalAction,
              onGoalSubmit: chatProps.onGoalSubmit,
              getGoalSubmitError: () => state.chatError,
            },
            pullRequests: this.repository.target
              ? {
                  snapshot: this.repository.target.store.get(this.repository.target.key),
                  requestRefresh: () =>
                    this.repository.target?.store.refresh(this.repository.target.key) ?? false,
                }
              : undefined,
          },
          mobile: this.viewport?.mergedChrome === true && !this.subagentReader,
          nativePresentation: this.sessionPresentation,
          mobileHost,
          contentPending:
            this.deferredSessionHydration !== null ||
            chatHistoryRequests(state).initialSnapshotHydration?.titlePending === true,
          // Details reserves header-owned geometry during retained navigation previews.
          presentation:
            this.sessionPresentation === "desktop" ? headerPresentation : panePresentation,
          conversationVisible,
          conversationMain,
          emptySidebar: !sidebarLayout.open && !sidebarLayout.columns.length,
          externalTrigger: !conversationMain,
          setRef: (details) => {
            this.headerDetailsRef.value = details;
          },
        }
      : undefined;
    const subagentHeader = this.subagentReader
      ? {
          sessionKey: state.sessionKey,
          ...this.subagentReader,
          title: this.resolveHeaderSessionTitle(selectedSession),
          stop: subagentStop,
          details: headerDetails,
          mobile: this.sessionPresentation === "mobile",
          desktop:
            this.sessionPresentation === "desktop" ? { sessionKey: state.sessionKey } : undefined,
        }
      : null;
    return { headerDetails, subagentHeader };
  }
}
