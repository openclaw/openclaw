import { createMemo as createActivityMemo } from "@solidjs/signals";
import { dynamic, type JSX } from "@solidjs/web";
import { createMemo, For, Show } from "solid-js";
import { sessionActivityTimestamp } from "../../../../src/shared/session-activity-timestamp.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import { sessionMachineParts } from "../../components/session-machine.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { SessionOwnerChip } from "../../components/solid/session-owner-chip.tsx";
import { ShimmerLight } from "../../components/solid/shimmer-light.tsx";
import { registerActivityEnglish } from "../../i18n/locales/en-activity.ts";
import { registerSessionOrganizationEnglish } from "../../i18n/locales/en-session-organization.ts";
import { formatRelativeTimestamp } from "../../lib/format.ts";
import { shouldHandleNavigationClick } from "../../lib/navigation-click.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { elementRef } from "../../lib/reactive/element-ref.ts";
import { registerEnglishCatalog, getLocale, t } from "../../lib/reactive/i18n.ts";
import {
  sharedAgentIdentityProjection,
  sharedAgentsProjection,
} from "../../lib/reactive/shared-application-projections.ts";
import { readVisibleTime } from "../../lib/reactive/visible-clock.ts";
import { resolveSessionDisplayName } from "../../lib/session-display.ts";
import { isSessionWorking } from "../../lib/session-run-state.ts";
import {
  isSessionKeyAddressable,
  resolveSessionNavigationAgentId,
  resolveSessionPreferredFace,
  sessionNavigationTarget,
} from "../../lib/sessions/route-navigation.ts";
import "../../styles/sessions.css";
import {
  isUiGlobalScopeConfigured,
  parseAgentSessionKey,
  resolveUiConfiguredMainKey,
  scopedSessionArtifactKey,
} from "../../lib/sessions/session-key.ts";
import {
  isViewerUnread,
  SessionAgentAvatar,
  type SessionFact,
  sessionFacts,
  SessionStateSlot,
} from "../sessions/session-row.tsx";
import { openActivityChat, presentActivityLink } from "./chat-return.ts";
import { ActivitySessionGit } from "./session-activity-git.tsx";
import { ActivitySessionImages } from "./session-activity-images.tsx";
import { isUnresolvedPerson, UnknownPersonAvatar } from "./session-activity-people.tsx";
import { activityRowIdentity, sessionActivityCreator } from "./session-activity.ts";

registerEnglishCatalog(registerActivityEnglish);
registerEnglishCatalog(registerSessionOrganizationEnglish);

function FactList(props: { facts: SessionFact[]; children?: JSX.Element }) {
  return (
    <span class="session-row__facts">
      <For each={props.facts} keyed={(fact) => fact.key}>
        {(fact) => (
          <span class={["session-row__fact", { "session-row__fact--mono": fact().mono }]}>
            <Show when={fact().icon}>{(icon) => <Icon name={icon()} />}</Show>
            {fact().text}
          </span>
        )}
      </For>
      {props.children}
    </span>
  );
}

export function SessionLinkView(props: {
  elementRef?: (key: string) => (element: HTMLDivElement) => void;
  row: GatewaySessionRow;
  onSummaryRetry?: (row: GatewaySessionRow) => void;
  presentationRevision?: number;
  /** The profile's person has this session open right now. */
  viewing?: boolean;
}) {
  const context = useApplication();
  const agentId = createMemo(
    () =>
      parseAgentSessionKey(props.row.key)?.agentId ??
      props.row.agentId ??
      resolveSessionNavigationAgentId(context),
  );
  const sessionHost = createMemo(() => ({
    agentsList: context.agents.state.agentsList,
    hello: context.gateway.snapshot.hello,
  }));
  const face = () => resolveSessionPreferredFace(props.row);
  const addressable = createMemo(() =>
    isSessionKeyAddressable(props.row.key, isUiGlobalScopeConfigured(sessionHost())),
  );
  const target = createMemo(() =>
    addressable()
      ? sessionNavigationTarget({
          face: face(),
          sessionKey: props.row.key,
          fallbackAgentId:
            props.row.key === "global" ? agentId() : resolveSessionNavigationAgentId(context),
          basePath: context.basePath,
          row: props.row,
          mainKey: resolveUiConfiguredMainKey(sessionHost()),
        })
      : null,
  );
  function openSession(origin: Element) {
    const destination = target();
    if (!destination) {
      return;
    }
    if (face() === "chat") {
      openActivityChat(context, activityRowIdentity(props.row), origin, destination.options);
    } else {
      context.navigate("dashboard", destination.options);
    }
  }
  const SessionLink = dynamic(() => (target() ? "a" : "span"));
  const agents = sharedAgentsProjection(context.agents);
  const agentIdentity = sharedAgentIdentityProjection(context.agentIdentity);
  const creator = createMemo(() => sessionActivityCreator(props.row));
  const agentIdentityById = createMemo(() => {
    const identity = agentIdentity.read().get(agentId());
    return identity ? { [agentId()]: identity } : {};
  });
  const rowFacts = createMemo(() => {
    getLocale();
    return sessionFacts(props.row);
  });
  // Branch and pull request chips carry the diff; the row's branch only fills in for them.
  const branch = () => rowFacts().find((fact) => fact.key === "branch")?.text;
  const facts = createMemo((): SessionFact[] => {
    const placement = props.row.placement;
    const worker =
      placement &&
      placement.state !== "local" &&
      placement.state !== "requested" &&
      placement.state !== "reclaimed"
        ? placement
        : undefined;
    const others = rowFacts().filter((fact) => fact.key !== "branch");
    if (!worker) {
      return others;
    }
    const environment = {
      key: "environment",
      text:
        [worker.providerId, worker.profileId].filter(Boolean).join(" · ") ||
        t("sessionsView.cloudWorkerPlacement", { state: worker.state }),
      icon: "globe" as const,
    };
    const machine = sessionMachineParts(worker.machine).filter(Boolean).join(" · ");
    const host = others.some((fact) => fact.key === "host");
    return [
      ...others.filter((fact) => fact.key === "group"),
      environment,
      ...(machine && !host ? [{ key: "machine", text: machine, icon: "server" as const }] : []),
      ...others.filter((fact) => fact.key !== "group"),
    ];
  });
  const unread = createMemo(() =>
    isViewerUnread(props.row, context.gateway.snapshot.selfUser?.id ?? null),
  );
  const relativeTime = () => {
    void props.presentationRevision;
    getLocale();
    readVisibleTime(60_000);
    const activityAt = sessionActivityTimestamp(props.row);
    return activityAt > 0 ? formatRelativeTimestamp(activityAt, { suffix: false }) : "";
  };
  const headline = createMemo(() => {
    const { hasActiveRun, activeRunIds, observerDigest } = props.row;
    return hasActiveRun === true &&
      observerDigest?.runId &&
      activeRunIds?.includes(observerDigest.runId)
      ? observerDigest.headline.trim()
      : "";
  });
  const summary = () => props.row.activitySummary;
  const state = () =>
    summary()?.state === "current" && !summary()?.text
      ? "missing"
      : (summary()?.state ?? "missing");
  const updating = () => state() === "updating";
  const canRetry = () =>
    props.onSummaryRetry &&
    summary()?.canEnsure === true &&
    (state() === "unavailable" || state() === "stale");
  const feedback = () => {
    switch (state()) {
      case "updating":
        return summary()?.text ? "" : t("activityFeed.recapUpdating");
      case "stale":
        return t(summary()?.text ? "activityFeed.recapStale" : "activityFeed.recapMissing");
      case "unavailable": {
        const row = props.row;
        const failed = row.status === "failed" || row.status === "timeout" || row.lastRunError;
        if (summary()?.text || row.hasMessages === false || (failed && !row.suppressErrorNotice)) {
          return "";
        }
        return row.lastAssistantMessage?.text ?? "";
      }
      case "missing":
        return t("activityFeed.recapMissing");
      default:
        return "";
    }
  };
  const title = createActivityMemo(() => {
    const updatedAt = summary()?.updatedAt;
    return updatedAt
      ? t("activityFeed.recapUpdated", {
          time: formatRelativeTimestamp(updatedAt, { fallback: "" }),
        })
      : undefined;
  });
  return (
    <div
      ref={[props.elementRef?.(activityRowIdentity(props.row))]}
      class={[
        "activity-feed__session-row",
        {
          "activity-feed__session-row--link": Boolean(target()),
          "activity-feed__session-row--running":
            props.row.status !== "queued" && isSessionWorking(props.row),
          "session-row--unread": unread(),
        },
      ]}
      onClick={(event: MouseEvent) => {
        const destination = target();
        const origin = event.target instanceof Element ? event.target : null;
        if (
          !destination ||
          origin?.closest("a, button") ||
          !document.getSelection()?.isCollapsed ||
          !shouldHandleNavigationClick(event)
        ) {
          return;
        }
        if (origin) {
          openSession(origin);
        }
      }}
    >
      <div class="activity-feed__session" data-activity-session={props.row.key}>
        <span
          class={[
            "activity-feed__lead",
            "session-row__lead",
            { "session-row__lead--creator": creator() !== null },
          ]}
        >
          <Show when={creator()}>
            {(actor) => (
              <Show
                when={
                  actor().avatarUrl?.trim() ||
                  !isUnresolvedPerson({ id: actor().id, name: actor().label })
                }
                fallback={<UnknownPersonAvatar />}
              >
                <SessionOwnerChip owner={actor()} attribution="created" />
              </Show>
            )}
          </Show>
          <SessionAgentAvatar
            agentId={agentId()}
            agents={agents.read().agentsList?.agents ?? []}
            agentIdentityById={agentIdentityById()}
          />
        </span>
        <span class="activity-feed__session-main">
          <SessionLink
            class="session-row__title activity-feed__session-title"
            ref={[
              elementRef((link: HTMLElement) =>
                presentActivityLink(context, activityRowIdentity(props.row), link),
              ),
            ]}
            href={target()?.href ?? undefined}
            onClick={(event: MouseEvent) => {
              const destination = target();
              if (
                destination &&
                event.currentTarget instanceof Element &&
                shouldHandleNavigationClick(event)
              ) {
                event.preventDefault();
                openSession(event.currentTarget);
              }
            }}
          >
            {resolveSessionDisplayName(props.row.key, props.row)}
          </SessionLink>
          <span class="activity-feed__session-meta">
            <FactList facts={facts().filter((fact) => fact.key === "group")} />
            <ActivitySessionGit
              context={context}
              sessionKey={scopedSessionArtifactKey(props.row.key, agentId())}
              agentId={agentId()}
              fallbackBranch={branch()}
            />
            <FactList facts={facts().filter((fact) => fact.key !== "group")}>
              <Show when={props.viewing}>
                <span class="session-row__fact activity-feed__session-viewing">
                  <Icon name="eye" />
                  {t("activity.profile.viewing")}
                </span>
              </Show>
            </FactList>
          </span>
        </span>
        <span class="session-row__end activity-feed__session-end">
          <SessionStateSlot row={props.row} unread={unread()} idle={relativeTime()} showQueued />
        </span>
      </div>
      <div
        class="activity-feed__recap"
        data-activity-recap={props.row.key}
        data-state={state()}
        role="group"
        aria-busy={updating() ? "true" : "false"}
        aria-label={t("activityFeed.recap")}
        title={title()}
      >
        <Show
          when={headline()}
          fallback={
            <>
              {summary()?.text ? (
                <p class={["activity-feed__recap-text", { "text-shimmer": updating() }]}>
                  {summary()?.text}
                  <ShimmerLight active={updating()} text={summary()?.text} />
                </p>
              ) : undefined}
              {updating() && summary()?.text ? (
                <span class="sr-only" role="status">
                  {t("activityFeed.recapUpdating")}
                </span>
              ) : undefined}
              {feedback() || canRetry() ? (
                <div class="activity-feed__note">
                  {feedback() ? (
                    <span role={updating() ? "status" : undefined}>{feedback()}</span>
                  ) : undefined}
                  {canRetry() ? (
                    <button
                      class="activity-feed__note-action"
                      onClick={() => props.onSummaryRetry?.(props.row)}
                    >
                      {t("activityFeed.recapRetry")}
                    </button>
                  ) : undefined}
                </div>
              ) : undefined}
            </>
          }
        >
          <p
            class="activity-feed__recap-text activity-feed__session-headline"
            data-health={props.row.observerDigest?.health ?? undefined}
          >
            {headline()}
          </p>
        </Show>
      </div>
      <Show when={props.row.sessionId ?? props.row.key} keyed>
        <ActivitySessionImages
          context={context}
          sessionKey={props.row.key}
          agentId={props.row.agentId ?? undefined}
        />
      </Show>
    </div>
  );
}
