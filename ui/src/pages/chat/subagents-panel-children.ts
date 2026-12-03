import type { GatewaySessionRow } from "../../api/types.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { childSessionListQuery } from "../../lib/sessions/child-session-data.ts";
import type { SessionCapability, SessionListSnapshot } from "../../lib/sessions/index.ts";
import { isSubagentsPanelSession, isUnfinishedSubagent } from "./chat-spawned-subagent.ts";

type ChildQuery = ReturnType<typeof childSessionListQuery> & { agentId?: string };
type ChildView = "working" | "finished";
type ChildList = {
  query: ChildQuery & { subagentView: ChildView };
  snapshot?: SessionListSnapshot;
  observation?: ReturnType<SessionCapability["observeList"]>;
  error?: string;
};
type Branch = Partial<Record<ChildView, ChildList>>;

export type SubagentsPanelChildrenSnapshot = {
  rows: Array<{ session: GatewaySessionRow; depth: number }>;
  loading: boolean;
  hasResult: boolean;
  hasMore: boolean;
  hasMoreFinished: boolean;
  hasCompleteRoster: boolean;
  loadingMore: boolean;
  error: string | null;
};

function nextOffset(list: ChildList) {
  const page = list.snapshot?.pagination ?? list.snapshot?.result;
  return page?.hasMore ? page.nextOffset : null;
}

/** Observe working families first; each explicit continuation extends one managed window. */
export class SubagentsPanelChildren {
  private readonly branches = new Map<string, Branch>();
  private applying = false;
  private disposed = false;
  private more?: ChildList;
  private appending?: Promise<void>;

  constructor(
    private readonly sessions: SessionCapability,
    private readonly options: {
      query: ChildQuery;
      includeDescendants: boolean;
      isCurrent: () => boolean;
      changed: (snapshot: SubagentsPanelChildrenSnapshot) => void;
    },
  ) {}

  start(): void {
    this.publish();
  }

  private current(list?: ChildList): boolean {
    return (
      !this.disposed &&
      this.options.isCurrent() &&
      (!list || this.branches.get(list.query.spawnedBy)?.[list.query.subagentView] === list)
    );
  }

  private observe(query: ChildQuery, view: ChildView, branch: Branch): ChildList {
    const held = branch[view];
    if (held) {
      return held;
    }
    const list: ChildList = {
      query: { ...query, limit: view === "working" ? query.limit : 10, subagentView: view },
    };
    branch[view] = list;
    list.observation = this.sessions.observeList(list.query, (snapshot) => {
      if (this.current(list)) {
        list.snapshot = snapshot;
        list.error = undefined;
        this.publish();
      }
    });
    void this.read(list);
    return list;
  }

  private async read(list: ChildList, offset?: number): Promise<void> {
    try {
      if (offset === undefined) {
        await list.observation?.refresh();
      } else {
        await this.sessions.refreshList({ ...list.query, offset, append: true });
      }
    } catch (error) {
      if (this.current(list)) {
        list.error = formatUiError(error);
        this.publish();
      }
    }
  }

  async refresh(): Promise<void> {
    await this.appending;
    if (this.current()) {
      await Promise.all(
        [...this.branches.values()].flatMap((branch) =>
          Object.values(branch).map((list) => this.read(list)),
        ),
      );
    }
  }

  async loadMore(): Promise<void> {
    if (this.appending) {
      return this.appending;
    }
    const list = this.more;
    if (!list || !this.current(list)) {
      return;
    }
    this.appending = Promise.resolve()
      .then(async () => {
        // An append during a managed replacement joins that read. Use its accepted cursor.
        if (list.snapshot?.loading) {
          await this.sessions.refreshList(list.query);
        }
        const offset = nextOffset(list);
        if (this.current(list) && !list.snapshot?.error && offset != null) {
          await this.read(list, offset);
        }
      })
      .finally(() => {
        this.appending = undefined;
        this.publish();
      });
    this.publish();
    return this.appending;
  }

  private publish(): void {
    if (this.applying || !this.current()) {
      return;
    }
    this.applying = true;
    const rows: SubagentsPanelChildrenSnapshot["rows"] = [];
    const seen = new Set([this.options.query.spawnedBy]);
    const retained = new Set<string>();
    const visit = (query: ChildQuery, depth: number) => {
      const parent = query.spawnedBy;
      retained.add(parent);
      const branch = this.branches.get(parent) ?? {};
      this.branches.set(parent, branch);
      const working = this.observe(query, "working", branch);
      // The first finished page is a bounded preview. It never holds up known working rows.
      if (working.snapshot?.result && !working.snapshot.error) {
        this.observe(query, "finished", branch);
      }
      // A rejected parent read withdraws its cached children, including the sibling window.
      if (Object.values(branch).some((list) => list.error || list.snapshot?.error)) {
        return;
      }
      for (const list of Object.values(branch)) {
        for (const session of list.snapshot?.result?.sessions ?? []) {
          if (!isSubagentsPanelSession(session) || seen.has(session.key)) {
            continue;
          }
          const workingNow = session.status === "queued" || isUnfinishedSubagent(session);
          if (workingNow !== (list.query.subagentView === "working")) {
            continue;
          }
          seen.add(session.key);
          rows.push({ session, depth });
          if (
            this.options.includeDescendants &&
            (session.childSessions?.length || session.hasActiveSubagentRun)
          ) {
            visit(childSessionListQuery(session.key), depth + 1);
          }
        }
      }
    };
    try {
      visit(this.options.query, 0);
      for (const [key, branch] of this.branches) {
        if (!retained.has(key)) {
          this.branches.delete(key);
          for (const list of Object.values(branch)) {
            list.observation?.dispose();
          }
        }
      }
    } finally {
      this.applying = false;
    }
    const root = this.branches.get(this.options.query.spawnedBy)!;
    const lists = [...this.branches.values()].flatMap((branch) => Object.values(branch));
    const pageable = lists.filter((list) => !list.snapshot?.error && nextOffset(list) != null);
    this.more = pageable.find((list) => list.query.subagentView === "working") ?? pageable[0];
    const error = lists.map((list) => list.error ?? list.snapshot?.error).find(Boolean) ?? null;
    const hasResult =
      Boolean(root.working?.snapshot?.result) &&
      (rows.length > 0 || Boolean(root.finished?.snapshot?.result));
    this.options.changed({
      rows,
      loading:
        !error &&
        (!hasResult ||
          Boolean(root.working?.snapshot?.loading) ||
          (!rows.length && Boolean(root.finished?.snapshot?.loading))),
      hasResult,
      hasMore: Boolean(this.more),
      hasMoreFinished: pageable.some((list) => list.query.subagentView === "finished"),
      hasCompleteRoster:
        !error &&
        !this.more &&
        lists.every(
          (list) =>
            list.snapshot?.result &&
            list.snapshot.readSucceeded !== false &&
            !list.snapshot.loading,
        ),
      loadingMore: Boolean(this.appending),
      error,
    });
  }

  dispose(): void {
    this.disposed = true;
    for (const branch of this.branches.values()) {
      for (const list of Object.values(branch)) {
        list.observation?.dispose();
      }
    }
    this.branches.clear();
  }
}
