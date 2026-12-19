import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { createMemo, createSignal, For, Show } from "solid-js";
import { isSubagentSessionRow } from "../../../../src/shared/session-list-visibility.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { normalizeAgentLabel } from "../../lib/agents/display.ts";
import { presenceViewerLabel } from "../../lib/presence-users.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { workflowContinuationFor, workflowContinuations } from "../../lib/sessions/navigation.ts";
import { resolveUiSessionNavigationParentKey } from "../../lib/sessions/session-key.ts";
import {
  groupSessionRows,
  type SessionRowGroup,
  UNGROUPED_ID,
} from "../../lib/sessions/table-grouping.ts";
import { getAgentIdentity, SessionRow } from "./session-row.tsx";
import { categoryDropHandlers } from "./sessions-filters.tsx";
import type { SessionsProps } from "./view-types.ts";

type SessionListGroup = SessionRowGroup & { label?: string; collapsed?: true };

const PINNED_GROUP_ID = "\u0000pinned";

function labelAgentGroups(
  groups: SessionRowGroup[],
  props: Pick<SessionsProps, "agents" | "agentIdentityById">,
): SessionListGroup[] {
  const agents = new Map(props.agents.map((agent) => [agent.id, agent]));
  const named = groups.map((group) => {
    const agent = agents.get(group.id);
    const identity = getAgentIdentity(props.agentIdentityById, group.id);
    const name = normalizeAgentLabel(
      agent ?? { id: group.id },
      identity?.nameSource === "default" ? null : identity,
    );
    const emoji =
      normalizeOptionalString(agent?.identity?.emoji) ?? normalizeOptionalString(identity?.emoji);
    return { group, name, emoji };
  });
  const byName = Map.groupBy(named, ({ name }) => name.toLowerCase());
  return named.map(({ group, name, emoji }) => {
    const qualified =
      name !== group.id && byName.get(name.toLowerCase())!.length > 1
        ? name + " (" + group.id + ")"
        : name;
    return { id: group.id, rows: group.rows, label: emoji ? emoji + " " + qualified : qualified };
  });
}

function groupLabel(
  group: SessionListGroup,
  groupBy: SessionsProps["groupBy"],
): string | undefined {
  const { id } = group;
  if (id === PINNED_GROUP_ID) {
    return t("sessionsView.pinned");
  }
  if (groupBy === "none") {
    return undefined;
  }
  if (groupBy === "date") {
    const labels: Record<string, string> = {
      today: "sessionsView.dateToday",
      yesterday: "sessionsView.dateYesterday",
      week: "sessionsView.dateThisWeek",
      older: "sessionsView.dateOlder",
    };
    return t(labels[id] ?? "sessionsView.dateNoActivity");
  }
  if (id === UNGROUPED_ID) {
    return t("sessionsView.ungrouped");
  }
  if (groupBy === "person") {
    const actor = group.rows[0]?.owner?.actor;
    return actor?.identity?.type === "profile"
      ? presenceViewerLabel({ id: actor.identity.id, name: actor.label?.trim() || undefined })
      : actor?.label?.trim() || id;
  }
  return group.label ?? id;
}

type SessionListProjection = {
  groups: SessionListGroup[];
  subagents: ReadonlyMap<string, GatewaySessionRow[]>;
  runningBackground: ReadonlySet<string>;
  rootKeys: string[];
};

export function projectSessionList(
  rows: readonly GatewaySessionRow[],
  props: Pick<SessionsProps, "groupBy" | "categoryCatalog" | "agents" | "agentIdentityById">,
): SessionListProjection {
  const roots: GatewaySessionRow[] = [];
  const subagentsByKey = new Map<string, GatewaySessionRow>();
  const copies = workflowContinuations(rows);
  const continued = new Map<string, string>();
  for (const row of rows) {
    if (isSubagentSessionRow(row.key, row)) {
      subagentsByKey.set(row.key, row);
      continue;
    }
    const next = workflowContinuationFor(row, copies);
    if (next && Boolean(next.archived) === Boolean(row.archived)) {
      continued.set(row.key, next.key);
      continue;
    }
    roots.push(row);
  }
  const rootsByKey = new Map(roots.map((row) => [row.key, row]));
  const visibleRoot = (key: string) => {
    let root: string | undefined = key;
    const seen = new Set<string>();
    while (root && !rootsByKey.has(root) && !seen.has(root)) {
      seen.add(root);
      root = continued.get(root) ?? resolveUiSessionNavigationParentKey(subagentsByKey.get(root));
    }
    return root && rootsByKey.has(root) ? root : undefined;
  };
  const runningBackground = new Set<string>();
  for (const row of copies.values()) {
    const root = row.movedRunId && visibleRoot(row.key);
    if (root) {
      runningBackground.add(root);
    }
  }
  const subagents = new Map<string, GatewaySessionRow[]>();
  for (const row of subagentsByKey.values()) {
    const root = visibleRoot(row.key);
    if (!root) {
      continue;
    }
    const children = subagents.get(root);
    if (children) {
      children.push(row);
    } else {
      subagents.set(root, [row]);
    }
  }
  const pinned = new Map<string, GatewaySessionRow>();
  for (const row of rows) {
    if (row.pinned && !subagentsByKey.has(row.key)) {
      const key = visibleRoot(row.key);
      const current = key && rootsByKey.get(key);
      if (current) {
        pinned.set(current.key, current);
      }
    }
  }
  const rest = pinned.size ? roots.filter((row) => !pinned.has(row.key)) : roots;
  const mode = props.groupBy;
  const grouped: SessionListGroup[] =
    mode === "none"
      ? rest.length
        ? [{ id: UNGROUPED_ID, rows: rest }]
        : []
      : groupSessionRows({
          rows: rest,
          mode,
          knownCategories: mode === "category" ? props.categoryCatalog : undefined,
        });
  const labeled = mode === "agent" ? labelAgentGroups(grouped, props) : grouped;
  return {
    groups: [
      ...(pinned.size ? [{ id: PINNED_GROUP_ID, rows: [...pinned.values()] }] : []),
      ...labeled,
    ],
    subagents,
    runningBackground,
    rootKeys: [...rootsByKey.keys()],
  };
}

export function limitSessionList(
  projection: SessionListProjection,
  count: number,
  pinnedCollapsed: boolean,
): SessionListProjection & { hiddenCount: number } {
  let remaining = count;
  let collapsedCount = 0;
  const groups: SessionListGroup[] = [];
  for (const group of projection.groups) {
    if (pinnedCollapsed && group.id === PINNED_GROUP_ID) {
      collapsedCount = group.rows.length;
      groups.push({ ...group, rows: [], collapsed: true });
      continue;
    }
    if (remaining <= 0) {
      break;
    }
    const rows = group.rows.slice(0, remaining);
    remaining -= rows.length;
    groups.push(rows.length === group.rows.length ? group : { ...group, rows });
  }
  const rootKeys = groups.flatMap((group) => group.rows.map((row) => row.key));
  return {
    groups,
    subagents: projection.subagents,
    runningBackground: projection.runningBackground,
    rootKeys,
    hiddenCount: projection.rootKeys.length - rootKeys.length - collapsedCount,
  };
}

export function SessionList(
  props: SessionsProps & {
    projection: SessionListProjection;
    selecting: boolean;
    onTogglePinned: () => void;
  },
) {
  const [openParents, setOpenParents] = createSignal<ReadonlySet<string>>(new Set());
  const toggleSubagents = (key: string) =>
    setOpenParents((current) => {
      const next = new Set(current);
      if (!next.delete(key)) {
        next.add(key);
      }
      return next;
    });
  return (
    <div class={["session-list", { "session-list--selecting": props.selecting }]}>
      <For each={props.projection.groups} keyed={(group) => group.id}>
        {(group) => {
          const label = createMemo(() => groupLabel(group(), props.groupBy));
          const drop = createMemo(() =>
            group().id === PINNED_GROUP_ID
              ? undefined
              : categoryDropHandlers(props, group().id === UNGROUPED_ID ? null : group().id),
          );
          return (
            <section
              class="session-list__group"
              aria-label={label() ?? t("sessionsView.sessionList")}
              onDragOver={(event: DragEvent) => drop()?.dragover?.(event)}
              onDragLeave={(event: DragEvent) => drop()?.dragleave?.(event)}
              onDrop={(event: DragEvent) => drop()?.drop?.(event)}
            >
              <Show when={label()}>
                {group().id === PINNED_GROUP_ID ? (
                  <button
                    type="button"
                    class="session-list__heading session-list__disclosure"
                    aria-expanded={group().collapsed ? "false" : "true"}
                    onClick={() => props.onTogglePinned()}
                  >
                    {label()}
                    <Icon name={group().collapsed ? "chevronRight" : "chevronDown"} />
                  </button>
                ) : (
                  <div class="session-list__heading" aria-hidden="true">
                    {label()}
                  </div>
                )}
              </Show>
              <div
                class="session-list__rows"
                role="list"
                aria-hidden={group().collapsed ? "true" : undefined}
              >
                <For each={group().rows} keyed={(row) => row.key}>
                  {(row, index) => (
                    <SessionRow
                      {...props}
                      row={row()}
                      runningBackground={props.projection.runningBackground.has(row().key)}
                      joinsPrevious={
                        props.selecting &&
                        props.selectedKeys.has(group().rows[index() - 1]?.key ?? "")
                      }
                      joinsNext={
                        props.selecting &&
                        props.selectedKeys.has(group().rows[index() + 1]?.key ?? "")
                      }
                      subagents={props.projection.subagents.get(row().key) ?? []}
                      selecting={props.selecting}
                      subagentsOpen={openParents().has(row().key)}
                      onToggleSubagents={toggleSubagents}
                    />
                  )}
                </For>
              </div>
            </section>
          );
        }}
      </For>
    </div>
  );
}
