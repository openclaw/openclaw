import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { CodexNativeSubagentNotification } from "./native-subagent-notification.js";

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

type Receipt = { agentPath: string; result?: string; contextual: boolean };
type Outcome = {
  paths: Set<string>;
  result?: string;
  received: boolean;
  reserved?: boolean;
  receiptResults: Set<string | undefined>;
};

export class CodexNativeSubagentDeliveryReceipts {
  private readonly seen = new Set<string>();
  private readonly pending: Receipt[] = [];
  private readonly outcomes = new Map<string, Outcome>();

  // A late wait carries a worker ID but no turn ID. Leave a position for
  // earlier results while a live submission registers ahead of history.
  reserve(assignments: readonly { runId: string; childThreadId: string }[]): void {
    for (const [runId, outcome] of this.outcomes) {
      if (outcome.reserved) {
        this.outcomes.delete(runId);
      }
    }
    for (const { runId, childThreadId } of assignments) {
      const outcome = this.outcomes.get(runId);
      this.outcomes.delete(runId);
      this.outcomes.set(
        runId,
        outcome ?? { ...this.getOutcome(runId, [childThreadId]), reserved: true },
      );
    }
  }

  observe(receipts: CodexNativeSubagentNotification["receipts"], contextual = false): string[] {
    for (const { id, agentPath, result } of receipts) {
      if (this.seen.has(id)) {
        continue;
      }
      this.seen.add(id);
      this.pending.push({ agentPath, contextual, result: receiptResultKey(result) });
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
    outcome.reserved = false;
    for (const path of paths) {
      outcome.paths.add(path);
    }
    this.outcomes.set(runId, outcome);
    const matched = this.match();
    return outcome.received ? [...new Set([...matched, runId])] : matched;
  }

  resumeAssignment(runId: string, pendingRunIds: readonly string[]): string[] {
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
      const match = matches.find(
        ([, outcome]) =>
          outcome.result === undefined ||
          outcome.result === receipt.result ||
          outcome.receiptResults.has(receipt.result),
      );
      const ambiguous =
        match &&
        match[1].result === undefined &&
        !match[1].receiptResults.has(receipt.result) &&
        (receipt.contextual || matches.length > 1);
      if (!match || match[1].reserved || ambiguous) {
        index += 1;
        continue;
      }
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
  applyReceipts: (runIds: readonly string[]) => void;
}): void {
  const { state, notification, knownChildren, applyReceipts } = params;
  const trackers = new Set([state.deliveryReceipts]);
  for (const known of knownChildren) {
    if (known.parent === state) {
      trackers.add(known.deliveryReceipts);
    }
  }
  for (const tracker of trackers) {
    applyReceipts(tracker.observe(notification.receipts, notification.completions.length > 0));
  }
}

function receiptResultKey(result: string | undefined): string | undefined {
  return result?.replace(/\s+/g, " ").trim();
}
