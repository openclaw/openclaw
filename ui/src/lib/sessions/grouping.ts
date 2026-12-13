import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  normalizeTrimmedStringList,
  normalizeUniqueTrimmedStringList,
} from "@openclaw/normalization-core/string-normalization";
import type { GatewaySessionRow } from "../../api/types.ts";
import { moveArrayEntry } from "../array-order.ts";
import { pathDisplayName } from "../path-display.ts";
import { foldWorktreeCheckoutPath, sessionActorGroupId } from "./catalog-project-grouping.ts";
import { normalizeSessionSectionOrderTokens } from "./custom-groups.ts";

export type SidebarSessionSection<Row> = {
  id:
    | `agent:${string}`
    | "pinned"
    | "ungrouped"
    | "groups"
    | "work"
    | `category:${string}`
    | `person:${string}`
    | `project:${string}`
    | `project-category:${string}`
    | `catalog:${string}`;
  category?: string;
  projectCategory?: string;
  personOwner?: NonNullable<GatewaySessionRow["owner"]>["actor"] & { id: string };
  /** Repo/workspace section (project grouping); `path` disambiguates same-named repos. */
  project?: { name: string; path: string };
  /** Built-in smart group-conversation section (kind "group" rows). */
  groups?: boolean;
  /** Built-in smart coding section (worktree/exec-node/ACP sessions). */
  work?: boolean;
  rows: Row[];
};

export function collectKnownSessionGroups(
  catalog: readonly string[],
  rows: readonly GatewaySessionRow[],
): string[] {
  const catalogSet = new Set(catalog);
  const discovered = rows
    .map((row) => normalizeOptionalString(row.category))
    .filter((name): name is string => name !== undefined && !catalogSet.has(name))
    .toSorted((a, b) => a.localeCompare(b));
  return [...catalog, ...new Set(discovered)];
}

const DEFAULT_SESSION_SECTION_ORDER = ["ungrouped", "groups", "work"] as const;

function insertMissingSections(
  order: string[],
  index: number,
  prefix: "category" | "catalog",
  names: ReadonlySet<string>,
): void {
  if (names.size === 0) {
    return;
  }
  const tail = order.splice(index);
  for (const name of names) {
    order.push(`${prefix}:${name}`);
  }
  for (const token of tail) {
    order.push(token);
  }
}

export function normalizeSessionSectionOrder(
  stored: readonly string[],
  knownGroups: readonly string[],
  knownCatalogIds: readonly string[] = [],
): string[] {
  const missingGroups = new Set(normalizeTrimmedStringList(knownGroups));
  const unseenCatalogs = new Set(normalizeTrimmedStringList(knownCatalogIds));
  const order: string[] = [];
  let firstBuiltInIndex: number | undefined;
  for (const token of normalizeSessionSectionOrderTokens(stored) ?? []) {
    if (token.startsWith("category:")) {
      if (!missingGroups.delete(token.slice("category:".length))) {
        continue;
      }
    } else if (token.startsWith("catalog:")) {
      if (!unseenCatalogs.delete(token.slice("catalog:".length))) {
        continue;
      }
    } else {
      firstBuiltInIndex ??= order.length;
    }
    order.push(token);
  }

  insertMissingSections(order, firstBuiltInIndex ?? order.length, "category", missingGroups);

  for (const [index, sectionId] of DEFAULT_SESSION_SECTION_ORDER.entries()) {
    if (order.includes(sectionId)) {
      continue;
    }
    if (index === 0) {
      order.push(sectionId);
      continue;
    }
    const previousId = DEFAULT_SESSION_SECTION_ORDER[index - 1]!;
    order.splice(order.indexOf(previousId) + 1, 0, sectionId);
  }
  if (unseenCatalogs.size > 0) {
    insertMissingSections(order, order.indexOf("work") + 1, "catalog", unseenCatalogs);
  }
  return order;
}

export const moveSessionSection = moveArrayEntry<string>;

/** How the sidebar buckets non-pinned rows before its built-in smart zones. */
export type SidebarSessionsGrouping = "category" | "person" | "project" | "none";

export function normalizeSidebarSessionsGrouping(raw: unknown): SidebarSessionsGrouping {
  return raw === "none" || raw === "person" || raw === "project" ? raw : "category";
}

type SidebarGroupableRow = {
  pinned?: boolean;
  category?: string | null;
  owner?: GatewaySessionRow["owner"];
  /** Resolved repo/workspace of the session's checkout (project grouping). */
  workContext?: { path: string };
  /** Session kind from the gateway row; "group" rows form the Groups zone. */
  kind?: string;
  /** Session bound to a managed worktree or exec node (Coding zone). */
  workSession?: boolean;
  /** ACP-backed harness session (Coding zone). */
  acpSession?: boolean;
};

function automaticSidebarSection(row: SidebarGroupableRow): "groups" | "work" | "ungrouped" {
  if (row.kind === "group") {
    return "groups";
  }
  return row.workSession || row.acpSession ? "work" : "ungrouped";
}

/** Built-in drop destination revealed by clearing a group chat's category or removing a personal pin. */
export function sidebarReturnSection(
  row: SidebarGroupableRow,
  grouping: SidebarSessionsGrouping,
  fromPersonalPin = false,
): "groups" | "ungrouped" | null {
  if (grouping !== "category") {
    return null;
  }
  const section = automaticSidebarSection(row);
  if (row.category?.trim()) {
    return section === "groups" && !row.pinned ? section : null;
  }
  return fromPersonalPin && section !== "work" ? section : null;
}

/**
 * Zone partition: pinned, named categories (persisted `knownGroups` order,
 * new ones alphabetical), other sessions ("ungrouped"),
 * group conversations, then coding (worktree/exec-node/ACP). An explicit user
 * category wins over the smart group/coding classification so manual curation
 * sticks. `grouping: "none"` is a flat list: every non-pinned row lands in
 * "ungrouped" with no smart zones. `grouping: "project"` buckets rows by their
 * resolved work checkout (alphabetical, ahead of the stored zones) and leaves
 * checkout-less rows in their smart zones, mirroring how "person" treats
 * ownerless rows. The coding section is always emitted (even empty) so its
 * ordered position remains a stable sibling of any catalog sections. Groups
 * also stays visible while a categorized group row can deterministically
 * return there.
 */
export function groupSidebarSessionRows<Row extends SidebarGroupableRow>(
  rows: readonly Row[],
  options: {
    knownGroups?: readonly string[];
    grouping?: SidebarSessionsGrouping;
    selfOwnerId?: string | null;
    sectionOrder?: readonly string[];
    catalogIds?: readonly string[];
    personalPins?: readonly Row[];
  } = {},
): SidebarSessionSection<Row>[] {
  const grouping = options.grouping ?? "category";
  const pinned: Row[] = [];
  const threads: Row[] = [];
  const groups: Row[] = [];
  const coding: Row[] = [];
  const automaticSections = { groups, work: coding, ungrouped: threads };
  const grouped = new Map<string, SidebarSessionSection<Row>>();
  const knownGroups =
    grouping === "category" ? normalizeUniqueTrimmedStringList(options.knownGroups) : [];
  for (const category of knownGroups) {
    grouped.set(`category:${category}`, { id: `category:${category}`, category, rows: [] });
  }
  for (const row of rows) {
    if (row.pinned === true) {
      pinned.push(row);
      continue;
    }
    if (grouping === "none") {
      threads.push(row);
      continue;
    }
    const group = sidebarRowGroup(row, grouping, grouped);
    if (group) {
      group.rows.push(row);
      grouped.set(group.id, group);
      continue;
    }
    automaticSections[automaticSidebarSection(row)].push(row);
  }

  const sections: SidebarSessionSection<Row>[] = [];
  if (pinned.length > 0) {
    sections.push({ id: "pinned", rows: pinned });
  }
  const orderedCategories =
    grouping === "category"
      ? [
          ...knownGroups,
          ...[...grouped.values()]
            .slice(knownGroups.length)
            .map((section) => section.category!)
            .toSorted((a, b) => a.localeCompare(b)),
        ]
      : [];
  const orderedSections = orderedCategories.map((category) => grouped.get(`category:${category}`)!);
  if (grouping !== "category") {
    // Derived groups sort ahead of persisted zones; each group's first row owns its metadata.
    sections.push(
      ...[...grouped.values()].toSorted((left, right): number => {
        const selfOwnerId = options.selfOwnerId;
        if (left.project && right.project) {
          return (
            left.project.name.localeCompare(right.project.name) ||
            left.project.path.localeCompare(right.project.path)
          );
        }
        const rank = (owner: NonNullable<typeof left.personOwner>) =>
          owner.identity?.type === "agent"
            ? 2
            : owner.identity?.type === "profile" && owner.id === selfOwnerId
              ? 0
              : 1;
        const leftOwner = left.personOwner!;
        const rightOwner = right.personOwner!;
        return (
          rank(leftOwner) - rank(rightOwner) ||
          (leftOwner.label || leftOwner.id).localeCompare(rightOwner.label || rightOwner.id) ||
          leftOwner.id.localeCompare(rightOwner.id)
        );
      }),
    );
  }
  orderedSections.push({ id: "ungrouped", rows: threads });
  const hasGroupsReturnTarget =
    rows.some((row) => sidebarReturnSection(row, grouping) === "groups") ||
    options.personalPins?.some((row) => sidebarReturnSection(row, grouping, true) === "groups");
  if (groups.length > 0 || hasGroupsReturnTarget) {
    orderedSections.push({ id: "groups", groups: true, rows: groups });
  }
  orderedSections.push({ id: "work", work: true, rows: coding });
  const catalogIds = normalizeUniqueTrimmedStringList(options.catalogIds);
  orderedSections.push(
    ...catalogIds.map((catalogId): SidebarSessionSection<Row> => ({
      id: `catalog:${catalogId}`,
      rows: [],
    })),
  );
  if (options.sectionOrder) {
    const sectionsById = new Map(orderedSections.map((section) => [section.id, section]));
    for (const sectionId of normalizeSessionSectionOrder(
      options.sectionOrder,
      orderedCategories,
      catalogIds,
    )) {
      const section = sectionsById.get(sectionId as SidebarSessionSection<Row>["id"]);
      if (section) {
        sections.push(section);
        sectionsById.delete(section.id);
      }
    }
    sections.push(...orderedSections.filter((section) => sectionsById.has(section.id)));
    return sections;
  }
  sections.push(...orderedSections);
  return sections;
}

export function projectSessionGroupId(
  path: string,
  category: string,
): `project-category:${string}` {
  return `project-category:${JSON.stringify([path, category])}`;
}

export function splitSidebarProjectRows<Row extends { category?: string | null }>(
  rows: readonly Row[],
) {
  const direct: Row[] = [];
  const byCategory = new Map<string, Row[]>();
  for (const row of rows) {
    const name = row.category?.trim();
    if (!name) {
      direct.push(row);
      continue;
    }
    const group = byCategory.get(name);
    if (group) {
      group.push(row);
    } else {
      byCategory.set(name, [row]);
    }
  }
  return { direct, groups: [...byCategory].toSorted(([a], [b]) => a.localeCompare(b)) };
}

function sidebarRowGroup<Row extends SidebarGroupableRow>(
  row: Row,
  grouping: SidebarSessionsGrouping,
  groups: ReadonlyMap<string, SidebarSessionSection<Row>>,
): SidebarSessionSection<Row> | undefined {
  if (grouping === "project" && row.workContext) {
    // Worktree checkouts share their origin repo with the harness catalogs.
    const path = foldWorktreeCheckoutPath(row.workContext.path);
    if (path) {
      return (
        groups.get(`project:${path}`) ?? {
          id: `project:${path}`,
          project: { name: pathDisplayName(path), path },
          rows: [],
        }
      );
    }
  }
  const owner = grouping === "person" ? row.owner?.actor : undefined;
  const ownerId = owner?.identity?.id;
  const ownerKey = sessionActorGroupId(owner);
  if (owner && ownerId && ownerKey) {
    return (
      groups.get(`person:${ownerKey}`) ?? {
        id: `person:${ownerKey}`,
        personOwner: { ...owner, id: ownerId },
        rows: [],
      }
    );
  }
  const category = grouping === "category" ? row.category?.trim() : undefined;
  return category
    ? (groups.get(`category:${category}`) ?? { id: `category:${category}`, category, rows: [] })
    : undefined;
}
