import { afterEach, expect, it, vi } from "vitest";
import type { GatewaySessionRow } from "../api/types.ts";
import { runningRow } from "../test-helpers/app-sidebar-session-narration.ts";
import { SidebarSessionTree, type SidebarRowsChange } from "./app-sidebar-session-tree.ts";
import {
  SIDEBAR_SESSION_NO_ATTENTION,
  type SidebarRecentSession,
} from "./app-sidebar-session-types.ts";

const homeKey = "agent:main:main";
const SEEDS = 12;
const STEPS = 60;
const STATUSES = ["running", "done", "failed"] as const;

function present(row: GatewaySessionRow, isChild = false): SidebarRecentSession {
  return {
    ...runningRow(row.key),
    label: row.label ?? row.key,
    isChild,
    hasActiveRun: row.hasActiveRun === true,
    unread: row.unread === true,
    status: row.status,
  };
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type World = { rows: GatewaySessionRow[]; roots: GatewaySessionRow[]; next: number };

function isSubagent(key: string) {
  return key.includes(":subagent:");
}

function link(parent: GatewaySessionRow, row: GatewaySessionRow, rand: () => number) {
  row.spawnedBy = parent.key;
  if (!isSubagent(row.key) && rand() < 0.8) {
    row.parentSessionKey = parent.key;
  }
  parent.childSessions = [...(parent.childSessions ?? []), row.key];
}

function newRow(world: World, rand: () => number): GatewaySessionRow {
  const index = world.next++;
  const key = rand() < 0.35 ? `agent:main:subagent:s${index}` : `agent:main:dashboard:c${index}`;
  return { key, kind: "direct", label: key, updatedAt: 1_000 + index };
}

/** Chats are often both a listed root and a child, under a chat or a hidden subagent. */
function generate(rand: () => number): World {
  const world: World = { rows: [{ key: homeKey, kind: "direct" }], roots: [], next: 0 };
  const count = 4 + Math.floor(rand() * 9);
  for (let index = 0; index < count; index += 1) {
    const row = newRow(world, rand);
    if (rand() < 0.75) {
      link(world.rows[Math.floor(rand() * world.rows.length)]!, row, rand);
    }
    if (isSubagent(row.key)) {
      row.hasActiveRun = rand() < 0.5;
    }
    world.rows.push(row);
  }
  world.roots = world.rows.filter(
    (row) => !isSubagent(row.key) && (row.key === homeKey || rand() < 0.9),
  );
  return world;
}

function replaceRow(world: World, next: GatewaySessionRow) {
  world.rows = world.rows.map((row) => (row.key === next.key ? next : row));
  world.roots = world.roots.map((row) => (row.key === next.key ? next : row));
}

function mutate(rand: () => number, row: GatewaySessionRow): GatewaySessionRow {
  const next = { ...row };
  switch (Math.floor(rand() * 5)) {
    case 0:
      next.hasActiveRun = !row.hasActiveRun;
      break;
    case 1:
      next.unread = !row.unread;
      break;
    case 2:
      next.status =
        STATUSES[(STATUSES.findIndex((status) => status === row.status) + 1) % STATUSES.length];
      break;
    case 3:
      next.label = `${row.key}#${Math.floor(rand() * 1000)}`;
      break;
    default:
      next.subagentRunState = row.subagentRunState ? undefined : "active";
  }
  return next;
}

/**
 * What the rows structure may leave without a rebuild (SidebarAgentRowsStructure#removable):
 * a listed childless root that is no one's child and not a main or subagent row.
 */
function removable(world: World, row: GatewaySessionRow) {
  return (
    row.key !== homeKey &&
    !isSubagent(row.key) &&
    !row.childSessions?.length &&
    !row.spawnedBy &&
    !row.parentSessionKey &&
    !world.rows.some((other) => other.childSessions?.includes(row.key)) &&
    world.roots.includes(row)
  );
}

function remove(world: World, key: string) {
  world.rows = world.rows.flatMap((row) => {
    if (row.key === key) {
      return [];
    }
    return row.childSessions?.includes(key)
      ? [{ ...row, childSessions: row.childSessions.filter((child) => child !== key) }]
      : [row];
  });
  const rowsByKey = new Map(world.rows.map((row) => [row.key, row]));
  world.roots = world.roots.flatMap((row) => (row.key === key ? [] : [rowsByKey.get(row.key)!]));
}

/**
 * One step. Returns the change the rows structure would report, or undefined where it would
 * rebuild: added rows, archive and link changes, and removals other than childless roots.
 */
function step(world: World, rand: () => number): SidebarRowsChange | undefined {
  const roll = rand();
  const pick = () => world.rows[Math.floor(rand() * world.rows.length)]!;
  if (roll < 0.1) {
    const row = pick();
    if (row.key === homeKey) {
      return { replaced: new Map(), removed: new Set(), reordered: false };
    }
    const childless = removable(world, row);
    remove(world, row.key);
    return childless
      ? { replaced: new Map(), removed: new Set([row.key]), reordered: true }
      : undefined;
  }
  if (roll < 0.18) {
    // A childless root, or a parent that adopts a listed chat.
    const row = newRow(world, rand);
    world.rows.push(row);
    if (!isSubagent(row.key)) {
      world.roots.push(row);
    }
    const orphan = world.rows.find(
      (other) =>
        other !== row && other.key !== homeKey && !isSubagent(other.key) && !other.spawnedBy,
    );
    if (rand() < 0.5 && orphan) {
      const adopted = { ...orphan };
      const parent = { ...row };
      link(parent, adopted, rand);
      replaceRow(world, parent);
      replaceRow(world, adopted);
    }
    return undefined;
  }
  if (roll < 0.25) {
    const row = pick();
    replaceRow(world, { ...row, archived: row.archived !== true });
    return undefined;
  }
  if (roll < 0.3) {
    // A nested chat leaves the listed roots but stays under its parent.
    const nested = world.roots.find((row) => row.spawnedBy && row.key !== homeKey);
    if (nested) {
      world.roots = world.roots.filter((row) => row !== nested);
    }
    return undefined;
  }
  const keys = new Set<string>();
  const linked = world.rows.filter(
    (row) => row.spawnedBy && world.rows.some((p) => p.key === row.spawnedBy),
  );
  const child =
    linked.length > 0 && rand() < 0.85 ? linked[Math.floor(rand() * linked.length)] : undefined;
  if (child) {
    const which = rand();
    if (which < 0.4 || which >= 0.7) {
      keys.add(child.key);
    }
    if (which >= 0.4) {
      keys.add(child.spawnedBy!);
    }
  } else {
    keys.add(pick().key);
  }
  const replaced = new Map<string, GatewaySessionRow>();
  for (const key of keys) {
    const next = mutate(
      rand,
      world.rows.find((row) => row.key === key)!,
    );
    replaceRow(world, next);
    replaced.set(key, next);
  }
  const reordered = rand() < 0.1;
  if (reordered) {
    for (let index = world.roots.length - 1; index > 0; index -= 1) {
      const other = Math.floor(rand() * (index + 1));
      [world.roots[index], world.roots[other]] = [world.roots[other]!, world.roots[index]!];
    }
  }
  return { replaced, removed: new Set(), reordered };
}

function params(world: World) {
  return {
    roots: world.roots,
    rowsByKey: new Map(world.rows.map((row) => [row.key, row])),
    mainSessionKeys: new Set([homeKey]),
    loadingChildKeys: new Set<string>(),
    resolveAttention: () => SIDEBAR_SESSION_NO_ATTENTION,
    toSidebarSession: present,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

it("matches a full pass under random changes to repeated rows, their parents, adds and removals", () => {
  vi.useFakeTimers({ now: 1_797_958_248_000 });
  for (let seed = 1; seed <= SEEDS; seed += 1) {
    const rand = mulberry32(seed);
    const world = generate(rand);
    const tree = new SidebarSessionTree();
    tree.project(params(world), [], undefined);
    for (let index = 0; index < STEPS; index += 1) {
      const change = step(world, rand);
      const incremental = tree.project(params(world), [], change);
      const full = new SidebarSessionTree().project(params(world), [], undefined);
      try {
        expect(incremental).toEqual(full);
      } catch (error) {
        throw new Error(`seed ${seed}, step ${index}`, { cause: error });
      }
    }
  }
});
