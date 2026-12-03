import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import { codexNativeSubagentRunId } from "./native-subagent-assignment.js";
import type {
  ChildState,
  ParentOwner,
  ParentState,
  SubmissionCustody,
} from "./native-subagent-monitor-types.js";
import type { CodexNativeSubagentNotification } from "./native-subagent-notification.js";
import type {
  NativeSubagentSubmissionCall,
  NativeSubmissionCallDependencies,
} from "./native-subagent-submission-call.js";
import { isJsonObject, type CodexServerNotification } from "./protocol.js";

type ReceiptParent = Readonly<{
  parentThreadId: string;
  deliveryReceipts: CodexNativeSubagentDeliveryReceipts;
}>;
type KnownReceiptChild<Parent extends ReceiptParent> = Readonly<{
  parent: Parent;
  deliveryReceipts: CodexNativeSubagentDeliveryReceipts;
  agentPaths: Set<string>;
}>;
export function buildCodexNativeSubagentAgentPathKey(
  parentThreadId: string,
  agentPath: string,
): string {
  return `${parentThreadId}\0${agentPath}`;
}

export function registerCodexNativeSubagentReceiptAlias<Parent extends ReceiptParent>(params: {
  state: Parent;
  childThreadId: string;
  agentPath: string;
  known: KnownReceiptChild<Parent> | undefined;
  aliases: Map<string, string>;
}): string[] {
  const { state, childThreadId, agentPath, known, aliases } = params;
  if (known?.parent !== state) {
    return [];
  }
  const key = buildCodexNativeSubagentAgentPathKey(state.parentThreadId, agentPath);
  const existingChild = aliases.get(key);
  if (existingChild && existingChild !== childThreadId) {
    embeddedAgentLog.warn("Ignoring conflicting Codex native subagent agent path", {
      parentThreadId: state.parentThreadId,
      agentPath,
      existingChildThreadId: existingChild,
      attemptedChildThreadId: childThreadId,
    });
    return [];
  }
  aliases.set(key, childThreadId);
  known.agentPaths.add(agentPath);
  return known.deliveryReceipts.addAlias(childThreadId, agentPath);
}

export function ownsSubmission(custody: SubmissionCustody, child: ChildState): boolean {
  return custody.promotedChild
    ? custody.promotedChild === child
    : codexNativeSubagentRunId(custody.receipt.childThreadId, custody.receipt.submissionId) ===
        child.runId;
}

export function acknowledgedWaitChild(
  state: ParentState,
  owner: ParentOwner,
  id: string,
  lookup: Pick<NativeSubmissionCallDependencies, "knownChildren" | "currentChild">,
  pending: ReadonlyMap<string, SubmissionCustody> | undefined,
  calls: ReadonlyMap<string, NativeSubagentSubmissionCall> | undefined,
): ChildState | undefined {
  const known = lookup.knownChildren.get(id);
  const child = lookup.currentChild(id);
  if (
    known?.parent !== state ||
    known.pendingTurns.length ||
    !child?.terminal ||
    !child.nativeTurnId ||
    known.assignment.nativeTurnId !== child.nativeTurnId ||
    (known.turnId && known.turnId !== child.nativeTurnId) ||
    child.nativeParentThreadId !== state.parentThreadId ||
    child.pendingCompletion?.status !== "succeeded"
  ) {
    return undefined;
  }
  let acknowledged = false;
  for (const entry of pending?.values() ?? []) {
    if (entry.receipt.childThreadId !== id) {
      continue;
    }
    if (entry.phase === "captured" || entry.phase === "detached") {
      return undefined;
    }
    if (
      entry.phase === "promoting" &&
      entry.owner === owner &&
      entry.receipt.submissionId === child.nativeTurnId &&
      ownsSubmission(entry, child)
    ) {
      acknowledged = true;
    }
  }
  for (const call of calls?.values() ?? []) {
    if (!call.closed && call.targets.some((target) => target.childThreadId === id)) {
      return undefined;
    }
  }
  return acknowledged ? child : undefined;
}

type Receipt = { agentPath: string; result?: string; contextual: boolean; runId?: string };
type Outcome = {
  paths: Set<string>;
  result?: string;
  received: boolean;
  receiptResults: Set<string | undefined>;
};

/** Correlates native receipts with immutable assignments while a parent is registered. */
export class CodexNativeSubagentDeliveryReceipts {
  private readonly seen = new Set<string>();
  private readonly pending: Receipt[] = [];
  private readonly outcomes = new Map<string, Outcome>();
  private readonly waits = new WeakMap<
    ParentOwner,
    Map<string, Map<string, { child: ChildState; turnId: string }>>
  >();

  observeWait(
    notification: CodexServerNotification,
    resolveOwner: () => ParentOwner | undefined,
    current: (owner: ParentOwner, threadId: string) => ChildState | undefined,
  ): Map<string, ChildState> | undefined {
    if (notification.method !== "item/started" && notification.method !== "item/completed") {
      return undefined;
    }
    const params = isJsonObject(notification.params) ? notification.params : undefined;
    const item = isJsonObject(params?.item) ? params.item : undefined;
    if (
      !item ||
      item.type !== "collabAgentToolCall" ||
      item.tool !== "wait" ||
      !item.id ||
      typeof item.id !== "string" ||
      item.senderThreadId !== params?.threadId ||
      !Array.isArray(item.receiverThreadIds)
    ) {
      return undefined;
    }
    const owner = resolveOwner();
    if (!owner || owner.turnId !== params?.turnId) {
      return undefined;
    }
    let waits = this.waits.get(owner);
    if (notification.method === "item/started") {
      if (item.status !== "inProgress" || waits?.has(item.id)) {
        return undefined;
      }
      // V1 subscribes after emitting the wait start. Only an already finished,
      // exactly acknowledged submission can disambiguate an identical older result.
      const children = new Map<string, { child: ChildState; turnId: string }>();
      for (const id of item.receiverThreadIds) {
        if (typeof id !== "string") {
          continue;
        }
        const child = current(owner, id);
        if (child?.nativeTurnId) {
          children.set(id, { child, turnId: child.nativeTurnId });
        }
      }
      if (!waits) {
        waits = new Map();
        this.waits.set(owner, waits);
      }
      waits.set(item.id, children);
      return undefined;
    }
    const children = waits?.get(item.id);
    waits?.delete(item.id);
    if (!children || !isJsonObject(item.agentsStates)) {
      return undefined;
    }
    const states = item.agentsStates;
    // V1 returns the completed receivers even when another receiver makes the wait fail.
    if (
      item.status !== "completed" &&
      !(
        item.status === "failed" &&
        item.receiverThreadIds.some((id) => {
          const state = typeof id === "string" ? states[id] : undefined;
          return isJsonObject(state) && (state.status === "errored" || state.status === "notFound");
        })
      )
    ) {
      return undefined;
    }
    const matched = new Map<string, ChildState>();
    for (const [id, { child, turnId }] of children) {
      const state = item.agentsStates[id];
      if (
        isJsonObject(state) &&
        state.status === "completed" &&
        current(owner, id) === child &&
        child.nativeTurnId === turnId &&
        typeof state.message === "string" &&
        receiptResultKey(state.message) === receiptResultKey(child.pendingCompletion?.result)
      ) {
        matched.set(id, child);
      }
    }
    return matched;
  }

  observe(
    receipts: CodexNativeSubagentNotification["receipts"],
    contextual = false,
    waited?: ReadonlyMap<string, ChildState>,
  ): string[] {
    for (const { id, agentPath, result } of receipts) {
      if (this.seen.has(id)) {
        continue;
      }
      this.seen.add(id);
      const child = waited?.get(agentPath);
      if (child && child.deliveryReceipts !== this) {
        continue;
      }
      this.pending.push({
        agentPath,
        contextual,
        result: receiptResultKey(result),
        runId: child?.runId,
      });
    }
    return this.match();
  }

  record(runId: string, paths: Iterable<string>, result: string): string[] {
    const outcome = this.getOutcome(runId, paths);
    outcome.result = receiptResultKey(result);
    this.outcomes.set(runId, outcome);
    return this.track(runId, []);
  }

  track(runId: string, paths: Iterable<string>): string[] {
    const outcome = this.getOutcome(runId);
    for (const path of paths) {
      outcome.paths.add(path);
    }
    this.outcomes.set(runId, outcome);
    const matched = this.match();
    return outcome.received ? [...new Set([...matched, runId])] : matched;
  }

  resumeAssignment(runId: string, pendingRunIds: readonly string[]): string[] {
    // The observed turn continues this assignment; its provisional receipt
    // boundary must not keep that assignment's own receipt ambiguous.
    for (const pendingRunId of pendingRunIds) {
      this.outcomes.delete(pendingRunId);
    }
    return this.track(runId, []);
  }

  addAlias(threadId: string, agentPath: string): string[] {
    for (const outcome of this.outcomes.values()) {
      if (outcome.paths.has(threadId)) {
        outcome.paths.add(agentPath);
      }
    }
    return this.match();
  }

  private getOutcome(runId: string, paths: Iterable<string> = []): Outcome {
    return (
      this.outcomes.get(runId) ?? {
        paths: new Set(paths),
        received: false,
        receiptResults: new Set(),
      }
    );
  }

  private match(): string[] {
    const received: string[] = [];
    for (let index = 0; index < this.pending.length;) {
      const receipt = this.pending[index]!;
      const matches = [...this.outcomes].filter(([, outcome]) =>
        outcome.paths.has(receipt.agentPath),
      );
      // Raw native receipts have no child turn ID. Prefer the oldest matching
      // result; a delayed predecessor receipt must never acknowledge its successor.
      const exact =
        receipt.runId &&
        matches.find(([id, outcome]) => id === receipt.runId && outcome.result === receipt.result);
      const match =
        exact ||
        matches.find(
          ([, outcome]) =>
            outcome.result === undefined ||
            outcome.result === receipt.result ||
            outcome.receiptResults.has(receipt.result),
        );
      // An unresolved predecessor can still own this receipt unless its exact
      // rendering was already accepted before the successor appeared.
      const ambiguous =
        match &&
        match[1].result === undefined &&
        !match[1].receiptResults.has(receipt.result) &&
        // A later parent can receive a contextual notice for an already retired predecessor.
        (receipt.contextual || matches.length > 1);
      if (!match || ambiguous) {
        index += 1;
        continue;
      }
      // Different receipt families can repeat an identical predecessor result.
      // Without a child turn ID, preserve the successor's pending delivery.
      match[1].receiptResults.add(receipt.result);
      if (!match[1].received) {
        match[1].received = true;
        received.push(match[0]);
      }
      this.pending.splice(index, 1);
    }
    return received;
  }
}

export function observeCodexNativeSubagentDeliveryReceipts<Parent extends ReceiptParent>(params: {
  state: Parent;
  notification: CodexNativeSubagentNotification;
  knownChildren: Iterable<KnownReceiptChild<Parent>>;
  waited?: ReadonlyMap<string, ChildState>;
  applyReceipts: (runIds: readonly string[]) => void;
}): void {
  const { state, notification, knownChildren, applyReceipts } = params;
  const trackers = new Set([state.deliveryReceipts]);
  // A fresh parent can consume a receipt before history reveals its alias.
  // Observe that current receipt in retained assignment owners too; never copy
  // an earlier parent's unmatched receipt into the new parent's tracker.
  for (const known of knownChildren) {
    if (known.parent === state) {
      trackers.add(known.deliveryReceipts);
    }
  }
  for (const tracker of trackers) {
    applyReceipts(
      tracker.observe(notification.receipts, notification.completions.length > 0, params.waited),
    );
  }
}

function receiptResultKey(result: string | undefined): string | undefined {
  // Native receipt families can differ in whitespace; compare their result text consistently.
  return result?.replace(/\s+/g, " ").trim();
}
