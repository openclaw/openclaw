import {
  attachInternalToolResultProvenance,
  getInternalToolResultProvenance,
} from "../../packages/agent-core/src/internal-hooks.js";
import { getAgentToolInputScope } from "../../packages/agent-core/src/tool-execution-context.js";
import type { ToolResultMessage } from "../llm/types.js";
import { isToolResultError } from "./tool-result-error.js";

const inputsWithSavedCard = new WeakSet<object>();

export function recordProgressCardWrite(saved: boolean): void {
  const input = getAgentToolInputScope();
  if (input) {
    if (saved) {
      inputsWithSavedCard.add(input);
    } else {
      inputsWithSavedCard.delete(input);
    }
  }
}

export function consumeSavedProgressCard(
  input: object,
  settled: boolean,
  results: readonly ToolResultMessage[],
): boolean {
  if (!inputsWithSavedCard.has(input)) {
    return false;
  }
  if (results.some((result) => result.isError || isToolResultError(result))) {
    inputsWithSavedCard.delete(input);
    return false;
  }
  return settled && inputsWithSavedCard.delete(input);
}

const finalSourceReply = {};
type SourceReplyControl = { cell: ToolSourceReplyCell; inputScope: object | undefined };
const sourceReplyControls = new WeakMap<object, SourceReplyControl>();

export function markFinalSourceReplyResult<T extends object>(result: T): T {
  return attachInternalToolResultProvenance(result, finalSourceReply);
}

export class ToolSourceReplyCell {
  finalDelivered = false;
  settled = false;

  constructor(readonly inputScope = getAgentToolInputScope()) {}

  observe(result: object): void {
    this.finalDelivered ||= getInternalToolResultProvenance(result) === finalSourceReply;
  }

  attach<T extends object>(
    result: T,
    status: "waiting" | "completed" | "failed",
    inputScope = getAgentToolInputScope(),
  ): T {
    this.settled = status !== "waiting";
    const control = { cell: this, inputScope };
    sourceReplyControls.set(control, control);
    return attachInternalToolResultProvenance(result, control);
  }
}

function readSourceReplyControl(result: object): SourceReplyControl | undefined {
  const provenance = getInternalToolResultProvenance(result);
  return provenance ? sourceReplyControls.get(provenance) : undefined;
}

type PendingReplyBatch = {
  cells: Set<ToolSourceReplyCell>;
  directFinal: boolean;
};

export function createSourceReplyBatchCompletion() {
  const observed = new Set<SourceReplyControl>();
  const consumed = new WeakSet<ToolSourceReplyCell>();
  const batchByCell = new Map<ToolSourceReplyCell, PendingReplyBatch>();
  let acceptedInput: object | undefined;
  const forget = (batch: PendingReplyBatch) => {
    for (const cell of batch.cells) {
      batchByCell.delete(cell);
    }
  };
  return {
    observe(result: object): void {
      const control = readSourceReplyControl(result);
      if (control) {
        observed.add(control);
      }
    },
    complete(results: readonly object[], directFinal: boolean, inputScope: object) {
      let hasDirectFinal = directFinal;
      if (acceptedInput !== inputScope) {
        for (const cell of batchByCell.keys()) {
          consumed.add(cell);
        }
        batchByCell.clear();
        acceptedInput = inputScope;
      }
      for (const result of results) {
        const control = readSourceReplyControl(result);
        if (control) {
          observed.add(control);
        }
      }
      const cells = new Set<ToolSourceReplyCell>();
      for (const control of observed) {
        if (control.inputScope === inputScope) {
          cells.add(control.cell);
        }
      }
      observed.clear();
      let settled = true;
      let delivered = hasDirectFinal;
      for (const cell of cells) {
        const batch = batchByCell.get(cell);
        if (batch) {
          hasDirectFinal ||= batch.directFinal;
          for (const sibling of batch.cells) {
            cells.add(sibling);
          }
          forget(batch);
        }
        settled &&= cell.settled;
        delivered ||=
          hasDirectFinal ||
          (cell.inputScope === inputScope && cell.finalDelivered && !consumed.has(cell));
      }
      if (settled) {
        for (const cell of cells) {
          consumed.add(cell);
        }
      } else {
        const batch = { cells, directFinal: hasDirectFinal };
        for (const cell of cells) {
          batchByCell.set(cell, batch);
        }
      }
      return { inputSettled: batchByCell.size === 0, delivered: settled && delivered };
    },
  };
}
