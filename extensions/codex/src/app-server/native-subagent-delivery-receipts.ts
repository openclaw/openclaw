import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import { codexNativeSubagentRunId } from "./native-subagent-assignment.js";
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

type Receipt = {
  agentPath: string;
  result?: string;
  requiresResult: boolean;
  candidates?: ReadonlySet<ReceiptPosition>;
};
type Outcome = {
  result?: string;
  received: boolean;
  receiptResults: Set<string | undefined>;
};
type ReceiptPosition = { paths: Set<string>; canonicalRunId?: string; outcome?: Outcome };
export type SavedReceiptAssignment = {
  runId: string;
  childThreadId: string;
  agentPaths?: ReadonlySet<string>;
  nativeTurnId?: string;
};

export class CodexNativeSubagentDeliveryReceipts {
  private readonly seen = new Set<string>();
  private readonly pending: Receipt[] = [];
  private readonly positions = new Map<string, ReceiptPosition>();

  retainUnresolved(): CodexNativeSubagentDeliveryReceipts {
    const next = new CodexNativeSubagentDeliveryReceipts();
    for (const [id, position] of this.positions) {
      if (!position.outcome) {
        next.positions.set(id, position);
      }
    }
    for (const receipt of this.pending) {
      const candidates = new Set(
        [...next.positions.values()].filter(
          (position) =>
            position.paths.has(receipt.agentPath) &&
            (!receipt.candidates || receipt.candidates.has(position)),
        ),
      );
      if (candidates.size) {
        next.pending.push({ ...receipt, candidates });
      }
    }
    return next;
  }

  reserve(assignments: readonly SavedReceiptAssignment[]): string[] {
    const previous = new Map<string, ReceiptPosition>();
    for (const [id, position] of this.positions) {
      if (!position.outcome) {
        previous.set(id, position);
        if (position.canonicalRunId) {
          previous.set(position.canonicalRunId, position);
        }
        this.positions.delete(id);
      }
    }
    for (const { runId, childThreadId, agentPaths, nativeTurnId } of assignments) {
      const position: ReceiptPosition = this.positions.get(runId) ??
        previous.get(runId) ?? { paths: new Set([childThreadId]) };
      if (nativeTurnId) {
        position.canonicalRunId = codexNativeSubagentRunId(childThreadId, nativeTurnId);
      }
      for (const path of agentPaths ?? []) {
        position.paths.add(path);
      }
      this.positions.delete(runId);
      this.positions.set(runId, position);
    }
    return this.match();
  }

  observe(receipts: CodexNativeSubagentNotification["receipts"], contextual = false): string[] {
    for (const { id, agentPath, result } of receipts) {
      if (this.seen.has(id)) {
        continue;
      }
      this.seen.add(id);
      this.pending.push({
        agentPath,
        requiresResult: contextual,
        result: receiptResultKey(result),
      });
    }
    return this.match();
  }

  record(runId: string, paths: Iterable<string>, result: string): string[] {
    return this.track(runId, paths, result);
  }

  track(runId: string, paths: Iterable<string>, result?: string): string[] {
    const position: ReceiptPosition = this.positions.get(runId) ?? { paths: new Set() };
    for (const path of paths) {
      position.paths.add(path);
    }
    const outcome: Outcome = (position.outcome ??= {
      received: false,
      receiptResults: new Set<string | undefined>(),
    });
    if (result !== undefined) {
      outcome.result = receiptResultKey(result);
    }
    this.positions.set(runId, position);
    const matched = this.match();
    return outcome.received ? [...new Set([...matched, runId])] : matched;
  }

  resumeAssignment(runId: string, pendingRunIds: readonly string[]): string[] {
    for (const pendingRunId of pendingRunIds) {
      this.positions.delete(pendingRunId);
    }
    return this.track(runId, []);
  }

  addAlias(threadId: string, agentPath: string): string[] {
    for (const position of this.positions.values()) {
      if (position.paths.has(threadId)) {
        position.paths.add(agentPath);
      }
    }
    return this.match();
  }

  private match(): string[] {
    const received: string[] = [];
    for (let index = 0; index < this.pending.length;) {
      const receipt = this.pending[index]!;
      const matches = [...this.positions].filter(
        ([, position]) =>
          position.paths.has(receipt.agentPath) &&
          (!receipt.candidates || receipt.candidates.has(position)),
      );
      if (receipt.candidates && !matches.length) {
        this.pending.splice(index, 1);
        continue;
      }
      receipt.requiresResult ||= matches.length > 1;
      const match = matches.find(
        ([, { outcome }]) =>
          outcome?.result === undefined ||
          outcome.result === receipt.result ||
          outcome.receiptResults.has(receipt.result),
      );
      const outcome = match?.[1].outcome;
      if (
        !match ||
        !outcome ||
        (outcome.result === undefined &&
          !outcome.receiptResults.has(receipt.result) &&
          receipt.requiresResult)
      ) {
        index += 1;
        continue;
      }
      outcome.receiptResults.add(receipt.result);
      if (!outcome.received) {
        outcome.received = true;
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
