import type { AgentItemEventData } from "../infra/agent-activity-events.js";

type CompletedCall = { toolCallId?: string; activity?: AgentItemEventData };
type StartOptions = { activity?: AgentItemEventData; hideWhileRunning?: boolean };
type ActivityNode = {
  id: string;
  started: boolean;
  parent?: ActivityNode;
  children: Set<ActivityNode>;
  shownChildren: number;
  shown: boolean;
  hideWhileRunning: boolean;
  replacedWhileRunning: boolean;
  startActivity?: AgentItemEventData;
  call?: CompletedCall;
};

function isVisibleActivity(activity: AgentItemEventData | undefined): boolean {
  return Boolean(
    activity && !activity.hideFromChannelProgress && !activity.suppressChannelProgress,
  );
}

export class ToolActivityPresentation {
  private readonly nodes = new Map<string, ActivityNode | null>();
  private readonly changed = new Set<ActivityNode>();

  private node(id: string): ActivityNode | null {
    if (!this.nodes.has(id)) {
      this.nodes.set(id, {
        id,
        started: false,
        children: new Set(),
        shownChildren: 0,
        shown: false,
        hideWhileRunning: false,
        replacedWhileRunning: false,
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
    node.replacedWhileRunning = false;
    const parent = parentId && parentId !== id ? this.node(parentId) : undefined;
    if (parent) {
      node.parent = parent;
      parent.children.add(node);
      parent.shownChildren += Number(node.shown);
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
      this.refresh(parent);
    }
  }

  private refresh(node: ActivityNode): void {
    for (let current: ActivityNode | undefined = node; current; current = current.parent) {
      const activity = current.call?.activity;
      if (
        current.shownChildren > 0 &&
        activity?.status === "completed" &&
        !activity.hideFromChannelProgress
      ) {
        this.changed.add(current);
      }
      const shown = current.shownChildren > 0 || isVisibleActivity(activity);
      if (shown === current.shown) {
        break;
      }
      if (current.parent) {
        current.parent.shownChildren += Number(shown) - Number(current.shown);
      }
      current.shown = shown;
    }
  }

  complete(call: CompletedCall): void {
    const node = call.toolCallId ? this.nodes.get(call.toolCallId) : undefined;
    if (node) {
      node.call = call;
      node.startActivity = undefined;
      node.replacedWhileRunning = false;
      this.refresh(node);
    }
  }

  resolveReplacedRunningItemId(childId: string): string | undefined {
    const node = this.nodes.get(childId);
    if (!node || node.call || !isVisibleActivity(node.startActivity)) {
      return undefined;
    }
    for (let current = node.parent; current; current = current.parent) {
      if (
        !current.call &&
        current.hideWhileRunning &&
        current.startActivity &&
        !current.startActivity.hideFromChannelProgress &&
        !current.replacedWhileRunning
      ) {
        current.replacedWhileRunning = true;
        return current.startActivity.itemId;
      }
    }
    return undefined;
  }

  isReplacedWhileRunning(id: string): boolean {
    return this.nodes.get(id)?.replacedWhileRunning === true;
  }

  resolveRunningProgressTargetId(id: string): string | undefined {
    const root = this.nodes.get(id);
    if (!root || root.call) {
      return undefined;
    }
    const queue = [...root.children];
    const visited = new Set<ActivityNode>([root]);
    const matches: ActivityNode[] = [];
    while (queue.length > 0) {
      const desc = queue.shift()!;
      if (visited.has(desc)) {
        continue;
      }
      visited.add(desc);
      if (!desc.call && !desc.hideWhileRunning && isVisibleActivity(desc.startActivity)) {
        matches.push(desc);
        if (matches.length > 1) {
          return undefined;
        }
      }
      for (const child of desc.children) {
        queue.push(child);
      }
    }
    return matches.length === 1 ? matches[0]!.id : undefined;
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
      }
    }
    this.changed.clear();
  }
}
