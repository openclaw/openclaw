import type { AgentItemEventData } from "../infra/agent-activity-events.js";

type CompletedCall = { toolCallId?: string; activity?: AgentItemEventData };
type StartOptions = { activity?: AgentItemEventData; hideWhileRunning?: boolean };
type ActivityNode = {
  started: boolean;
  parent?: ActivityNode;
  children: Set<ActivityNode>;
  shownChildren: number;
  shownRunningChildren: number;
  shown: boolean;
  shownWhileRunning: boolean;
  hideWhileRunning: boolean;
  startActivity?: AgentItemEventData;
  hiddenWhileRunning?: boolean;
  call?: CompletedCall;
};

function isVisibleActivity(activity: AgentItemEventData | undefined): boolean {
  return Boolean(
    activity && !activity.hideFromChannelProgress && !activity.suppressChannelProgress,
  );
}

function shouldHideRunning(node: ActivityNode): boolean {
  return Boolean(
    !node.call &&
    node.hideWhileRunning &&
    (node.shownRunningChildren > 0 || node.shownChildren > 0) &&
    node.startActivity &&
    !node.startActivity.hideFromChannelProgress &&
    !node.hiddenWhileRunning,
  );
}

export class ToolActivityPresentation {
  private readonly nodes = new Map<string, ActivityNode | null>();
  private readonly changed = new Set<ActivityNode>();

  private node(id: string): ActivityNode | null {
    if (!this.nodes.has(id)) {
      this.nodes.set(id, {
        started: false,
        children: new Set(),
        shownChildren: 0,
        shownRunningChildren: 0,
        shown: false,
        shownWhileRunning: false,
        hideWhileRunning: false,
      });
    }
    return this.nodes.get(id)!;
  }

  start(id: string, parentId?: string, options?: StartOptions): void {
    const node = this.node(id);
    if (!node) {
      return;
    }
    if (node.started) {
      this.detach(node);
      for (const child of node.children) {
        this.detach(child);
      }
      this.changed.delete(node);
      this.nodes.set(id, null);
      return;
    }
    node.started = true;
    node.startActivity = options?.activity;
    node.hideWhileRunning = options?.hideWhileRunning === true;
    const parent = parentId && parentId !== id ? this.node(parentId) : undefined;
    if (parent) {
      node.parent = parent;
      parent.children.add(node);
      parent.shownChildren += Number(node.shown);
      parent.shownRunningChildren += Number(node.shownWhileRunning);
      let ancestor: ActivityNode | undefined = node.children.size > 0 ? parent : undefined;
      while (ancestor && ancestor !== node) {
        ancestor = ancestor.parent;
      }
      if (ancestor) {
        let member = node;
        do {
          const next = member.parent!;
          this.detach(member);
          member = next;
        } while (member !== node);
      }
    }
    this.refresh(node);
  }

  private detach(node: ActivityNode): void {
    const parent = node.parent;
    if (parent) {
      node.parent = undefined;
      parent.children.delete(node);
      parent.shownChildren -= Number(node.shown);
      parent.shownRunningChildren -= Number(node.shownWhileRunning);
      this.refresh(parent);
    }
  }

  private refresh(node: ActivityNode): void {
    for (let current: ActivityNode | undefined = node; current; current = current.parent) {
      const activity = current.call?.activity;
      if (
        (current.shownChildren > 0 &&
          activity?.status === "completed" &&
          !activity.hideFromChannelProgress) ||
        shouldHideRunning(current)
      ) {
        this.changed.add(current);
      }
      const shown = current.shownChildren > 0 || isVisibleActivity(activity);
      const shownWhileRunning =
        current.shownRunningChildren > 0 || (!activity && isVisibleActivity(current.startActivity));
      if (shown === current.shown && shownWhileRunning === current.shownWhileRunning) {
        break;
      }
      if (current.parent) {
        current.parent.shownChildren += Number(shown) - Number(current.shown);
        current.parent.shownRunningChildren +=
          Number(shownWhileRunning) - Number(current.shownWhileRunning);
      }
      current.shown = shown;
      current.shownWhileRunning = shownWhileRunning;
    }
  }

  complete(call: CompletedCall): void {
    const node = call.toolCallId ? this.nodes.get(call.toolCallId) : undefined;
    if (node) {
      node.call = call;
      node.startActivity = undefined;
      node.hiddenWhileRunning = false;
      this.refresh(node);
    }
  }

  isHiddenWhileRunning(id: string): boolean {
    return this.nodes.get(id)?.hiddenWhileRunning === true;
  }

  *drain(): Iterable<AgentItemEventData> {
    for (const node of this.changed) {
      const call = node.call;
      if (
        node.shownChildren > 0 &&
        call?.activity?.status === "completed" &&
        !call.activity.hideFromChannelProgress
      ) {
        call.activity = { ...call.activity, hideFromChannelProgress: true };
        yield call.activity;
      } else if (shouldHideRunning(node) && node.startActivity) {
        node.hiddenWhileRunning = true;
        yield { ...node.startActivity, phase: "update", hideFromChannelProgress: true };
      }
    }
    this.changed.clear();
  }
}
