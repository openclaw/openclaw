import type { WorkerConfig } from "./config.js";
import type { ClassificationInput, ClassificationResult } from "./models/types.js";

export type WorkerRequest =
  | { kind: "init"; config: WorkerConfig }
  | { kind: "classify"; model: string; inputs: ClassificationInput[] }
  | { kind: "embed"; text: string }
  | { kind: "warm"; models: string[] };

export type WorkerErrorCode =
  | "unsupported-input"
  | "model-missing"
  | "model-integrity"
  | "dependency-unavailable"
  | "runtime";

export type WorkerReply =
  | { kind: "results"; results: ClassificationResult[] }
  | { kind: "vector"; vector: number[] }
  | { kind: "warmed" }
  | { kind: "error"; code: WorkerErrorCode };

export class OnnxWorkerError extends Error {
  constructor(
    readonly code: WorkerErrorCode,
    readonly accessCode?: "EACCES" | "EPERM",
  ) {
    super(`ONNX worker: ${code}`);
  }
}
