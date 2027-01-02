import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { WorkerTaskError } from "@openclaw/worker-runtime";
import { isFailoverError } from "./error.js";

export class ContextPreparationTimeoutError extends WorkerTaskError {
  constructor(cause: WorkerTaskError) {
    super(
      "Context preparation timed out locally. Please try again. If this persists, check Gateway logs for slow context reads.",
      "timeout",
      { cause },
    );
  }
}

export function findLocalWorkerTaskFailure(err: unknown): WorkerTaskError | undefined {
  let localFailure: WorkerTaskError | undefined;
  for (const candidate of collectNestedErrorCandidates(err)) {
    if (isFailoverError(candidate)) {
      continue;
    }
    const record = asOptionalObjectRecord(candidate);
    if (record?.status !== undefined || record?.statusCode !== undefined) {
      return undefined;
    }
    if (
      candidate instanceof WorkerTaskError &&
      (candidate.code === "timeout" || candidate.code === "overloaded")
    ) {
      localFailure ??= candidate;
    }
  }
  return localFailure;
}
