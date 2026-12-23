import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import { codexNativeSubagentRunId } from "./native-subagent-assignment.js";
import type { CodexNativeSubagentNotification } from "./native-subagent-notification.js";
import { hasGenericRunId } from "./native-subagent-pending-assignments.js";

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

type StageReceipt = (assignment: object, confirm: () => string[]) => boolean;

type Receipt = {
  agentPath: string;
  result?: string;
  requiresResult: boolean;
  candidates?: readonly ReceiptPosition[];
  awaitingAlias?: "open" | "reserved";
};
type Outcome = {
  result?: string;
  received: boolean;
  confirmedResults: Set<string | undefined>;
};
type ReceiptPosition = {
  runId: string;
  paths: Set<string>;
  canonicalRunId?: string;
  canRestoreAlone?: boolean;
  saved?: SavedReceiptAssignment;
  verifiedOrder?: { runs: readonly string[]; rank: number };
  unboundChild?: string;
  outcome?: Outcome;
};
export type SavedReceiptAssignment = {
  runId: string;
  childThreadId: string;
  agentPaths?: ReadonlySet<string>;
  nativeTurnId?: string;
  predecessorNativeTurnId?: string;
  // A submitted turn absent from its own read has no claim. A sibling's
  // partial history alone cannot establish that absence.
  successorClaim?: "none" | "interrupted";
  canRestoreAlone?: boolean;
};

export class CodexNativeSubagentDeliveryReceipts {
  private readonly seen = new Set<string>();
  private readonly pending: Receipt[] = [];
  private positions = new Map<string, ReceiptPosition>();

  // A sibling can finish before a saved interruption is retired. Keep its row
  // for the store's successor check, or a restart can replay the same reply.
  private awaitsRetirement(position: ReceiptPosition): boolean {
    const saved = position.saved;
    if (!saved?.nativeTurnId) {
      return false;
    }
    for (const other of this.positions.values()) {
      const peer = other.saved;
      if (
        !peer?.nativeTurnId ||
        peer.childThreadId !== saved.childThreadId ||
        peer.nativeTurnId === saved.nativeTurnId ||
        saved.predecessorNativeTurnId === peer.nativeTurnId ||
        peer.predecessorNativeTurnId === saved.nativeTurnId
      ) {
        continue;
      }
      // Older writers can persist two plain turns. Once history shows an
      // interruption, retain its successor for the same atomic retirement.
      if (
        !saved.predecessorNativeTurnId &&
        !peer.predecessorNativeTurnId &&
        peer.successorClaim !== "interrupted"
      ) {
        continue;
      }
      if (peer.successorClaim === "none") {
        continue;
      }
      const order = position.verifiedOrder;
      const prior = other.verifiedOrder;
      if (!order || !prior || order.runs !== prior.runs) {
        return true;
      }
      // Recovery only advances from an interruption to a later turn.
      if (peer.successorClaim === "interrupted" && prior.rank < order.rank) {
        return true;
      }
    }
    return false;
  }

  private awaitingInitial(position: ReceiptPosition): boolean {
    const child = position.unboundChild;
    if (child && !position.outcome) {
      for (const entry of this.positions.values()) {
        if (entry.outcome?.result === undefined && entry.paths.has(child)) {
          return true;
        }
      }
    }
    return false;
  }

  awaitingReceipt(runId: string, childThreadId: string, recovering: boolean): boolean {
    const position = this.positions.get(runId);
    const result = position?.outcome?.result;
    if (!position?.canonicalRunId || result === undefined) {
      return false;
    }
    if (this.awaitsRetirement(position)) {
      return true;
    }
    return this.pending.some(
      ({ agentPath, awaitingAlias, candidates, result: expected }) =>
        expected === result &&
        candidates?.includes(position) &&
        (position.paths.has(agentPath) ||
          (recovering &&
            awaitingAlias &&
            ![...position.paths].some((path) => path.startsWith("/")))) &&
        candidates.some(
          (peer) =>
            peer !== position &&
            (peer.canonicalRunId || peer.unboundChild === childThreadId) &&
            (position.canRestoreAlone || peer.canRestoreAlone) &&
            peer.paths.has(childThreadId),
        ),
    );
  }

  received(runId: string): boolean {
    return this.positions.get(runId)?.outcome?.received === true;
  }

  confirmDelivery(runId: string): string[] {
    const outcome = this.positions.get(runId)?.outcome;
    if (outcome?.result === undefined || outcome.confirmedResults.has(outcome.result)) {
      return [];
    }
    outcome.confirmedResults.add(outcome.result);
    return this.match();
  }

  pendingPeers(runId: string, recoveredResult?: string): ReadonlySet<string> {
    const position = this.positions.get(runId);
    const peers = new Set<string>();
    const current = position?.outcome?.result ?? receiptResultKey(recoveredResult);
    for (const receipt of this.pending) {
      const { agentPath, candidates } = receipt;
      if (!position || !candidates || !canMatchReceipt(receipt, current)) {
        continue;
      }
      const named = candidates.filter((entry) => entry.paths.has(agentPath));
      const matches = named.length ? named : candidates;
      if (!matches.includes(position)) {
        continue;
      }
      for (const other of matches) {
        if (other === position || !canMatchReceipt(receipt, other.outcome?.result)) {
          continue;
        }
        peers.add(other.runId);
        if (other.canonicalRunId) {
          peers.add(other.canonicalRunId);
        }
      }
    }
    return peers;
  }

  hasUnboundWait(childThreadId: string): boolean {
    return (
      !this.positions.has(codexNativeSubagentRunId(childThreadId)) &&
      this.pending.some(({ candidates }) =>
        candidates?.some((entry) => entry.unboundChild === childThreadId && !entry.outcome),
      )
    );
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
        next.pending.push({
          ...receipt,
          candidates,
          awaitingAlias: receipt.awaitingAlias && "reserved",
        });
      } else if (!candidates.length && unresolved.size && receipt.agentPath.startsWith("/")) {
        next.pending.push({
          ...receipt,
          candidates: [...unresolved],
          requiresResult: true,
          awaitingAlias: "reserved",
        });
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
    const order = new Map<ReceiptPosition, number>();
    const saved = assignments.map((row, index) => {
      const { runId, childThreadId, nativeTurnId } = row;
      const position: ReceiptPosition = previous.get(runId) ?? {
        runId,
        paths: new Set([childThreadId]),
      };
      if (nativeTurnId) {
        position.canRestoreAlone ||= row.canRestoreAlone;
        position.canonicalRunId = codexNativeSubagentRunId(childThreadId, nativeTurnId);
        position.unboundChild = undefined;
      } else if (hasGenericRunId(row)) {
        position.unboundChild = childThreadId;
      }
      for (const path of row.agentPaths ?? []) {
        position.paths.add(path);
      }
      const previousClaim =
        position.saved?.nativeTurnId === nativeTurnId ? position.saved?.successorClaim : undefined;
      position.saved = { ...row, successorClaim: row.successorClaim ?? previousClaim };
      order.set(position, index);
      return { runId, position };
    });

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
        position.saved = undefined;
        next.set(runId, position);
      }
    }
    appendThrough(saved.length - 1);
    if (verifiedRunIds?.length) {
      const ranks = new Map(verifiedRunIds.map((id, i) => [id, i]));
      const rank = (p: ReceiptPosition) =>
        ranks.get(p.runId) ?? (p.canonicalRunId ? ranks.get(p.canonicalRunId) : undefined);
      const positions = new Set(next.values());
      for (const receipt of this.pending) {
        const candidates = receipt.candidates;
        if (candidates) {
          const ranked = candidates
            .filter((p) => rank(p) !== undefined)
            .toSorted((a, b) => rank(a)! - rank(b)!);
          for (const position of ranked) {
            positions.add(position);
          }
          let i = 0;
          receipt.candidates = candidates.map((p) => (rank(p) !== undefined ? ranked[i++]! : p));
        }
      }
      for (const position of positions) {
        const index = rank(position);
        if (index !== undefined) {
          position.verifiedOrder = { runs: verifiedRunIds, rank: index };
        }
      }
    }
    this.positions = next;
    return this.match();
  }

  observe(
    receipts: CodexNativeSubagentNotification["receipts"],
    canSettleEarly?: (runId: string) => boolean,
    stage?: StageReceipt,
  ): string[] {
    const liveReceipt = stage && receipts.length ? { stage, fresh: new Set<Receipt>() } : undefined;
    for (const { id, agentPath, result } of receipts) {
      if (this.seen.has(id)) {
        continue;
      }
      this.seen.add(id);
      const positions = agentPath.startsWith("/") ? [...this.positions.values()] : undefined;
      const awaitingAlias =
        positions !== undefined && !positions.some((entry) => entry.paths.has(agentPath));
      const receipt: Receipt = {
        agentPath,
        awaitingAlias: awaitingAlias ? "open" : undefined,
        candidates: awaitingAlias ? positions : undefined,
        requiresResult: awaitingAlias,
        result: receiptResultKey(result),
      };
      this.pending.push(receipt);
      liveReceipt?.fresh.add(receipt);
    }
    return this.match(canSettleEarly, liveReceipt);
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
      confirmedResults: new Set<string | undefined>(),
    });
    if (result !== undefined) {
      outcome.result = receiptResultKey(result);
    }
    this.positions.set(runId, position);
    const matched = this.match();
    return outcome.received ? [...new Set([...matched, runId])] : matched;
  }

  dropInterrupted(runId: string): void {
    const position = this.positions.get(runId);
    if (!position) {
      return;
    }
    this.positions.delete(runId);
    for (const receipt of this.pending) {
      if (receipt.candidates?.includes(position)) {
        receipt.candidates = receipt.candidates.filter((entry) => entry !== position);
      }
    }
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
          if (!receipt.candidates?.some((position) => position.paths.has(threadId))) {
            receipt.candidates = receipt.awaitingAlias === "open" ? undefined : [];
          }
          receipt.awaitingAlias = undefined;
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

  private match(
    canSettleEarly?: (runId: string) => boolean,
    liveReceipt?: { fresh: Set<Receipt>; stage: StageReceipt },
  ): string[] {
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
      if (receipt.awaitingAlias === "open" && !matches.length) {
        index += 1;
        continue;
      }
      receipt.requiresResult ||= matches.length > 1;
      if (matches.some(({ outcome }) => outcome?.confirmedResults.has(receipt.result))) {
        this.pending.splice(index, 1);
        continue;
      }
      const eligible = matches.filter(({ outcome }) => canMatchReceipt(receipt, outcome?.result));
      const match = eligible[0];
      const id = match && live.get(match);
      receipt.requiresResult ||= Boolean(
        (match && !match.outcome) || (canSettleEarly && (!id || !canSettleEarly(id))),
      );
      if (receipt.requiresResult && receipt.result === undefined) {
        this.pending.splice(index, 1);
        continue;
      }
      if (match && (match.outcome?.result === undefined || eligible.length > 1)) {
        receipt.candidates ??= eligible;
      }
      if (match && this.awaitsRetirement(match)) {
        index++;
        continue;
      }
      if (
        match?.canonicalRunId &&
        eligible.some((entry) => entry.canRestoreAlone) &&
        eligible.some(
          (entry) =>
            entry !== match &&
            entry.canonicalRunId &&
            (!match.verifiedOrder || entry.verifiedOrder?.runs !== match.verifiedOrder.runs),
        )
      ) {
        index++;
        continue;
      }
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
      if (!id || !outcome || (outcome.result === undefined && receipt.requiresResult)) {
        index += 1;
        continue;
      }
      const confirm = () => {
        if (
          this.positions.get(id) !== match ||
          match.outcome !== outcome ||
          !canMatchReceipt(receipt, outcome.result)
        ) {
          return [];
        }
        outcome.confirmedResults.add(receipt.result);
        if (outcome.received) {
          return [];
        }
        outcome.received = true;
        return [id];
      };
      this.pending.splice(index, 1);
      if (
        outcome.received ||
        !liveReceipt?.fresh.has(receipt) ||
        !liveReceipt.stage(outcome, confirm)
      ) {
        received.push(...confirm());
      }
    }
    return received;
  }
}

export function observeCodexNativeSubagentDeliveryReceipts<Parent extends ReceiptParent>(params: {
  state: Parent;
  notification: CodexNativeSubagentNotification;
  knownChildren: Iterable<KnownReceiptChild<Parent>>;
  canSettleEarly: (runId: string) => boolean;
  applyReceipts: (runIds: readonly string[]) => void;
  stageReceipt?: (assignment: object, confirm: () => void) => boolean;
}): void {
  const { state, notification, knownChildren, applyReceipts, stageReceipt } = params;
  const trackers = new Set([state.deliveryReceipts]);
  for (const known of knownChildren) {
    if (known.parent === state) {
      trackers.add(known.deliveryReceipts);
    }
  }
  for (const tracker of trackers) {
    applyReceipts(
      tracker.observe(
        notification.receipts,
        (runId) => notification.completions.length === 0 && params.canSettleEarly(runId),
        stageReceipt &&
          ((assignment, confirm) => stageReceipt(assignment, () => applyReceipts(confirm()))),
      ),
    );
  }
}

function canMatchReceipt(receipt: Receipt, result: string | undefined): boolean {
  return result === undefined || result === receipt.result;
}

function receiptResultKey(result: string | undefined): string | undefined {
  return result?.replace(/\s+/g, " ").trim();
}
