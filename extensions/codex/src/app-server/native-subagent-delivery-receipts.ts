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
  candidates?: readonly ReceiptPosition[];
  awaitingAlias?: boolean;
};
type Outcome = {
  result?: string;
  received: boolean;
  receiptResults: Set<string | undefined>;
};
type ReceiptPosition = {
  runId: string;
  paths: Set<string>;
  canonicalRunId?: string;
  unboundChild?: string;
  outcome?: Outcome;
};
export type SavedReceiptAssignment = {
  runId: string;
  childThreadId: string;
  agentPaths?: ReadonlySet<string>;
  nativeTurnId?: string;
};

export class CodexNativeSubagentDeliveryReceipts {
  private readonly seen = new Set<string>();
  private readonly pending: Receipt[] = [];
  private positions = new Map<string, ReceiptPosition>();

  // The store may bind and rename an initial run between scans. Keep its wait
  // pending only while an unresolved row could still prove the original turn.
  private awaitingInitial(position: ReceiptPosition): boolean {
    const child = position.unboundChild;
    if (child && !position.outcome) {
      for (const entry of this.positions.values()) {
        if (!entry.outcome && entry.paths.has(child)) {
          return true;
        }
      }
    }
    return false;
  }

  bindInitialTurn(childThreadId: string, runId: string): void {
    const saved = this.positions.get(runId);
    if (!saved || this.positions.has(codexNativeSubagentRunId(childThreadId))) {
      return;
    }
    for (const receipt of this.pending) {
      receipt.candidates = receipt.candidates?.map((entry) =>
        entry.unboundChild === childThreadId && !entry.outcome ? saved : entry,
      );
    }
  }

  retainUnresolved(): CodexNativeSubagentDeliveryReceipts {
    const next = new CodexNativeSubagentDeliveryReceipts();
    for (const [id, position] of this.positions) {
      if (!position.outcome) {
        next.positions.set(id, position);
      }
    }
    const unresolved = new Set(next.positions.values());
    for (const receipt of this.pending) {
      const candidates =
        receipt.candidates ??
        [...unresolved].filter((position) => position.paths.has(receipt.agentPath));
      if (
        candidates.some((position) => unresolved.has(position) || next.awaitingInitial(position))
      ) {
        next.pending.push({ ...receipt, candidates, awaitingAlias: false });
      } else if (!candidates.length && unresolved.size && receipt.agentPath.startsWith("/")) {
        next.pending.push({ ...receipt, candidates: [...unresolved], requiresResult: true });
      }
    }
    return next;
  }

  reserve(
    assignments: readonly SavedReceiptAssignment[],
    verifiedRunIds?: readonly string[],
  ): string[] {
    const previous = new Map(this.positions);
    for (const position of this.positions.values()) {
      const canonical = position.canonicalRunId;
      if (!position.outcome && canonical && !previous.has(canonical)) {
        previous.set(canonical, position);
      }
    }
    // Correct waits captured before the first successful history read.
    // A concurrent consumer may already have retired the earlier turn from
    // the new snapshot. Keep its position until matching rules it out.
    if (verifiedRunIds && this.pending.length) {
      const ranks = new Map(verifiedRunIds.map((id, i) => [id, i]));
      const rank = (p: ReceiptPosition) =>
        ranks.get(p.runId) ?? (p.canonicalRunId ? ranks.get(p.canonicalRunId) : undefined);
      for (const receipt of this.pending) {
        const candidates = receipt.candidates;
        if (candidates) {
          const ranked = candidates
            .filter((p) => rank(p) !== undefined)
            .toSorted((a, b) => rank(a)! - rank(b)!);
          let i = 0;
          receipt.candidates = candidates.map((p) => (rank(p) !== undefined ? ranked[i++]! : p));
        }
      }
    }
    const order = new Map<ReceiptPosition, number>();
    const saved = assignments.map(({ runId, childThreadId, agentPaths, nativeTurnId }, index) => {
      const position: ReceiptPosition = previous.get(runId) ?? {
        runId,
        paths: new Set([childThreadId]),
      };
      if (nativeTurnId) {
        position.canonicalRunId = codexNativeSubagentRunId(childThreadId, nativeTurnId);
        position.unboundChild = undefined;
      } else if (runId === codexNativeSubagentRunId(childThreadId)) {
        position.unboundChild = childThreadId;
      }
      for (const path of agentPaths ?? []) {
        position.paths.add(path);
      }
      order.set(position, index);
      return { runId, position };
    });

    // Live follow-ups can start before admission writes them to the inventory.
    // Insert saved predecessors at each shared position without moving those follow-ups ahead.
    const next = new Map<string, ReceiptPosition>();
    let cursor = 0;
    const appendThrough = (index: number) => {
      while (cursor <= index) {
        const { runId, position } = saved[cursor++]!;
        next.set(runId, position);
      }
    };
    for (const [runId, position] of this.positions) {
      const index = order.get(position);
      if (index !== undefined) {
        appendThrough(index);
      } else if (position.outcome) {
        next.set(runId, position);
      }
    }
    appendThrough(saved.length - 1);
    this.positions = next;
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
    const position: ReceiptPosition = this.positions.get(runId) ?? { runId, paths: new Set() };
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
    const positions = new Set(this.positions.values());
    for (const receipt of this.pending) {
      if (receipt.agentPath === agentPath) {
        if (receipt.awaitingAlias) {
          // A worker unknown when the message arrived can still claim it.
          // A later turn of a worker already waiting cannot.
          if (!receipt.candidates?.some((position) => position.paths.has(threadId))) {
            receipt.candidates = undefined;
          }
          receipt.awaitingAlias = false;
        }
        for (const candidate of receipt.candidates ?? []) {
          positions.add(candidate);
        }
      }
    }
    for (const position of positions) {
      if (position.paths.has(threadId)) {
        position.paths.add(agentPath);
      }
    }
    return this.match();
  }

  private match(): string[] {
    const received: string[] = [];
    if (this.pending.length === 0) {
      return received;
    }
    const live = new Map<ReceiptPosition, string>();
    for (const [id, position] of this.positions) {
      live.set(position, id);
    }
    for (let index = 0; index < this.pending.length;) {
      const receipt = this.pending[index]!;
      const matches = (receipt.candidates ?? [...live.keys()]).filter((position) =>
        position.paths.has(receipt.agentPath),
      );
      // Capture once. An alias may resolve before its worker is admitted,
      // when the other unresolved workers still have different identities.
      if (
        receipt.awaitingAlias === undefined &&
        !receipt.candidates &&
        !matches.length &&
        receipt.agentPath.startsWith("/")
      ) {
        const unresolved = [...live.keys()].filter((position) => !position.outcome);
        if (unresolved.length) {
          receipt.candidates = unresolved;
          receipt.requiresResult = true;
          receipt.awaitingAlias = true;
        }
      }
      if (receipt.awaitingAlias && !matches.length) {
        index += 1;
        continue;
      }
      receipt.requiresResult ||= matches.length > 1;
      const eligible = matches.filter(
        ({ outcome }) =>
          outcome?.result === undefined ||
          outcome.result === receipt.result ||
          outcome.receiptResults.has(receipt.result),
      );
      const match = eligible[0];
      // A reserved turn has no live outcome yet. A wait can describe a later
      // turn even when this is the only row the store has admitted so far.
      receipt.requiresResult ||= Boolean(match && !match.outcome && receipt.result !== undefined);
      // A wait can outlive even one unresolved assignment. A new run on the
      // same worker must not inherit that wait when the saved row disappears.
      if (match && eligible.every(({ outcome }) => outcome?.result === undefined)) {
        receipt.candidates ??= eligible;
      }
      const id = match && live.get(match);
      // A retry can verify that the first live candidate preceded a retired
      // one. Keep the wait until the worker's history gets that chance.
      if (
        !id &&
        match &&
        (this.awaitingInitial(match) || eligible.some((p) => live.has(p) && !p.outcome))
      ) {
        index += 1;
        continue;
      }
      if (
        receipt.candidates &&
        (match ? !id : !receipt.candidates.some((position) => live.has(position)))
      ) {
        this.pending.splice(index, 1);
        continue;
      }
      const outcome = match?.outcome;
      if (
        !id ||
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
        received.push(id);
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
