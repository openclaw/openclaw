import type { GatewaySessionRow } from "../../api/types.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import { childSessionListQuery } from "../../lib/sessions/child-session-data.ts";
import type { SessionCapability, SessionListSnapshot } from "../../lib/sessions/index.ts";
import { isSubagentsPanelSession } from "./chat-spawned-subagent.ts";

type ChildQuery = ReturnType<typeof childSessionListQuery> & { agentId?: string };
type ChildView = "working" | "finished";
type ChildList = {
  query: ChildQuery & { subagentView: ChildView };
  snapshot?: SessionListSnapshot;
  observation?: ReturnType<SessionCapability["observeList"]>;
  error?: string;
  requestedOffset?: number;
};
type Branch = {
  key: string;
  parent?: Branch;
  windows: Partial<Record<ChildView, ChildList>>;
  refreshing?: Promise<void>;
  absence?: { confirmed: boolean };
};

function recoverablePage(list: ChildList) {
  return (
    list.snapshot?.retryableError &&
    (list.query.subagentView === "finished" || Boolean(list.snapshot.result))
  );
}

export type SubagentsPanelChildrenSnapshot = {
  rows: Array<{ session: GatewaySessionRow; depth: number; parentKey: string }>;
  loading: boolean;
  hasResult: boolean;
  nextPageView?: ChildView;
  pageError: string | null;
  hasCompleteRoster: boolean;
  loadingMore: boolean;
  error: string | null;
};

function nextOffset(list: ChildList) {
  const page = list.snapshot?.pagination ?? list.snapshot?.result;
  if (!page) {
    return null;
  }
  if (page.hasMore) {
    return page.nextOffset ?? page.count;
  }
  // A row can move ahead of the preceding offset while the user pages.
  return page.totalCount !== undefined && page.count < page.totalCount ? 0 : null;
}

/** Observe working families first; each explicit continuation extends one managed window. */
export class SubagentsPanelChildren {
  private readonly branches = new Map<string, Branch>();
  private applying = false;
  private disposed = false;
  private more?: ChildList;
  private appending?: Promise<void>;
  private retry?: ChildList;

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
      (!list || this.branches.get(list.query.spawnedBy)?.windows[list.query.subagentView] === list)
    );
  }

  private observe(query: ChildQuery, view: ChildView, branch: Branch): ChildList {
    const held = branch.windows[view];
    if (held) {
      return held;
    }
    const list: ChildList = {
      query: { ...query, limit: view === "working" ? query.limit : 10, subagentView: view },
    };
    branch.windows[view] = list;
    list.observation = this.sessions.observeList(list.query, (snapshot) => {
      if (this.current(list)) {
        list.snapshot = snapshot;
        if (!snapshot.loading) {
          list.error = snapshot.error ?? undefined;
          if (!list.error) {
            list.requestedOffset = undefined;
          }
        }
        this.publish();
      }
    });
    void this.read(list);
    return list;
  }

  private async read(list: ChildList, offset?: number): Promise<void> {
    list.requestedOffset = offset;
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

  private refreshBranch(branch: Branch): Promise<void> {
    // Siblings disappearing in one publication share one covering read.
    return (branch.refreshing ??= Promise.resolve()
      .then(async () => {
        if (this.current() && this.branches.get(branch.key) === branch) {
          await Promise.all(Object.values(branch.windows).map((list) => this.read(list)));
        }
      })
      .finally(() => {
        branch.refreshing = undefined;
      }));
  }

  async refresh(): Promise<void> {
    await this.appending;
    if (this.current()) {
      await Promise.all([...this.branches.values()].map((branch) => this.refreshBranch(branch)));
    }
  }

  async retryPage(): Promise<void> {
    if (this.retry && this.current(this.retry)) {
      await this.read(this.retry, this.retry.requestedOffset);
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
        if (!this.current(list) || list.error || offset == null) {
          return;
        }
        const preceding = list.snapshot?.pagination;
        const wanted = (preceding?.count ?? offset) + list.query.limit;
        if (offset > 0) {
          await this.read(list, offset);
        }
        if (!this.current(list) || list.error) {
          return;
        }
        const page = list.snapshot?.pagination;
        if (
          nextOffset(list) === 0 ||
          (preceding?.totalCount !== undefined && page?.totalCount !== preceding.totalCount)
        ) {
          // A changed total can hide a skipped row even when the distinct count
          // happens to match. Replace the prefix once before trusting its cursor.
          await this.read(list);
          const next = nextOffset(list);
          if (this.current(list) && !list.error && next != null && next > 0 && next < wanted) {
            await this.read(list, next);
          }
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
    const visit = (query: ChildQuery, depth: number, owner?: Branch) => {
      const parent = query.spawnedBy;
      retained.add(parent);
      const branch: Branch = this.branches.get(parent) ?? { key: parent, windows: {} };
      branch.parent = owner;
      branch.absence = undefined;
      this.branches.set(parent, branch);
      const working = this.observe(query, "working", branch);
      // The first finished page is a bounded preview. It never holds up known working rows.
      if (working.snapshot?.result && !working.error) {
        this.observe(query, "finished", branch);
      }
      if (Object.values(branch.windows).some((list) => list.error && !recoverablePage(list))) {
        return;
      }
      for (const list of Object.values(branch.windows)) {
        for (const session of list.snapshot?.result?.sessions ?? []) {
          if (!isSubagentsPanelSession(session) || seen.has(session.key)) {
            continue;
          }
          // Accepted rows can settle before the working and finished windows revalidate.
          seen.add(session.key);
          rows.push({ session, depth, parentKey: parent });
          // A live worker sets the activity flag for its own run. An idle
          // coordinator can still announce a working child before links arrive.
          if (
            this.options.includeDescendants &&
            (session.childSessions?.length ||
              (session.hasActiveSubagentRun && !isSessionRunStateActive(session)))
          ) {
            visit(childSessionListQuery(session.key), depth + 1, branch);
          }
        }
      }
    };
    try {
      visit(this.options.query, 0);
      for (const [key, branch] of this.branches) {
        if (!retained.has(key)) {
          this.retireAbsent(branch, retained);
        }
      }
    } finally {
      this.applying = false;
    }
    const root = this.branches.get(this.options.query.spawnedBy)!.windows;
    const lists = [...retained].flatMap((key) => Object.values(this.branches.get(key)!.windows));
    const pageable = lists.filter((list) => !list.error && nextOffset(list) != null);
    this.more = pageable.find((list) => list.query.subagentView === "working") ?? pageable[0];
    const failures = lists.filter((list) => list.error);
    const failedRead = failures.find((list) => !recoverablePage(list));
    this.retry = failures.find(recoverablePage);
    const error = failedRead?.error ?? null;
    const pageError = this.retry?.error ?? null;
    const hasResult =
      Boolean(root.working?.snapshot?.result) &&
      (rows.length > 0 || Boolean(root.finished?.snapshot?.result) || Boolean(pageError));
    const complete =
      !error &&
      !pageError &&
      !this.more &&
      lists.every(
        (list) =>
          list.snapshot?.result && list.snapshot.readSucceeded !== false && !list.snapshot.loading,
      );
    this.options.changed({
      rows,
      hasResult,
      error,
      pageError,
      nextPageView: this.more?.query.subagentView,
      loadingMore: Boolean(this.appending) || Boolean(this.retry?.snapshot?.loading),
      loading:
        !error &&
        (!hasResult ||
          Boolean(root.working?.snapshot?.loading) ||
          (!rows.length && Boolean(root.finished?.snapshot?.loading))),
      hasCompleteRoster: complete,
    });
  }

  private retireAbsent(branch: Branch, present: ReadonlySet<string>): void {
    let parent = branch.parent;
    while (parent && !present.has(parent.key)) {
      parent = parent.parent;
    }
    if (parent) {
      const windows = Object.values(parent.windows);
      const failed = windows.filter((list) => list.error);
      if (
        (failed.length && failed.every(recoverablePage)) ||
        (!failed.length && windows.some((list) => list.snapshot?.readSucceeded === false))
      ) {
        return;
      }
      if (!failed.length && !branch.absence?.confirmed) {
        // Working and finished can replace their windows in either order.
        // Keep expanded descendants until the parent confirms their absence.
        if (!branch.absence) {
          const absence = { confirmed: false };
          branch.absence = absence;
          const covering = parent;
          void this.refreshBranch(covering).then(() => {
            if (this.current() && branch.absence === absence) {
              if (
                Object.values(covering.windows).every(
                  (list) =>
                    list.snapshot?.result &&
                    list.snapshot.readSucceeded !== false &&
                    !list.snapshot.loading &&
                    !list.error,
                )
              ) {
                absence.confirmed = true;
              } else {
                branch.absence = undefined;
              }
              this.publish();
            }
          });
        }
        return;
      }
    }
    this.branches.delete(branch.key);
    for (const list of Object.values(branch.windows)) {
      list.observation?.dispose();
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const branch of this.branches.values()) {
      for (const list of Object.values(branch.windows)) {
        list.observation?.dispose();
      }
    }
    this.branches.clear();
  }
}
