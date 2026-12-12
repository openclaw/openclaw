import { For, Show, createMemo, createSignal, createStore, lazy, onSettled } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import type { MenuHandle } from "../../../components/solid/menu.tsx";
import { createTextOverflow } from "../../../components/solid/text-overflow.ts";
import { registerChatDetailsEnglish } from "../../../i18n/locales/en-chat-details.ts";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerSessionProgressEnglish } from "../../../i18n/locales/en-session-progress.ts";
import { projectGateway } from "../../../lib/reactive/application.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { createScrollPosition } from "../../../lib/reactive/scroll-state.ts";
import { scopedSessionArtifactKey } from "../../../lib/sessions/session-key.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../../../lib/solid-bridge.ts";
import { resolveDetailsSession } from "../chat-details-snapshot.ts";
import { projectSessionPeople } from "../chat-mobile-people.ts";
import { ProcessesPanelData } from "../processes-panel-data.ts";
import { getSessionCacheValue, setSessionCacheValue } from "../session-cache.ts";
import { ChatAuthorAvatar } from "./chat-author-avatar.ts";
import { ChatDetailsBackground } from "./chat-details-background.tsx";
import { ChatDetailsDesktopSection } from "./chat-details-desktop-section.tsx";
import { detailsEnvironmentWorkInput } from "./chat-details-environment-data.ts";
import { ChatDetailsEnvironment } from "./chat-details-environment.tsx";
import { ChatDetailsDesktopLoading } from "./chat-details-loading.tsx";
import type { DesktopDetailsObservers } from "./chat-details-observers.tsx";
import "../../../styles/chat/details-desktop.css";
import { currentDetailsSharing, desktopDetailsPeopleState } from "./chat-details-people-data.ts";
import { ChatDetailsPeopleSummary } from "./chat-details-people.tsx";
import { ChatDetailsProcesses } from "./chat-details-processes.tsx";
import { ChatDetailsProgress } from "./chat-details-progress.tsx";
import type {
  ChatDetailsDesktopSectionId,
  ChatDetailsOutputs,
  ChatDetailsProps,
} from "./chat-details-types.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import { getChatOutputsCount, hasChatDesktopOutputs } from "./chat-outputs-data.ts";
import { isProcessesPresentationReady } from "./chat-processes-presentation.ts";
import { ChatPullRequests, type ChatPullRequestsProps } from "./chat-pull-requests.tsx";
import { syncSessionPanelInputs, useSessionPanel } from "./chat-session-panel.tsx";
import { ChatSummaryAutomations } from "./chat-summary-automations.tsx";
import type { SessionAutomationInventory } from "./session-automation-inventory.tsx";

registerEnglishCatalog(registerSessionProgressEnglish);

registerEnglishCatalog(registerChatSessionEnglish);
registerEnglishCatalog(registerChatDetailsEnglish);

const ChatDetailsPeople = lazy(() => import("./chat-details-people-list.tsx"), {
  export: "ChatDetailsPeople",
});
const ChatOutputsDesktop = lazy(() => import("./chat-outputs.tsx"), {
  export: "ChatOutputsDesktop",
});

// Disclosure choices outlive keyed remounts (pane eviction, Gateway restarts) for this page
// load only: a new session or a reload starts from the defaults, and nothing is persisted.
const sectionChoicesBySession = new Map<
  string,
  Partial<Record<ChatDetailsDesktopSectionId, boolean>>
>();

type Props = {
  props?: ChatDetailsProps;
  presented: boolean;
  observing?: boolean;
  dismissed?: boolean;
  scrollport?: HTMLElement;
  processes?: () => ProcessesPanelData | undefined;
  environmentObserved?: boolean;
  /** Set by ChatDetails from its native presentation context, never pane width. */
  desktop?: boolean;
};
export type ChatDetailsSession = SolidBridgeElement<Props>;

function DetailsAutomations(props: Props & { inventory?: SessionAutomationInventory }) {
  const identity = createMemo(
    () =>
      [
        props.props?.sessionKey,
        props.props?.currentAgentId,
        props.props?.selectedSession?.sessionId,
      ] as const,
    { equals: (before, after) => before.every((value, index) => value === after[index]) },
  );
  // Reset disclosure state with the incarnation; the inventory owns its logical scope.
  const [expanded, setExpanded] = createSignal<boolean>(() => {
    identity();
    return true;
  });
  const desktop = createMemo(
    () =>
      props.desktop
        ? {
            expanded: props.props?.desktopDisclosures?.expanded.automations ?? expanded(),
            onExpandedChange: (next: boolean) => {
              if (props.presented) {
                setExpanded(next);
                props.props?.desktopDisclosures?.onExpandedChange("automations", next);
              }
            },
          }
        : undefined,
    { equals: (before, after) => before?.expanded === after?.expanded },
  );
  return (
    <ChatSummaryAutomations
      inventory={props.inventory}
      presentationIdentity={identity()}
      desktop={desktop()}
      gateway={props.props?.pullRequestsGateway}
      sessionKey={
        props.props
          ? scopedSessionArtifactKey(
              props.props.sessionKey,
              props.props.currentAgentId ?? undefined,
            )
          : ""
      }
      presented={props.presented}
      observing={props.observing}
      cached={props.desktop ? props.props?.cachedDetails?.automations : undefined}
      onDetailsSnapshot={props.desktop ? props.props?.onDetailsSnapshot : undefined}
    />
  );
}

export const ChatDetailsSession = defineSolidBridge<Props>(
  "openclaw-chat-details-session",
  (props, host) => {
    // Keep the shared observation at the native host across keyed detail replacements.
    const context = useOptionalApplication();
    const gateway = context ? projectGateway(context.gateway) : undefined;
    const localProcesses = context
      ? useSessionPanel(
          host,
          () => ({
            sessionKey: host.props?.sessionKey ?? "",
            agentId: host.props?.currentAgentId ?? "main",
            presented:
              !host.processes &&
              (host.observing ?? host.presented) &&
              Boolean(host.props?.onOpenProcesses),
          }),
          ProcessesPanelData,
          () => undefined,
        )
      : () => undefined;
    const processes = () => (props.processes ? props.processes() : localProcesses());
    const Background = (backgroundProps: Parameters<typeof ChatDetailsBackground>[0]) =>
      ChatDetailsBackground(backgroundProps, processes);
    const readIdentity = () =>
      JSON.stringify([
        props.props?.sessionKey,
        props.props?.currentAgentId,
        props.props?.selectedSession?.sessionId,
      ]);
    const identity = createMemo(readIdentity);
    createScrollPosition(() => {
      const owner = processes();
      return {
        retain: props.scrollport
          ? {
              identity: [identity()],
              target: props.scrollport,
              presented: props.presented,
              ready: isProcessesPresentationReady(owner, gateway?.read().snapshot),
            }
          : undefined,
      };
    });
    return (
      <Show when={identity()} keyed>
        {(sessionIdentity) => {
          const [pullRequestsOpen, setPullRequestsOpen] = createSignal(true);
          const [sectionChoices, setSectionChoices] = createStore<
            Partial<Record<ChatDetailsDesktopSectionId, boolean>>
          >({ ...getSessionCacheValue(sectionChoicesBySession, sessionIdentity) });
          const desktopPresentation = () =>
            props.desktop ? props.props?.desktopPresentation : undefined;
          const sectionExpanded = (section: ChatDetailsDesktopSectionId) =>
            props.props?.desktopDisclosures?.expanded[section] ??
            sectionChoices[section] ??
            ((section === "people" && Boolean(countedPeople())) ||
              section === "environment" ||
              section === "subagents" ||
              section === "automations" ||
              section === "processes");
          const changeSection = (section: ChatDetailsDesktopSectionId, expanded: boolean) => {
            if (!host.isConnected || !props.presented || sectionExpanded(section) === expanded) {
              return;
            }
            setSectionChoices((choices) => {
              choices[section] = expanded;
            });
            setSessionCacheValue(sectionChoicesBySession, sessionIdentity, {
              ...getSessionCacheValue(sectionChoicesBySession, sessionIdentity),
              [section]: expanded,
            });
            props.props?.desktopDisclosures?.onExpandedChange(section, expanded);
          };
          const changeSubagentsExpanded = (expanded: boolean) =>
            changeSection("subagents", expanded);
          const desktopSubagentsPresentation = createMemo(
            () => {
              const presentation = desktopPresentation();
              return presentation
                ? {
                    expanded: sectionExpanded("subagents"),
                    onExpandedChange: changeSubagentsExpanded,
                    workingLabel: presentation.subagentsWorkingLabel,
                  }
                : undefined;
            },
            {
              equals: (before, after) =>
                before?.expanded === after?.expanded &&
                before?.workingLabel === after?.workingLabel,
            },
          );
          const requestsExpanded = () =>
            (props.desktop
              ? props.props?.desktopDisclosures?.expanded["pull-requests"]
              : undefined) ?? pullRequestsOpen();
          const active = () => props.presented;
          const session = createMemo(() => resolveDetailsSession(props.props));
          const creatorName = () => session()?.createdActor?.label || session()?.createdActor?.id;
          const owner = () => session()?.owner?.actor;
          const OwnerAttribution = () => (
            <div class="chat-details__person">
              <span>{t("chat.sessionDetails.owner")}</span>
              <span ref={createTextOverflow(() => owner()?.label || owner()?.id || owner()?.type)}>
                {owner()?.label || owner()?.id || owner()?.type}
              </span>
            </div>
          );
          const participants = () =>
            session()?.expandedParticipants ?? session()?.participants ?? [];
          const sharing = () => currentDetailsSharing(props.props)?.result;
          const people = () => projectSessionPeople({ participants: participants() }, sharing());
          const count = () =>
            (session()?.participantCount ?? participants().length) +
            people().length -
            participants().length;
          const partialPeople = () => (session()?.participantCount ?? 0) > participants().length;
          const desktopPeople = createMemo(() => projectSessionPeople(session(), sharing()));
          const countRequest = createMemo(
            () => {
              const snapshot = gateway?.read().snapshot;
              const row = session();
              if (
                !desktopPresentation() ||
                !active() ||
                snapshot?.phase !== "connected" ||
                !snapshot.client ||
                !snapshot.selfUser?.identity ||
                !row?.sessionId ||
                desktopPeople().filter((person) => person.identity.type === "profile").length < 2
              ) {
                return undefined;
              }
              return {
                client: snapshot.client,
                key: row.key,
                agentId: props.props?.currentAgentId,
                sessionId: row.sessionId,
                run: row.lastRunId,
                total: row.participantCount,
                updated: row.updatedAt,
              };
            },
            {
              equals: (a, b) =>
                a?.client === b?.client &&
                a?.key === b?.key &&
                a?.agentId === b?.agentId &&
                a?.sessionId === b?.sessionId &&
                a?.run === b?.run &&
                a?.total === b?.total &&
                a?.updated === b?.updated,
            },
          );
          const messageCounts = createMemo(async () => {
            const request = countRequest();
            if (!request || !context) {
              return undefined;
            }
            const { key, agentId, client, sessionId } = request;
            const result = await context.sessions
              .describe({ key, agentId }, { client, refresh: true })
              .catch(() => undefined);
            return result?.session?.sessionId === sessionId && result.participantMessageCounts
              ? new Map(Object.entries(result.participantMessageCounts))
              : undefined;
          });
          const countedPeople = createMemo(() => {
            const counts = messageCounts();
            if (!counts) {
              return undefined;
            }
            const senders = desktopPeople().filter(
              (person) => person.identity.type === "profile" && counts.has(person.identity.id),
            );
            return senders.length >= 2
              ? senders.toSorted((a, b) => counts.get(b.identity.id)! - counts.get(a.identity.id)!)
              : undefined;
          });
          const otherPeople = createMemo(() => {
            const senders = countedPeople();
            return senders ? desktopPeople().filter((person) => !senders.includes(person)) : [];
          });
          const outputs = createMemo<ChatDetailsOutputs | null>(() => {
            const snapshot = props.props?.outputs;
            if (!snapshot) {
              return null;
            }
            const navigationIdentity = readIdentity();
            const current = () =>
              host.isConnected && props.presented && props.props?.outputs === snapshot;
            return {
              ...snapshot,
              onOpenArtifact: (id) => {
                if (current()) {
                  snapshot.onOpenArtifact(id);
                }
              },
              onViewAll: () => {
                // Native props can advance before the visible Outputs row settles.
                if (host.isConnected && props.presented && readIdentity() === navigationIdentity) {
                  props.props?.outputs?.onViewAll();
                }
              },
              onRetryArtifacts: snapshot.onRetryArtifacts
                ? () => {
                    if (current()) {
                      snapshot.onRetryArtifacts?.();
                    }
                  }
                : undefined,
              onRetryDashboard: snapshot.onRetryDashboard
                ? () => {
                    if (current()) {
                      snapshot.onRetryDashboard?.();
                    }
                  }
                : undefined,
              dashboard: snapshot.dashboard
                ? {
                    title: snapshot.dashboard.title,
                    onOpen: () => {
                      if (current()) {
                        snapshot.dashboard?.onOpen();
                      }
                    },
                  }
                : snapshot.dashboard,
            };
          });
          const pullRequests = createMemo<ChatPullRequestsProps | null>(() => {
            const snapshot = props.props;
            if (!snapshot) {
              return null;
            }
            const current = () => host.isConnected && props.presented && props.props === snapshot;
            return {
              ...detailsEnvironmentWorkInput(snapshot),
              gateway: snapshot.pullRequestsGateway,
              sessionId: snapshot.pullRequestsSessionId,
              sessionKey: scopedSessionArtifactKey(
                snapshot.sessionKey,
                snapshot.currentAgentId ?? undefined,
              ),
              presented: active() && requestsExpanded(),
              dismissed: props.dismissed,
              status: snapshot.pullRequestsStatus ?? "ready",
              onDismiss: (pullRequest) => {
                if (current()) {
                  snapshot.onDismissPullRequest?.(pullRequest);
                }
              },
              onDismissBranch: snapshot.onDismissPullRequestsBranch
                ? (branch) => {
                    if (current()) {
                      snapshot.onDismissPullRequestsBranch?.(branch);
                    }
                  }
                : undefined,
              onOpenSessionDiff: snapshot.onOpenSessionDiff
                ? () => {
                    if (current()) {
                      snapshot.onOpenSessionDiff?.();
                    }
                  }
                : undefined,

              compact: true,
            };
          });
          const publishedRequests = () =>
            props.props?.displayPullRequests ?? props.props?.pullRequests ?? [];
          const outputsCount = () => {
            const data = outputs();
            return data ? getChatOutputsCount(data) : null;
          };
          const displayedCount = () => outputsCount() ?? props.props?.cachedDetails?.outputs;
          const receipt = createMemo(() => {
            const selected = props.props?.sessionFactsReady ? session() : undefined;
            const facts = selected && {
              createdActor: selected.createdActor,
              participantCount: selected.participantCount,
            };
            return props.props?.onDetailsSnapshot && (facts || outputsCount() !== null)
              ? {
                  patch: {
                    ...(outputsCount() !== null ? { outputs: outputsCount()! } : {}),
                    ...(facts ? { session: facts } : {}),
                  },
                  write: props.props.onDetailsSnapshot,
                }
              : undefined;
          });
          return (
            <Show when={props.props}>
              <section
                class="chat-details-session"
                data-details-desktop={props.desktop ? "" : undefined}
              >
                <Show when={receipt()} keyed>
                  {(value) => {
                    onSettled(() => value.write(value.patch));
                    return null;
                  }}
                </Show>
                <Show
                  when={desktopPresentation()}
                  fallback={
                    <>
                      <div class="chat-details__people">
                        {creatorName() && (
                          <div class="chat-details__creator">
                            <span>{t("chat.sessionDetails.createdBy")}</span>
                            <span ref={createTextOverflow(creatorName)} title={creatorName()}>
                              {creatorName()}
                            </span>
                          </div>
                        )}
                      </div>
                      <Show when={count() > 0}>
                        <div class="chat-details__meta-actions">
                          <details class="chat-details__participants">
                            <summary>
                              <Icon name="users" />
                              <span>
                                {t("chat.sessionDetails.participants", {
                                  count: String(count()),
                                })}
                              </span>
                              <Icon name="chevronDown" />
                            </summary>
                            {owner() && <OwnerAttribution />}
                            <For each={people()}>
                              {(person) => (
                                <div class="chat-details__person">
                                  <ChatAuthorAvatar
                                    sender={{
                                      id: person.identity.id,
                                      name: person.label || person.identity.id,
                                      identity: person.identity,
                                      profileAvatarUrl: person.avatarUrl,
                                    }}
                                  />
                                  <span
                                    ref={createTextOverflow(
                                      () => person.label || person.identity.id,
                                    )}
                                    title={person.label || person.identity.id}
                                  >
                                    {person.label || person.identity.id}
                                  </span>
                                </div>
                              )}
                            </For>
                            {count() > people().length && (
                              <div class="chat-details__muted">
                                {t("chat.sessionDetails.moreParticipants", {
                                  count: String(count() - people().length),
                                })}
                              </div>
                            )}
                          </details>
                        </div>
                      </Show>
                      <ChatDetailsEnvironment
                        {...props.props?.environment}
                        details={props.props!}
                        presented={active()}
                        work={pullRequests() ?? undefined}
                      />
                    </>
                  }
                >
                  {(presentation) => (
                    <>
                      <ChatDetailsEnvironment
                        {...props.props?.environment}
                        work={pullRequests() ?? undefined}
                        details={props.props!}
                        presented={active()}
                        observing={props.observing}
                        onRequestUncommitted={
                          props.environmentObserved
                            ? undefined
                            : props.props?.environment?.onRequestUncommitted
                        }
                        expanded={sectionExpanded("environment")}
                        onExpandedChange={(expanded) => changeSection("environment", expanded)}
                      />
                      <ChatLazyBoundary>
                        <Show
                          when={
                            desktopDetailsPeopleState(
                              props.props,
                              gateway?.read().snapshot.selfUser,
                              session(),
                              desktopPeople(),
                            ) === "shown"
                          }
                        >
                          <ChatDetailsDesktopSection
                            section="people"
                            title={
                              countedPeople()
                                ? t(
                                    partialPeople()
                                      ? "chat.sessionDetails.partialParticipantHeading"
                                      : "chat.sessionDetails.participantHeading",
                                    {
                                      count: String(countedPeople()!.length),
                                    },
                                  )
                                : presentation().peopleLabel
                            }
                            expanded={sectionExpanded("people")}
                            presented={active()}
                            onExpandedChange={(expanded) => changeSection("people", expanded)}
                            metadata={
                              <Show when={desktopPeople().length > 0}>
                                <ChatDetailsPeopleSummary
                                  people={countedPeople() ?? desktopPeople()}
                                  countInTitle={Boolean(countedPeople())}
                                  partial={partialPeople()}
                                  expanded={sectionExpanded("people")}
                                />
                              </Show>
                            }
                          >
                            <ChatLazyBoundary>
                              <ChatDetailsPeople
                                people={countedPeople() ?? desktopPeople()}
                                messageCounts={countedPeople() ? messageCounts() : undefined}
                                ownerIdentity={countedPeople() ? undefined : owner()?.identity}
                                personActivity={props.props?.personActivity}
                              />
                            </ChatLazyBoundary>
                            <Show when={otherPeople().length}>
                              <div class="chat-details__muted">{presentation().peopleLabel}</div>
                              <ChatLazyBoundary>
                                <ChatDetailsPeople
                                  people={otherPeople()}
                                  personActivity={props.props?.personActivity}
                                />
                              </ChatLazyBoundary>
                            </Show>
                            <Show when={count() > people().length}>
                              <div class="chat-details__muted">
                                {t("chat.sessionDetails.moreParticipants", {
                                  count: String(count() - people().length),
                                })}
                              </div>
                            </Show>
                            {/* Keep native attribution readable until its display identity is projected. */}
                            <Show when={creatorName() && !session()?.createdActor?.identity}>
                              <div class="chat-details__creator">
                                <span>{t("chat.sessionDetails.createdBy")}</span>
                                <span ref={createTextOverflow(creatorName)} title={creatorName()}>
                                  {creatorName()}
                                </span>
                              </div>
                            </Show>
                            <Show when={!countedPeople() && owner() && !owner()?.identity}>
                              <OwnerAttribution />
                            </Show>
                          </ChatDetailsDesktopSection>
                        </Show>
                      </ChatLazyBoundary>
                    </>
                  )}
                </Show>
                <Show when={!props.desktop}>
                  <Background details={props.props!} presented={active()} />
                </Show>
                <Show when={pullRequests()}>
                  {(requests) => (
                    <Show
                      when={
                        publishedRequests().length > 0 ||
                        requests().publication?.result?.status === "published"
                      }
                    >
                      <div class="chat-details__group chat-details__changes">
                        <Show
                          when={!props.desktop}
                          fallback={
                            <ChatDetailsDesktopSection
                              section="pull-requests"
                              title={t("chat.sessionDetails.pullRequests")}
                              expanded={requestsExpanded()}
                              presented={active()}
                              onExpandedChange={(expanded) => {
                                setPullRequestsOpen(expanded);
                                props.props?.desktopDisclosures?.onExpandedChange(
                                  "pull-requests",
                                  expanded,
                                );
                              }}
                            >
                              <ChatPullRequests
                                {...requests()}
                                pullRequests={publishedRequests()}
                                publishedOnly
                              />
                            </ChatDetailsDesktopSection>
                          }
                        >
                          <details
                            data-details-group="pull-requests"
                            open
                            onToggle={(event) => {
                              if (event.currentTarget.isConnected) {
                                setPullRequestsOpen(event.currentTarget.open);
                              }
                            }}
                          >
                            <summary class="chat-details__caption">
                              {t("chat.sessionDetails.pullRequests")}
                              <span>{publishedRequests().length || null}</span>
                              <Icon name="chevronDown" />
                            </summary>
                            <ChatPullRequests
                              {...requests()}
                              pullRequests={publishedRequests()}
                              publishedOnly
                            />
                          </details>
                        </Show>
                      </div>
                    </Show>
                  )}
                </Show>
                <Show when={!props.desktop}>
                  <DetailsAutomations props={props.props} presented={active()} />
                </Show>
                <Show when={props.desktop}>
                  <Background
                    details={props.props!}
                    presented={active()}
                    desktopSubagents={desktopSubagentsPresentation()}
                    showProcesses={false}
                  />
                  <ChatDetailsProcesses
                    details={props.props!}
                    processes={processes}
                    presented={active()}
                    expanded={sectionExpanded("processes")}
                    onExpandedChange={(expanded) => changeSection("processes", expanded)}
                    onOpen={props.props?.onOpenProcesses}
                  />
                </Show>
                <Show when={desktopPresentation() && outputs()}>
                  {(data) => (
                    <Show when={hasChatDesktopOutputs(data()) || (displayedCount() ?? 0) > 0}>
                      <ChatDetailsDesktopSection
                        section="outputs"
                        title={desktopPresentation()!.outputsLabel}
                        expanded={sectionExpanded("outputs")}
                        presented={active()}
                        onExpandedChange={(expanded) => changeSection("outputs", expanded)}
                        metadata={
                          <Show when={displayedCount() !== undefined}>
                            <span class="chat-details-desktop-section__count">
                              <span
                                class="chat-details-desktop-section__count-separator"
                                aria-hidden="true"
                              >
                                ·
                              </span>
                              {displayedCount()}
                            </span>
                          </Show>
                        }
                      >
                        <ChatLazyBoundary>
                          <ChatOutputsDesktop {...data()} />
                        </ChatLazyBoundary>
                      </ChatDetailsDesktopSection>
                    </Show>
                  )}
                </Show>
              </section>
            </Show>
          );
        }}
      </Show>
    );
  },
  {
    propertyChanged: (host, key) => {
      if (
        key === "props" ||
        key === "presented" ||
        key === "observing" ||
        key === "processes" ||
        key === "desktop"
      ) {
        syncSessionPanelInputs(host);
      }
    },
    properties: {
      props: { default: undefined, attribute: false },
      presented: { default: false, type: Boolean },
      observing: { default: undefined, attribute: false },
      scrollport: { default: undefined, attribute: false },
      processes: { default: undefined, attribute: false },
      environmentObserved: { default: false, type: Boolean },
      dismissed: { default: false, type: Boolean },
      desktop: { default: false, type: Boolean },
    },
  },
);

declare global {
  interface HTMLElementTagNameMap {
    "openclaw-chat-details-session": ChatDetailsSession;
  }
}

type ChatDetailsDesktopCompositionProps = Omit<
  Props,
  "desktop" | "processes" | "environmentObserved"
> & {
  observers?: () => DesktopDetailsObservers | undefined;
  /** The native host keeps ownership of top-layer menus and Undo/focus behavior. */
  progressMenuRef?: (menu: MenuHandle) => void;
  onHideProgress?: () => void;
};

/** Desktop entry point: one scroll body and the native Progress owner after Outputs. */
export function ChatDetailsDesktopComposition(props: ChatDetailsDesktopCompositionProps) {
  const processes = () => props.observers?.()?.processes();
  const inventory = () => props.observers?.()?.automations;
  return (
    <>
      <Show
        when={props.props?.sessionFactsReady === false && !props.props.cachedDetails?.environment}
      >
        <ChatDetailsDesktopLoading />
      </Show>
      <ChatDetailsSession
        props={props.props}
        presented={props.presented}
        observing={props.observing}
        dismissed={props.dismissed}
        scrollport={props.scrollport}
        processes={props.observers ? processes : undefined}
        environmentObserved={Boolean(props.observers)}
        desktop
      />
      <Show when={props.props?.progressCard}>
        <ChatDetailsProgress
          desktop
          props={props.props}
          presented={props.presented}
          menuRef={props.progressMenuRef}
          onHideProgress={props.onHideProgress}
        />
      </Show>
      <Show when={!props.props?.progressCard && props.props?.progressCardError === "access-denied"}>
        <div class="chat-details__muted" role="status">
          {t("sessionProgressCard.widgetAccessDenied")}
        </div>
      </Show>
      {/* Keep the automation slot after Progress while its inventory revalidates. */}
      <Show when={!props.observers || inventory()}>
        <DetailsAutomations
          inventory={inventory()}
          props={props.props}
          presented={props.presented}
          observing={props.observing}
          desktop
        />
      </Show>
    </>
  );
}
