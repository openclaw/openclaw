import { SESSION_AGENT_ATTENTION_ICON_IDS } from "../../../packages/gateway-protocol/src/session-agent-status.js";
import { isIncognitoSessionKey } from "../../../src/shared/incognito-session-key.js";
import { SIDEBAR_NAVIGATION_VIEWS } from "../app-navigation.ts";
import {
  normalizeSessionSectionOrder,
  type SidebarSessionSection,
} from "../lib/sessions/grouping.ts";
import { bootRosterSchema } from "../lib/sessions/session-boot-roster-schema.ts";
import * as json from "../lib/snapshot-json.ts";
import { resolveChatSnapshotSessionKey } from "../pages/chat/session-snapshot-key.ts";
import {
  loadStoredSidebarSessionSortMode,
  sidebarSessionPagination,
  createSidebarSessionRowsComparator,
} from "./sidebar-session-sort.ts";

const text = json.text;
const optionalText = json.optional(text);
const optionalNumber = json.optional(json.number);
const optionalBoolean = json.optional(json.boolean);
const optionalNullableText = json.optional(json.nullable(text));
const identity = json.object({ type: json.literal("profile"), id: text });
const userFields = {
  id: text,
  name: optionalText,
  email: optionalText,
  avatarUrl: optionalText,
  identity: json.optional(identity),
};
const user = json.object(userFields);
const sessionKey = json.refine(text, (key) => !isIncognitoSessionKey(key));
const attention = json.enumeration([
  "none",
  "error",
  "question",
  "approval",
  ...SESSION_AGENT_ATTENTION_ICON_IDS,
]);
const childrenState = {
  attention: json.optional(attention),
  runningChildCount: optionalNumber,
  queuedChildCount: optionalNumber,
  unreadChildCount: optionalNumber,
};
const state = json.object({
  pinnable: json.optional(json.literal(false)),
  childCount: optionalNumber,
  unread: optionalBoolean,
  isRunVisuallyActive: optionalBoolean,
  hasAutomation: optionalBoolean,
  status: json.optional(
    json.enumeration(["queued", "running", "done", "failed", "interrupted", "killed", "timeout"]),
  ),
  ...childrenState,
  ownAttention: json.optional(attention),
  subagentSummary: json.optional(json.object(childrenState)),
  workSession: optionalBoolean,
  workspaceKind: json.optional(json.enumeration(["worktree", "checkout"])),
  pullRequest: json.optional(
    json.object({
      numbers: json.array(json.number, 20),
      state: json.enumeration(["open", "draft", "merged", "closed"]),
    }),
  ),
  pullRequestCount: optionalNumber,
  hasApproval: optionalBoolean,
});
const sessionFields = {
  key: sessionKey,
  label: text,
  agentId: optionalText,
  subtitle: optionalText,
  snapshotSubtitle: json.optional(
    json.object({ subtitle: optionalText, narration: optionalText, toolName: optionalText }),
  ),
  childrenDisplayMode: json.optional(
    json.enumeration(["collapsed-by-user", "expanded", "expanded-by-user", "expanded-fully"]),
  ),
  childLoadParentKeys: json.optional(json.array(sessionKey)),
  icon: optionalText,
  color: optionalText,
  pinned: json.boolean,
  archived: optionalBoolean,
  snoozedUntil: optionalNumber,
  isChild: json.boolean,
  category: optionalText,
  boardFace: json.optional(json.enumeration(["chat", "dashboard"])),
  incognito: json.optional(json.literal(false)),
  state: json.optional(state),
};
export type SidebarSnapshotSession = json.SnapshotObject<typeof sessionFields> & {
  children: SidebarSnapshotSession[];
};
const session: json.SnapshotReader<SidebarSnapshotSession> = json.refine(
  json.object({
    ...sessionFields,
    children: json.lazy(() => json.array(session)),
  }),
  (row) => row.children.length === 0 || row.childLoadParentKeys !== undefined,
);
const sectionId = json.checked(
  (value): value is SidebarSessionSection<unknown>["id"] | "work" =>
    typeof value === "string" &&
    /^(agent:|category:|person:|project:|catalog:|pinned$|ungrouped$|groups$|work$)/.test(value),
);
const sidebarSnapshotSchema = json.object({
  routingDefaults: json.object({
    mainKey: text,
    scope: json.enumeration(["per-sender", "global"]),
  }),
  roster: json.nullable(bootRosterSchema),
  mode: json.enumeration(["chip", "roster"]),
  grouping: json.optional(json.enumeration(["none", "category", "person", "project"])),
  navigationView: json.enumeration(SIDEBAR_NAVIGATION_VIEWS),
  pinnedSessions: json.array(session),
  ownerScopedPinKeys: json.optional(json.array(sessionKey)),
  entries: json.array(
    json.refine(
      text,
      (entry) =>
        !entry.startsWith("session:") || !isIncognitoSessionKey(entry.slice("session:".length)),
    ),
  ),
  issuesCount: optionalNumber,
  sections: json.array(
    json.object({
      id: sectionId,
      category: optionalText,
      personOwner: json.optional(
        json.object({
          type: json.enumeration(["human", "agent", "system"]),
          id: text,
          label: optionalText,
          identity: json.optional(identity),
        }),
      ),
      project: json.optional(json.object({ name: text, path: text })),
      groups: optionalBoolean,
      rows: json.array(session),
      totalRowCount: json.number,
      visibleRowCount: json.number,
      visibleLimit: json.number,
      collapsedVisibleRowCount: json.number,
      renderHeader: json.boolean,
    }),
  ),
  cards: json.array(
    json.object({
      id: text,
      name: text,
      mainKey: text,
      avatar: optionalNullableText,
      textAvatar: optionalNullableText,
      role: optionalText,
      model: optionalText,
    }),
  ),
  collapsedAgentIds: json.array(text),
  collapsedSections: json.array(text),
  plugins: json.array(
    json.object({
      key: text,
      pluginId: text,
      id: text,
      label: text,
      icon: optionalText,
      href: json.optional(
        json.refine(text, (href) => {
          const url = URL.parse(href, "https://sidebar.invalid");
          return url !== null && !href.startsWith("//") && href === url.pathname + url.search;
        }),
      ),
      parentKey: optionalText,
      placement: optionalText,
      path: optionalText,
      slug: optionalText,
    }),
  ),
  onlineUsers: json.array(
    json.object({
      ...userFields,
      watchedSessions: json.array(text, 0),
      entries: json.optional(
        json.array(json.object({ ts: json.number, lastActivityAt: optionalNumber }), 1),
      ),
    }),
  ),
  onlineCounts: json.array(
    json.pair(text, json.object({ open: json.number, running: json.number })),
  ),
  peopleSortMode: json.enumeration(["presence", "running", "open", "name"]),
  peopleStatusFilter: json.enumeration(["all", "running"]),
  peoplePresenceFilter: json.defaulted(
    json.enumeration(["online", "all"]),
    (): "online" => "online",
  ),
  offlineUsers: json.defaulted(
    json.array(
      json.object({
        ...userFields,
        watchedSessions: json.array(text, 0),
        entries: json.array(json.never, 0),
      }),
    ),
    () => [],
  ),
  ownerId: json.nullable(text),
  involvingMe: json.boolean,
  windowKeys: json.array(sessionKey),
  rowFloor: json.number,
  footer: json.nullable(user),
  brand: json.object({
    name: text,
    agentId: optionalText,
    textAvatar: optionalNullableText,
    avatar: json.nullable(text),
    icon: text,
    iconUrl: optionalText,
    environment: json.nullable(text),
  }),
});
type StoredSidebar = json.SnapshotValue<typeof sidebarSnapshotSchema>;
type SnapshotSection = StoredSidebar["sections"][number] & {
  id: SidebarSessionSection<unknown>["id"];
};
export type SidebarSnapshotModel = Omit<StoredSidebar, "sections"> & {
  sections: SnapshotSection[];
};

export function parseSidebarSnapshot(value: unknown): SidebarSnapshotModel | null {
  const model = json.parseSnapshot(sidebarSnapshotSchema, value);
  if (
    model?.ownerId &&
    !model.ownerScopedPinKeys &&
    model.entries.some((entry) => entry.startsWith("session:"))
  ) {
    return null;
  }
  if (model?.plugins.some((tab) => !tab.href && tab.key !== `${tab.pluginId}/${tab.id}`)) {
    return null;
  }
  if (!model) {
    return null;
  }
  const sections = model.sections.filter(
    (section): section is SnapshotSection => section.id !== "work",
  );
  const work = model.sections.find(({ id }) => id === "work");
  if (!work) {
    return { ...model, sections };
  }
  const other = sections.find(({ id }) => id === "ungrouped");
  const rows: SidebarSnapshotSession[] = [];
  const chats = other?.rows ?? [];
  const roster = model.roster;
  let index = 0;
  if (roster && chats.length) {
    const sessions = new Map(roster.result.sessions.map((row) => [row.key, row]));
    const compare = createSidebarSessionRowsComparator(() => ({
      sortMode: loadStoredSidebarSessionSortMode(),
      owners: [],
      createdOrder: new Map(roster.result.sessions.map((row, i) => [row.key, i])),
    }));
    for (const row of work.rows) {
      const right = sessions.get(row.key);
      while (index < chats.length) {
        const chat = chats[index]!;
        const left = sessions.get(chat.key);
        if (right && left && compare(right, left) < 0) {
          break;
        }
        rows.push(chat);
        index++;
      }
      rows.push(row);
    }
    rows.push(...chats.slice(index));
  } else {
    rows.push(...chats, ...work.rows);
  }
  const renderHeader =
    model.entries.some((entry) => entry.startsWith("session:")) ||
    sections.some((section) => section !== other && section.renderHeader);
  const collapsedSections = model.collapsedSections.filter(
    (id) => id !== "work" && (renderHeader || id !== "ungrouped"),
  );
  const collapsed = collapsedSections.includes("ungrouped");
  const grouping = model.grouping ?? "category";
  const { initialLimit } = sidebarSessionPagination(grouping, "ungrouped");
  const retainedLimit = (section: StoredSidebar["sections"][number]) => {
    const last = section.rows[section.visibleRowCount - 1];
    return last ? Math.max(section.visibleLimit, rows.indexOf(last) + 1) : section.visibleLimit;
  };
  const visibleLimit = Math.max(
    initialLimit,
    other ? retainedLimit(other) : 0,
    retainedLimit(work),
  );
  const merged: SnapshotSection = {
    id: "ungrouped",
    rows,
    renderHeader,
    totalRowCount: work.totalRowCount + (other?.totalRowCount ?? 0),
    visibleLimit,
    visibleRowCount: collapsed ? 0 : Math.min(rows.length, visibleLimit),
    collapsedVisibleRowCount: Math.min(rows.length, initialLimit),
  };
  if (other) {
    sections[sections.indexOf(other)] = merged;
  } else {
    const order = normalizeSessionSectionOrder(
      roster?.sectionOrder ?? [],
      roster?.groups ?? [],
      sections.flatMap(({ id }) => (id.startsWith("catalog:") ? [id.slice(8)] : [])),
    );
    const following = new Set(order.slice(order.indexOf("ungrouped") + 1));
    const next = sections.findIndex(({ id }) => following.has(id));
    sections.splice(next < 0 ? sections.length : next, 0, merged);
  }
  return { ...model, grouping, sections, collapsedSections };
}

export function removeSidebarSnapshotSession(
  model: SidebarSnapshotModel,
  key: string,
): SidebarSnapshotModel {
  const host = { assistantAgentId: model.roster?.agentId, agentsList: model.routingDefaults };
  const deleted = resolveChatSnapshotSessionKey(host, { sessionKey: key });
  let changed = false;
  const retain = (row: { key: string; agentId?: string }) => {
    const keep =
      resolveChatSnapshotSessionKey(host, { sessionKey: row.key, agentId: row.agentId }) !==
      deleted;
    changed ||= !keep;
    return keep;
  };
  const prune = (rows: SidebarSnapshotSession[]): SidebarSnapshotSession[] => {
    const kept: SidebarSnapshotSession[] = [];
    for (const row of rows) {
      if (retain(row)) {
        kept.push({
          ...row,
          children: prune(row.children),
          childLoadParentKeys: row.childLoadParentKeys?.filter((parentKey) =>
            retain({ key: parentKey }),
          ),
        });
      }
    }
    return kept;
  };
  const next = {
    ...model,
    windowKeys: model.windowKeys.filter((value) => retain({ key: value })),
    pinnedSessions: prune(model.pinnedSessions),
    ...(model.ownerScopedPinKeys && {
      ownerScopedPinKeys: model.ownerScopedPinKeys.filter((value) => retain({ key: value })),
    }),
    entries: model.entries.filter(
      (entry) => !entry.startsWith("session:") || retain({ key: entry.slice(8) }),
    ),
    sections: model.sections.map((section) => {
      const rows = prune(section.rows);
      const removed = section.rows.length - rows.length;
      return {
        ...section,
        rows,
        totalRowCount: Math.max(0, section.totalRowCount - removed),
        visibleRowCount: Math.min(section.visibleRowCount, rows.length),
        collapsedVisibleRowCount: Math.min(section.collapsedVisibleRowCount, rows.length),
      };
    }),
    roster: model.roster && {
      ...model.roster,
      result: {
        ...model.roster.result,
        sessions: model.roster.result.sessions.filter(retain),
      },
    },
  };
  if (next.roster) {
    next.roster.result.count = next.roster.result.sessions.length;
  }
  return changed ? next : model;
}
