import { MessagePort, receiveMessageOnPort } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLogLevel } from "./levels.js";
import type { ResolvedRuntimeSettings } from "./logger.js";
import { loggingState } from "./state.js";

function isFileSettings(value: unknown): value is ResolvedRuntimeSettings {
  return (
    isRecord(value) &&
    typeof value.level === "string" &&
    normalizeLogLevel(value.level, "silent") === value.level &&
    typeof value.file === "string" &&
    typeof value.maxFileBytes === "number" &&
    typeof value.rolling === "boolean" &&
    (value.defaultRoot === undefined || typeof value.defaultRoot === "boolean")
  );
}

export function bindSqliteWorkerFileSettings(endpoint: unknown): void {
  if (
    !isRecord(endpoint) ||
    !(endpoint.port instanceof MessagePort) ||
    !isFileSettings(endpoint.settings)
  ) {
    return;
  }
  const { port } = endpoint;
  let settings = endpoint.settings;
  loggingState.readSqliteWorkerFileSettings = () => {
    // Drain synchronously so a worker can observe reloads even while running a job.
    let update: ReturnType<typeof receiveMessageOnPort>;
    while ((update = receiveMessageOnPort(port))) {
      if (isFileSettings(update.message)) {
        settings = update.message;
      }
    }
    return settings;
  };
}
