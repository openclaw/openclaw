import { threadId } from "node:worker_threads";
import { setLoggerOverride } from "../logging/logger.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { SqliteWorkerBackend } from "./sqlite-worker-contract.js";

export type LoggingOperations = {
  echo: { input: string; output: { value: string; threadId?: number } };
};

// The fixture exercises worker messaging and logging without native database work.
export function createSqliteWorkerBackend(input: {
  logFile?: string;
  level?: "debug";
  correlateOperations?: boolean;
}): SqliteWorkerBackend<LoggingOperations> {
  if (input.logFile !== undefined || input.level !== undefined) {
    setLoggerOverride({ file: input.logFile, level: input.level, consoleStyle: "compact" });
  }
  const log = createSubsystemLogger("state/sqlite");
  log.debug("worker fixture open");
  return {
    execute(command) {
      if (input.correlateOperations) {
        log.debug(`worker fixture execute ${command.input}`);
        return { value: command.input, threadId };
      }
      log.debug("worker fixture execute");
      return { value: command.input };
    },
    async close() {
      await Promise.resolve();
      for (let index = 0; index < 128; index++) {
        log.debug(`worker teardown diagnostic ${index}`);
      }
      log.debug("worker fixture close");
    },
  };
}
