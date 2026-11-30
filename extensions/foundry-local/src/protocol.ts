import type { LocalModelSummary } from "./models.js";

export type WorkerConfig = {
  /** Verified runtime directory holding foundry_local.dll and the pinned ORT/GenAI DLLs. */
  libraryPath: string;
  /** Plugin-owned SDK data, logs, and model cache root. */
  dataDir: string;
};

export type WorkerRequest =
  | { kind: "init"; config: WorkerConfig }
  | { kind: "list" }
  | { kind: "catalog" }
  | { kind: "ensure"; model: string }
  | { kind: "download"; model: string }
  | { kind: "cancel" };

export type WorkerErrorCode =
  | "unsupported-platform"
  | "runtime-missing"
  | "dependency-unavailable"
  | "model-not-local"
  | "model-not-cached"
  | "endpoint-not-loopback"
  | "busy"
  | "cancelled"
  | "timeout"
  | "stop-unconfirmed"
  | "runtime";

export type WorkerReply =
  | { kind: "models"; models: LocalModelSummary[] }
  | { kind: "ready"; baseUrl: string }
  | { kind: "downloaded" }
  | { kind: "progress"; percent: number }
  | { kind: "error"; code: WorkerErrorCode; detail?: string };

const NEXT_STEPS: Record<WorkerErrorCode, string> = {
  "unsupported-platform": "Foundry Local is available only on Windows x64 and Arm64 Gateways.",
  "runtime-missing":
    "The Foundry Local runtime is not installed. Run openclaw foundry-local install-runtime or select Foundry Local in openclaw onboard.",
  "dependency-unavailable":
    "The foundry-local-sdk package is missing. Reinstall the @openclaw/foundry-local plugin.",
  "model-not-local":
    "This model is not a Foundry Local on-device chat model. Run openclaw foundry-local models to list usable models.",
  "model-not-cached":
    "This model is not downloaded. Run openclaw foundry-local download <model> first; OpenClaw never downloads models implicitly.",
  "endpoint-not-loopback":
    "Foundry Local reported a non-loopback endpoint, so OpenClaw refused to send requests to it.",
  busy: "Foundry Local is busy with other requests. Retry after they finish.",
  cancelled: "The Foundry Local request was cancelled.",
  timeout:
    "The Foundry Local worker did not finish in time. OpenClaw restarts the worker if it stays unresponsive; retry afterwards.",
  "stop-unconfirmed":
    "OpenClaw could not confirm the Foundry Local worker stopped. Restart the Gateway before using Foundry Local again.",
  runtime: "Foundry Local failed. Check the Gateway logs and retry.",
};

export class FoundryLocalError extends Error {
  constructor(
    readonly code: WorkerErrorCode,
    readonly detail?: string,
    options?: ErrorOptions,
  ) {
    super(`Foundry Local: ${NEXT_STEPS[code]}${detail ? ` (${detail})` : ""}`, options);
  }
}
