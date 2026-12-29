import type { MemoryEntryOriginBinding } from "./memory-entry-origins-task.js";
import { bindSqliteWorkerBackend as bindBackend } from "./memory-entry-origins.worker.js";

export type MemoryForgetFault = {
  trigger?: { event: string; message: string; action: "ABORT" | "FAIL" };
  failResult?: "forget.mark" | "forget.purge";
};

export function bindSqliteWorkerBackend(
  input: MemoryForgetFault & { binding: MemoryEntryOriginBinding },
  context: Parameters<typeof bindBackend>[1],
) {
  const backend = bindBackend(input.binding, context);
  const db = context.database;
  if (input.trigger) {
    const { event, message, action } = input.trigger;
    db.exec(
      `CREATE TEMP TRIGGER forget_fixture_failure ${event} BEGIN SELECT RAISE(${action}, '${message.replaceAll("'", "''")}'); END`,
    );
  }
  return {
    ...backend,
    execute(command: Parameters<typeof backend.execute>[0]) {
      const result = backend.execute(command);
      if (command.type === input.failResult) {
        throw new Error(`injected committed ${command.type} reply failure`);
      }
      return result;
    },
    close() {
      try {
        backend.close();
      } finally {
        if (db.isOpen && input.trigger) {
          db.exec("DROP TRIGGER temp.forget_fixture_failure");
        }
      }
    },
  };
}
