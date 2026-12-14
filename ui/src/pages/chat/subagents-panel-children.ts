import type { GatewaySessionRow } from "../../api/types.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { isSessionRunStateActive, isUnfinishedSubagent } from "../../lib/session-run-state.ts";
import { childSessionListQuery } from "../../lib/sessions/child-session-data.ts";
import type { SessionCapability, SessionListSnapshot } from "../../lib/sessions/index.ts";
import { isShallowEqualSessionRow } from "../../lib/sessions/session-row-equality.ts";
import { isSubagentsPanelSession } from "./chat-spawned-subagent.ts";

type ChildQuery = ReturnType<typeof childSessionListQuery> & { agentId?: string };
export type ChildView = "working" | "finished";
type ChildList = {
  query: ChildQuery & { subagentView: ChildView };
  snapshot?: SessionListSnapshot;
  observation?: ReturnType<SessionCapability["observeList"]>;
  error?: string;
  retryContinuation?: boolean;
  verifyThrough?: number;
  requestedRows?: number;
  previousPrefix?: readonly GatewaySessionRow[];
  handoff?: { after: number; visible: Set<string>; departed?: GatewaySessionRow[] };
  covering?: Promise<void>;
  retryCoverage?: boolean;
};
type Branch = {
  key: string;
  parent?: Branch;
  sessionId?: string;
  initialRows?: Partial<Record<ChildView, number>>;
  windows: Partial<Record<ChildView, ChildList>>;
  refreshing?: Promise<void>;
  conflictingRows?: boolean;
  absence?: { confirmed: boolean; window?: ChildList };
};

type RevealedDepth = { sessionId?: string; limits: Partial<Record<ChildView, number>> };
export type SubagentsPanelDepths = ReadonlyMap<string, RevealedDepth>;

function rememberDepth(branch: Branch, saved: Map<string, RevealedDepth>): void {
  const limits = { ...branch.initialRows };
  for (const list of Object.values(branch.windows)) {
    if (list.requestedRows !== undefined && list.requestedRows > list.query.limit) {
      limits[list.query.subagentView] = Math.max(
        limits[list.query.subagentView] ?? 0,
        list.requestedRows,
      );
    }
  }
  if (Object.keys(limits).length) {
    saved.set(branch.key, { sessionId: branch.sessionId, limits });
  }
}

// Windows can publish opposite sides of a transition in either order. Never
// merge run fields across session generations or draw Stop from an ambiguous row.
function branchRows(branch: Branch): { rows: readonly GatewaySessionRow[]; conflict: boolean } {
  const visible = (list?: ChildList) => {
    const result = list?.snapshot?.result;
    const handoff = list?.handoff;
    return result && handoff
      ? { ...result, sessions: result.sessions.filter((row) => handoff.visible.has(row.key)) }
      : result;
  };
  const working = visible(branch.windows.working);
  const finished = visible(branch.windows.finished);
  if (!working?.sessions.length || !finished?.sessions.length) {
    return {
      rows: working?.sessions.length ? working.sessions : (finished?.sessions ?? []),
      conflict: false,
    };
  }
  const remaining = new Map(finished.sessions.map((row) => [row.key, row]));
  const rows: GatewaySessionRow[] = [];
  let conflict = false;
  for (const row of working.sessions) {
    const other = remaining.get(row.key);
    if (!other) {
      rows.push(row);
      continue;
    }
    remaining.delete(row.key);
    const at = row.snapshotAt ?? working.ts;
    const otherAt = other.snapshotAt ?? finished.ts;
    const sampleOrder = at - otherAt;
    const order =
      row.sessionId && row.sessionId === other.sessionId
        ? Math.max(at, row.updatedAt ?? at) - Math.max(otherAt, other.updatedAt ?? otherAt) ||
          sampleOrder ||
          (row.updatedAt != null && other.updatedAt != null
            ? row.updatedAt - other.updatedAt
            : 0) ||
          working.ts - finished.ts
        : sampleOrder || working.ts - finished.ts;
    if (order || row === other || isShallowEqualSessionRow(row, other)) {
      rows.push(order < 0 ? other : row);
    } else {
      conflict = true;
    }
  }
  for (const row of remaining.values()) {
    rows.push(row);
  }
  return { rows, conflict };
}

export type SubagentsPanelChildrenSnapshot = {
  rows: Array<{ session: GatewaySessionRow; depth: number; parentKey: string }>;
  loading: boolean;
  hasResult: boolean;
  nextPageViews: readonly ChildView[];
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

function completeWindow(list: ChildList): boolean {
  return (
    Boolean(list.snapshot?.result) &&
    list.snapshot?.readSucceeded !== false &&
    !list.snapshot?.loading &&
    !list.error &&
    list.verifyThrough === undefined &&
    nextOffset(list) == null
  );
}

/** Observe working families first; each explicit continuation extends one managed window. */
export class SubagentsPanelChildren {
  private readonly branches = new Map<string, Branch>();
  // Only explicit page depth survives an off-page handoff; dormant rows keep no observers.
  private readonly revealed: Map<string, RevealedDepth>;
  private presented = new Set<string>();
  private applying = false;
  private disposed = false;
  private more: Partial<Record<ChildView, ChildList>> = {};
  private appending?: { list: ChildList; done: Promise<void> };
  private retry?: ChildList;

  constructor(
    private readonly sessions: SessionCapability,
    private readonly options: {
      query: ChildQuery;
      includeDescendants: boolean;
      revealedDepths?: SubagentsPanelDepths;
      isCurrent: () => boolean;
      changed: (snapshot: SubagentsPanelChildrenSnapshot) => void;
    },
  ) {
    this.revealed = new Map(options.revealedDepths);
  }

  revealedDepths(): SubagentsPanelDepths {
    const saved = new Map(this.revealed);
    for (const branch of this.branches.values()) {
      rememberDepth(branch, saved);
    }
    return saved;
  }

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

  private readonly recoverablePage = (list: ChildList) =>
    Boolean(
      list.snapshot?.retryableError &&
      (list.query.spawnedBy !== this.options.query.spawnedBy ||
        list.query.subagentView === "finished" ||
        list.snapshot.result),
    );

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
        const previous = list.snapshot;
        list.snapshot = snapshot;
        if (!snapshot.loading) {
          list.error = snapshot.error ?? undefined;
          if (!list.error) {
            list.retryContinuation = false;
            if (
              snapshot.pagination?.prefixSampledAt !== undefined &&
              snapshot.pagination !== previous?.pagination
            ) {
              list.previousPrefix = previous?.result?.sessions;
            }
            this.confirmHandoff(list);
            this.checkDepartures(branch, list, previous);
          }
          void this.coverDepartures(list);
        }
        this.publish();
      }
    });
    void this.read(list, undefined, branch.initialRows?.[view]);
    return list;
  }

  private coveringSample(list: ChildList): number | undefined {
    const page = list.snapshot?.pagination;
    return page && (!page.hasMore || page.count >= (list.requestedRows ?? list.query.limit))
      ? page.prefixSampledAt
      : undefined;
  }

  private confirmHandoff(list: ChildList): void {
    const handoff = list.handoff;
    if (!handoff) {
      return;
    }
    const sample = this.coveringSample(list);
    if (sample === undefined || sample < handoff.after) {
      return;
    }
    if (sample === handoff.after) {
      // A replay cannot establish absence or revive a previously held run. A
      // newly returned row in the other group positively identifies its move.
      if (!list.previousPrefix || !handoff.departed) {
        return;
      }
      const held = new Set(list.previousPrefix.map((row) => row.key));
      const rows = new Map(list.snapshot?.result?.sessions.map((row) => [row.key, row]));
      if (
        !handoff.departed.every((prior) => {
          const next = rows.get(prior.key);
          return (
            !held.has(prior.key) &&
            next &&
            next.sessionId &&
            next.sessionId === prior.sessionId &&
            (next.status === "queued" || isUnfinishedSubagent(next)) ===
              (list.query.subagentView === "working")
          );
        })
      ) {
        return;
      }
    }
    list.handoff = undefined;
    list.retryCoverage = false;
  }

  private checkDepartures(branch: Branch, list: ChildList, previous?: SessionListSnapshot): void {
    const before = previous?.result;
    const after = list.snapshot?.result;
    const other = branch.windows[list.query.subagentView === "working" ? "finished" : "working"];
    if (
      !before?.sessions.length ||
      !after ||
      before === after ||
      !completeWindow(list) ||
      !other ||
      (this.coveringSample(other) ?? -Infinity) > after.ts
    ) {
      return;
    }
    const present = new Set(after.sessions.map((row) => row.key));
    const departed = before.sessions.filter((row) => !present.has(row.key));
    if (!departed.length) {
      return;
    }
    // One source window bounds the evidence retained for equal-time replies.
    // Overlapping departures instead require a newer covering prefix.
    if (other.handoff) {
      other.handoff.departed = undefined;
    }
    const handoff = (other.handoff ??= {
      after: after.ts,
      visible: new Set(other.snapshot?.result?.sessions.map((session) => session.key)),
      departed,
    });
    handoff.after = Math.max(handoff.after, after.ts);
    for (const row of departed) {
      handoff.visible.delete(row.key);
      const descendant = this.branches.get(row.key);
      if (descendant?.parent === branch) {
        descendant.absence = { confirmed: false, window: other };
      }
    }
    this.confirmHandoff(other);
    void this.coverDepartures(other);
  }

  // A departure gets one automatic offset-zero read of the held window. Only
  // its Gateway sample can confirm the held window; an older reply exposes Retry.
  private coverDepartures(list: ChildList, retry = false): Promise<void> | undefined {
    if (
      list.covering ||
      !list.handoff ||
      !list.snapshot?.result ||
      list.snapshot.loading ||
      !this.current(list) ||
      (!retry && (list.error || list.retryCoverage))
    ) {
      return list.covering;
    }
    list.retryCoverage = false;
    list.covering = Promise.resolve()
      .then(async () => {
        if (this.current(list) && list.handoff && !list.snapshot?.loading) {
          await this.read(list, undefined, list.requestedRows);
          list.retryCoverage = Boolean(list.handoff);
        }
      })
      .finally(() => {
        list.covering = undefined;
        if (this.current(list)) {
          this.publish();
        }
      });
    return list.covering;
  }

  private async read(list: ChildList, offset?: number, minimumRows?: number): Promise<void> {
    try {
      if (offset === undefined) {
        if (minimumRows !== undefined) {
          list.verifyThrough = minimumRows;
        }
        await list.observation?.refresh(
          list.verifyThrough === undefined ? undefined : { minimumRows: list.verifyThrough },
        );
        const page = list.snapshot?.pagination ?? list.snapshot?.result;
        if (
          list.verifyThrough !== undefined &&
          this.current(list) &&
          !list.error &&
          list.snapshot?.readSucceeded !== false &&
          page &&
          (page.count >= list.verifyThrough || nextOffset(list) === null)
        ) {
          list.verifyThrough = undefined;
          if (!this.appending) {
            this.publish();
          }
        }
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
        this.publish();
      }));
  }

  async refresh(): Promise<void> {
    await this.appending?.done;
    if (this.current()) {
      const branches = [...this.branches.values()];
      await Promise.all(branches.map((branch) => this.refreshBranch(branch)));
      const coveringReads = branches
        .flatMap((branch) => Object.values(branch.windows))
        .map((list) => list.covering)
        .filter((read) => read !== undefined);
      await Promise.all(coveringReads);
    }
  }

  isRevalidating(parentKey: string): boolean {
    const branch = this.branches.get(parentKey);
    return Boolean(
      branch &&
      (!this.presented.has(parentKey) ||
        branch.refreshing ||
        Object.values(branch.windows).some(
          (list) => list.covering !== undefined || list.snapshot?.loading === true,
        )),
    );
  }

  awaitsBranchAbsence(key: string): boolean {
    return this.branches.has(key) && !this.presented.has(key);
  }

  repairMissingChild(parentKey: string, containingParent?: string): boolean {
    if (!this.current() || this.appending) {
      return false;
    }
    const branch = this.branches.get(parentKey);
    if (branch && this.presented.has(parentKey)) {
      if (
        !branch.windows.finished ||
        this.isRevalidating(parentKey) ||
        !Object.values(branch.windows).every(completeWindow)
      ) {
        return false;
      }
      void this.refreshBranch(branch);
      return true;
    }
    // A previously childless coordinator has no child observations. Its own
    // containing window can publish the new links that establish this branch.
    const containing = containingParent ? this.branches.get(containingParent) : undefined;
    const list = Object.values(containing?.windows ?? {}).find((window) =>
      window.snapshot?.result?.sessions.some((row) => row.key === parentKey),
    );
    if (!list || list.error || list.snapshot?.loading) {
      return false;
    }
    void this.read(list);
    return true;
  }

  async retryPage(): Promise<void> {
    const list = this.retry;
    if (list && this.current(list)) {
      if (list.handoff && list.retryCoverage) {
        await this.coverDepartures(list, true);
      } else if (list.retryContinuation || list.verifyThrough !== undefined) {
        await this.continuePage(list);
      } else {
        await this.read(list);
      }
    }
  }

  async loadMore(view: ChildView): Promise<void> {
    const list = this.more[view];
    if (list) {
      await this.continuePage(list);
    }
  }

  private async continuePage(list: ChildList): Promise<void> {
    if (this.appending) {
      const pending = this.appending;
      await pending.done;
      if (pending.list !== list && this.current(list)) {
        return this.continuePage(list);
      }
      return;
    }
    const done = Promise.resolve()
      .then(async () => {
        if (list.snapshot?.loading) {
          await this.sessions.refreshList(list.query);
        }
        if (!this.current(list)) {
          return;
        }
        if (list.verifyThrough !== undefined) {
          // The append may have consumed the last cursor before its covering
          // read failed. Retry that demand even when the cursor is now null.
          await this.read(list, undefined, list.verifyThrough);
          return;
        }
        const offset = nextOffset(list);
        if (offset == null) {
          return;
        }
        const before = list.snapshot?.pagination;
        const wanted = (before?.count ?? offset) + list.query.limit;
        list.requestedRows = Math.max(
          list.requestedRows ?? 0,
          Math.min(wanted, before?.totalCount ?? wanted),
        );
        // Equal counts can mask a replacement before the cursor. Read the last
        // requested window as one authoritative prefix before declaring it complete.
        if (
          offset === 0 ||
          (before?.totalCount !== undefined && offset + list.query.limit >= before.totalCount)
        ) {
          await this.read(list, undefined, wanted);
        } else {
          await this.read(list, offset);
          const after = list.snapshot?.pagination;
          if (
            this.current(list) &&
            !list.error &&
            (after?.hasMore === false || after?.totalCount !== before?.totalCount)
          ) {
            await this.read(list, undefined, wanted);
          }
        }
        list.retryContinuation = Boolean(list.error);
      })
      .finally(() => {
        this.appending = undefined;
        this.publish();
      });
    this.appending = { list, done };
    this.publish();
    return done;
  }

  private publish(): void {
    if (this.applying || !this.current()) {
      return;
    }
    this.applying = true;
    const rows: SubagentsPanelChildrenSnapshot["rows"] = [];
    const seen = new Set([this.options.query.spawnedBy]);
    const retained = new Set<string>();
    let conflictingRows = false;
    const visit = (query: ChildQuery, depth: number, owner?: Branch, sessionId?: string) => {
      const parent = query.spawnedBy;
      retained.add(parent);
      const depthReceipt = this.revealed.get(parent);
      let branch = this.branches.get(parent);
      if (branch?.sessionId && sessionId && branch.sessionId !== sessionId) {
        this.release(branch);
        branch = undefined;
      }
      branch ??= {
        key: parent,
        sessionId,
        windows: {},
        initialRows:
          depthReceipt && depthReceipt.sessionId === sessionId ? depthReceipt.limits : undefined,
      };
      this.revealed.delete(parent);
      branch.sessionId = sessionId;
      branch.parent = owner;
      branch.absence = undefined;
      this.branches.set(parent, branch);
      const working = this.observe(query, "working", branch);
      // The first finished page is a bounded preview. It never holds up known working rows.
      if (working.snapshot?.result && !working.error) {
        this.observe(query, "finished", branch);
      }
      if (Object.values(branch.windows).some((list) => list.error && !this.recoverablePage(list))) {
        return;
      }
      const children = branchRows(branch);
      if (children.conflict && !branch.conflictingRows) {
        branch.conflictingRows = true;
        void this.refreshBranch(branch);
      } else if (!children.conflict && !branch.refreshing) {
        branch.conflictingRows = false;
      }
      conflictingRows ||= branch.conflictingRows === true;
      for (const session of children.rows) {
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
          visit(childSessionListQuery(session.key), depth + 1, branch, session.sessionId);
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
    this.presented = retained;
    const root = this.branches.get(this.options.query.spawnedBy)!.windows;
    const lists = [...retained].flatMap((key) => Object.values(this.branches.get(key)!.windows));
    const pageable = lists.filter(
      (list) =>
        !list.error &&
        list.snapshot?.result &&
        (list.verifyThrough !== undefined || nextOffset(list) != null),
    );
    this.more = {};
    for (const list of pageable) {
      this.more[list.query.subagentView] ??= list;
    }
    const failures = lists.filter((list) => list.error);
    const failedRead = failures.find((list) => !this.recoverablePage(list));
    this.retry = failures.find(this.recoverablePage) ?? lists.find((list) => list.retryCoverage);
    const error = failedRead?.error ?? null;
    const pageError =
      this.retry?.error ??
      (this.retry?.retryCoverage ? t("chat.subagentsPanel.rosterOutdated") : null);
    const covering = lists.some(
      (list) => list.handoff !== undefined || list.covering !== undefined,
    );
    const hasResult =
      Boolean(root.working?.snapshot?.result) &&
      (rows.length > 0 ||
        (!covering && Boolean(root.finished?.snapshot?.result)) ||
        Boolean(pageError));
    const complete =
      !conflictingRows &&
      !error &&
      !pageError &&
      !pageable.length &&
      !this.appending &&
      this.branches.size === retained.size &&
      !covering &&
      lists.every(completeWindow);
    if (complete) {
      this.revealed.clear();
    }
    this.options.changed({
      rows,
      hasResult,
      error,
      pageError,
      nextPageViews: (["working", "finished"] as const).filter((view) => this.more[view]),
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
      if (parent.conflictingRows) {
        return;
      }
      const windows = Object.values(parent.windows);
      const failed = windows.filter((list) => list.error);
      if (
        (failed.length && failed.every(this.recoverablePage)) ||
        (!failed.length && windows.some((list) => list.snapshot?.readSucceeded === false))
      ) {
        return;
      }
      if (branch.absence?.window) {
        if (!failed.length && branch.absence.window.handoff) {
          return;
        }
        branch.absence.confirmed = true;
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
    if (
      parent &&
      branch.sessionId &&
      Object.values(parent.windows).some((list) => !list.error && nextOffset(list) != null)
    ) {
      rememberDepth(branch, this.revealed);
    }
    this.release(branch);
  }

  private release(branch: Branch): void {
    this.branches.delete(branch.key);
    for (const list of Object.values(branch.windows)) {
      list.observation?.dispose();
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const branch of this.branches.values()) {
      this.release(branch);
    }
    this.revealed.clear();
    this.presented.clear();
  }
}
