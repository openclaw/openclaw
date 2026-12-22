import type { SessionObserverDigest } from "../../../packages/gateway-protocol/src/schema/sessions.js";
import { isCriticalObserverHealth, pickFreshestObserverDigest } from "../lib/observer-digest.ts";
import type { CatalogBackingSessionDisplay } from "./app-sidebar-session-catalogs.ts";
import type { SidebarNarration } from "./app-sidebar-session-narration.ts";
import type { SidebarRecentSession, SidebarToolActivity } from "./app-sidebar-session-types.ts";
import { sessionAttentionSubtitle } from "./session-attention-presentation.ts";

type SidebarSessionSubtitle = {
  subtitle: string | undefined;
  narration: string | undefined;
  toolName?: string;
};

export function resolveSidebarSessionRowSubtitle(
  host: Parameters<typeof sidebarSessionRowSubtitleParams>[0],
  session: SidebarRecentSession,
  display?: CatalogBackingSessionDisplay,
) {
  const params = sidebarSessionRowSubtitleParams(host, session, display);
  return params
    ? host.sessionProjection.resolveSubtitle(params)
    : { subtitle: undefined, narration: undefined };
}

export function sidebarSessionRowSubtitleParams(
  host: {
    readonly sidebarAgentsMode?: "chip" | "roster";
    readonly sessionsShowPreview: boolean;
    readonly narration: Pick<SidebarNarration, "read"> | null;
    readonly sidebarLiveActivity: boolean;
    readonly sessionProjection: { resolveSubtitle: typeof resolveSidebarSessionSubtitle };
  },
  session: SidebarRecentSession,
  display?: CatalogBackingSessionDisplay,
) {
  const { sessionsShowPreview: showPreview, sidebarLiveActivity, sidebarAgentsMode } = host;
  if (sidebarAgentsMode !== "roster" && !showPreview) {
    return null;
  }
  const activity = host.narration?.read();
  const toolActivity =
    sidebarAgentsMode !== "roster" && session.hasActiveRun && sidebarLiveActivity
      ? activity?.tools.get(session.key)
      : undefined;
  return {
    session,
    hasDisplay: display !== undefined,
    sidebarLiveActivity,
    showPreview,
    narrationLine: activity?.lines.get(session.key),
    toolActivity,
    observerDigest: activity?.observerDigests.get(session.key) ?? null,
  };
}

export function resolveSidebarSessionSubtitle(params: {
  session: SidebarRecentSession;
  hasDisplay: boolean;
  sidebarLiveActivity: boolean;
  showPreview: boolean;
  narrationLine: string | undefined;
  toolActivity?: SidebarToolActivity;
  observerDigest?: Pick<
    SessionObserverDigest,
    "agentId" | "runId" | "headline" | "health" | "updatedAt" | "revision"
  > | null;
}): SidebarSessionSubtitle {
  const { session } = params;
  if (
    session.attention.kind === "question" ||
    session.attention.kind === "approval" ||
    session.attention.kind === "error"
  ) {
    return { subtitle: undefined, narration: undefined };
  }
  const attention = sessionAttentionSubtitle(session.attention);
  const running = session.hasActiveRun;
  const activeRunIds = session.activeRunIds ?? [];
  const digestMatchesActiveRun = (
    digest: typeof params.observerDigest,
  ): digest is NonNullable<typeof digest> =>
    Boolean(digest?.runId && activeRunIds.includes(digest.runId));
  const liveCandidate = digestMatchesActiveRun(params.observerDigest)
    ? params.observerDigest
    : undefined;
  const rowCandidate = digestMatchesActiveRun(session.observerDigest)
    ? session.observerDigest
    : undefined;
  const projectedDigest = running
    ? pickFreshestObserverDigest(liveCandidate, rowCandidate)
    : pickFreshestObserverDigest(params.observerDigest, session.observerDigest);
  const finalDigestUnread = Boolean(
    projectedDigest &&
    (projectedDigest.health === "done" || projectedDigest.health === "failed") &&
    (session.lastReadAt ?? 0) < projectedDigest.updatedAt,
  );
  const observer = running || finalDigestUnread ? projectedDigest?.headline : undefined;
  if (!params.showPreview) {
    const critical = isCriticalObserverHealth(projectedDigest?.health) ? observer : undefined;
    return { subtitle: attention ?? critical, narration: undefined };
  }
  const agentStatus = session.agentStatusNote || undefined;
  if (
    running &&
    params.sidebarLiveActivity &&
    params.toolActivity?.text &&
    !attention &&
    !agentStatus &&
    !isCriticalObserverHealth(projectedDigest?.health)
  ) {
    const { name, text } = params.toolActivity;
    return { subtitle: text, narration: undefined, toolName: name };
  }
  const narration =
    attention || agentStatus || observer || !params.sidebarLiveActivity || !running
      ? undefined
      : params.narrationLine;
  const workSubtitle =
    !params.hasDisplay &&
    session.subtitle &&
    session.workSession &&
    session.subtitle !== session.label
      ? session.subtitle
      : undefined;
  const finalReply =
    !running && !params.hasDisplay ? session.lastMessagePreview?.trim() || undefined : undefined;
  const subtitle = attention ?? agentStatus ?? observer ?? narration ?? finalReply ?? workSubtitle;
  return { subtitle, narration };
}
