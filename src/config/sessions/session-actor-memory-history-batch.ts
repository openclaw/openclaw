import type { ReadSessionMessageByIdResult } from "../../gateway/session-transcript-read.types.js";
import { EXACT_READ_GROUP_SIZE } from "../../gateway/session-transcript-source-pages.js";
import type { SessionActorMemoryHistoryFactsReads } from "./session-actor-memory-history-facts-contract.js";

type VisibilityInputs =
  SessionActorMemoryHistoryFactsReads["session.history.visibility-inputs"]["output"];

export class MemoryHistoryBatch {
  readonly #results: ReadSessionMessageByIdResult[];
  readonly inputs: VisibilityInputs;

  constructor(results: ReadSessionMessageByIdResult[], inputs: VisibilityInputs) {
    this.#results = results;
    this.inputs = structuredClone(inputs);
  }

  *groups() {
    for (let start = 0; start < this.#results.length; start += EXACT_READ_GROUP_SIZE) {
      yield structuredClone(this.#results.slice(start, start + EXACT_READ_GROUP_SIZE));
    }
  }
}
