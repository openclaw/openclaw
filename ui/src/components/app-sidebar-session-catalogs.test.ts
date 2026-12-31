// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import type {
  SessionCatalog,
  SessionCatalogSession,
} from "../../../packages/gateway-protocol/src/index.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import { sessionsResult } from "../lib/sessions/session-capability.test-support.ts";
import { formatSidebarTimestamp } from "./app-sidebar-session-catalog-row.ts";
import { projectSidebarSessionCatalogs } from "./app-sidebar-session-catalogs.ts";
import { projectSidebarSnoozeCatalogs } from "./app-sidebar-session-snooze-visibility.ts";
import { createSessionDataHost } from "./session-data-controller.test-support.ts";
import { SessionDataOwner } from "./session-data.ts";
import { findCatalogSessionHovercardRow } from "./session-hovercard-catalog.ts";

const session = (
  threadId: string,
  overrides: Partial<SessionCatalogSession> = {},
): SessionCatalogSession => ({
  threadId,
  name: threadId,
  status: "idle",
  archived: false,
  canContinue: true,
  canArchive: false,
  ...overrides,
});
const catalog = (sessions: SessionCatalogSession[]): SessionCatalog => ({
  id: "codex",
  label: "Codex",
  capabilities: { continueSession: true, archive: false },
  hosts: [
    { hostId: "gateway:codex", label: "Local Codex", kind: "gateway", connected: true, sessions },
  ],
});

afterEach(() => vi.restoreAllMocks());
it.each([
  [-10_000, "now"],
  [-5 * 60_000, "5m"],
  [30_000, "in 30s"],
] as const)("formats sidebar timestamp offset %i as %s", (offset, expected) => {
  vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
  expect(formatSidebarTimestamp(Date.now() + offset)).toBe(expected);
});

it.each<[Partial<SessionCatalogSession>, "project" | "workspace", { branch?: string }]>([
  [{ gitBranch: "feature/hovercard" }, "project", { branch: "feature/hovercard" }],
  [{}, "workspace", {}],
  [{ pullRequest: { numbers: [125068], state: "open" } }, "project", {}],
])("projects catalog work context %j", (metadata, kind, extra) => {
  const row = findCatalogSessionHovercardRow({
    catalogs: [catalog([session("thread", { cwd: "/work/openclaw", ...metadata })])],
    sessionKey: "catalog:codex:gateway%3Acodex:thread",
  });
  expect(row?.workContext).toEqual({ kind, name: "openclaw", path: "/work/openclaw", ...extra });
});

it("reads native thread IDs only for catalog hovercard keys", () => {
  const threadId = vi.fn(() => "Thread:A/B");
  const native = {
    ...session("Thread:A/B", { name: "Native" }),
    get threadId() {
      return threadId();
    },
  };
  const adopted = session("other", { sessionKey: "agent:main:chat", name: "Adopted" });
  const catalogs = [catalog([native, adopted])];
  const find = (sessionKey: string) => findCatalogSessionHovercardRow({ catalogs, sessionKey });

  expect(find("agent:main:chat")?.label).toBe("Adopted");
  expect(find("agent:main:missing")).toBeUndefined();
  expect(threadId).not.toHaveBeenCalled();

  expect(find("agent:main:catalog:codex:gateway%3Acodex:Thread%3AA%2FB")?.label).toBe("Native");
  expect(threadId).toHaveBeenCalledTimes(1);
});

it("preserves adopted naming, activity and cleared color over catalog metadata", () => {
  const catalogs = [
    catalog([
      session("thread", {
        name: "Upstream name",
        color: "cyan",
        sessionKey: "agent:main:adopted",
      }),
    ]),
  ];
  const liveRow = { label: "Operator label", hasAutomation: false, hasActiveRun: true };
  const find = (live?: typeof liveRow & { color?: string }) =>
    findCatalogSessionHovercardRow({ catalogs, sessionKey: "agent:main:adopted", liveRow: live });
  expect(find()).toMatchObject({ color: "cyan", hasActiveRun: false });
  expect(find(liveRow)).toMatchObject({ ...liveRow, color: undefined });
  expect(find({ ...liveRow, color: "red" })?.color).toBe("red");
});

it.each([
  ["active", ["native"]],
  ["all", ["native", "adopted"]],
] as const)("applies shared %s visibility to adopted rows only", (statusFilter, expected) => {
  const row: GatewaySessionRow = { key: "agent:main:adopted", kind: "direct", snoozedUntil: 200 };
  const local = catalog([session("native"), session("adopted", { sessionKey: row.key })]);
  const sessionData = new SessionDataOwner(createSessionDataHost(), () => undefined);
  sessionData.sessionCatalogs = [local];
  sessionData.sessionsResult = sessionsResult([row]);
  sessionData.childSessionRowsByParent = { [row.key]: [{ ...row, key: "agent:main:child" }] };
  const host = {
    sessionData,
    sessionDataContext: undefined,
    sessionsStatusFilter: statusFilter,
    sessionsShowSystem: false,
    gatewayTimeForSavedPin: vi.fn(() => 100),
    expandedAgentId: vi.fn(() => "main"),
    sessionInvolvingMeFilterActive: false,
    hiddenSessionCatalogIds: new Set([local.id]),
  };

  expect(projectSidebarSnoozeCatalogs(host, null)).toEqual([]);
  expect(host.expandedAgentId).not.toHaveBeenCalled();

  host.hiddenSessionCatalogIds.clear();
  const projected = projectSidebarSnoozeCatalogs(host, null);
  expect(host.gatewayTimeForSavedPin).toHaveBeenCalledTimes(statusFilter === "active" ? 1 : 0);
  expect(
    projected.flatMap((entry) =>
      entry.visibleHosts.flatMap((visibleHost) =>
        visibleHost.sessions.map((threadRow) => threadRow.threadId),
      ),
    ),
  ).toEqual(expected);
});

it("indexes live rows only for eligible adopted threads and prefers the first match", () => {
  const key = "agent:main:adopted";
  const readKey = vi.fn(() => key);
  const primary: GatewaySessionRow = {
    kind: "direct",
    get key() {
      return readKey();
    },
  };
  const rows: GatewaySessionRow[] = [primary, { key, kind: "direct", archived: true }];
  const native = catalog([session("native")]);
  const adopted = catalog([
    session("first", { sessionKey: key }),
    session("second", { sessionKey: "agent:main:other" }),
  ]);

  const [result] = projectSidebarSessionCatalogs([native], null, rows);
  expect(result?.visibleHosts).toEqual(native.hosts);
  expect(projectSidebarSessionCatalogs([adopted], null, rows, undefined, new Set())).toEqual([]);
  expect(readKey).not.toHaveBeenCalled();

  const [view] = projectSidebarSessionCatalogs([adopted], null, rows, (r) => Boolean(r.archived));
  expect(view?.visibleHosts).toEqual(adopted.hosts);
  expect(readKey).toHaveBeenCalledTimes(1);
});

it.each(["mine", "adopted"])("filters by effective %s owner", (id) => {
  const key = "agent:main:adopted";
  const source = catalog([
    ...["mine", "theirs"].map((ownerId) =>
      session(ownerId, { createdActor: { id: ownerId, type: "human" } }),
    ),
    session("adopted", { sessionKey: key, createdActor: { id: "creator", type: "human" } }),
  ]);
  const liveRows: GatewaySessionRow[] = [
    { key, kind: "direct", owner: { actor: { type: "human", id: "adopted" } } },
  ];
  const result = projectSidebarSessionCatalogs([source], id, liveRows);
  expect(result).toHaveLength(1);
  expect(result[0]!.visibleHosts).toHaveLength(1);
  expect(result[0]!.visibleHosts[0]!.sessions.map((row) => row.threadId)).toEqual([id]);
  expect(
    projectSidebarSessionCatalogs(
      [{ ...source, error: { code: "UNAVAILABLE", message: "Discovery failed" } }],
      "unrelated",
      liveRows,
    ),
  ).toEqual([]);
});

it("keeps a partially filtered catalog visible when every row is excluded", () => {
  const [host] = catalog([session("shared")]).hosts;
  const partial: SessionCatalog = {
    ...catalog([]),
    hosts: [{ ...host!, error: { code: "FILTER_PARTIAL", message: "Filtering is partial" } }],
  };
  const [projected] = projectSidebarSessionCatalogs([partial], null, [], undefined, new Set());
  expect(projected?.visibleHosts).toEqual([]);
});
