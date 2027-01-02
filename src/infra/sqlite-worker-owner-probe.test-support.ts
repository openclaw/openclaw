import { DatabaseSync } from "node:sqlite";
import { deserialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { vi } from "vitest";
import type { OpenClawStateWorkerOperations } from "../state/openclaw-state-worker-contract.js";
import type { runOpenClawStateWorkerOperation } from "../state/openclaw-state-worker-store.js";
import type { DomainScope } from "../state/openclaw-state-worker-store.types.js";
import { isSqliteLockError } from "./sqlite-error-diagnostics.js";
import type { SqliteWorkerRequest } from "./sqlite-worker-contract.js";
import type { createSqliteWorkerOperationAdmission } from "./sqlite-worker-operation-admission.js";

type Admit = Parameters<typeof createSqliteWorkerOperationAdmission>[0];
type Run = typeof runOpenClawStateWorkerOperation;
type CommandProbe = <Key extends keyof OpenClawStateWorkerOperations>(
  command: { type: Key; input: OpenClawStateWorkerOperations[Key]["input"] },
  options: Parameters<DomainScope["execute"]>[1],
  scope: DomainScope,
  context: Parameters<Run>[0],
) => Promise<OpenClawStateWorkerOperations[Key]["output"]>;

export const sqliteWorkerOwnerProbe = {
  postgresRoutes() {
    const sent: Array<[string, boolean]> = [];
    // oxlint-disable-next-line typescript/unbound-method -- Forward to the original worker below.
    const post = Worker.prototype.postMessage;
    const spy = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
      this: Worker,
      request: SqliteWorkerRequest,
      transfers,
    ) {
      if (request.type === "execute") {
        const command: unknown = deserialize(request.input);
        if (isRecord(command) && typeof command.type === "string") {
          sent.push([command.type, request.writerOperation === true]);
        }
      }
      return post.call(this, request, transfers);
    });
    return {
      sent,
      [Symbol.dispose]() {
        spy.mockRestore();
      },
    };
  },
  writerLock(path: string) {
    const competitor = new DatabaseSync(path);
    competitor.exec("PRAGMA busy_timeout = 0");
    const observed: string[] = [];
    return {
      observed,
      observe(stage: string) {
        if (stage !== "transaction" && stage !== "commit") {
          return;
        }
        try {
          competitor.exec("BEGIN IMMEDIATE");
          competitor.exec("ROLLBACK");
          observed.push(`${stage}:free`);
        } catch (error) {
          if (!isSqliteLockError(error)) {
            throw error;
          }
          observed.push(`${stage}:held`);
        }
      },
      [Symbol.dispose]() {
        competitor.close();
      },
    };
  },
  admission(
    module: { createSqliteWorkerOperationAdmission: typeof createSqliteWorkerOperationAdmission },
    intercept: (...args: [...Parameters<Admit>, Admit]) => void,
  ) {
    const create = module.createSqliteWorkerOperationAdmission;
    return vi
      .spyOn(module, "createSqliteWorkerOperationAdmission")
      .mockImplementation((admit, attachment, prepare) =>
        create((request, grant) => intercept(request, grant, admit), attachment, prepare),
      );
  },

  command(
    module: { runOpenClawStateWorkerOperation: Run },
    intercept: CommandProbe,
    options: { once?: boolean; original?: Run } = {},
  ) {
    const run = options.original ?? module.runOpenClawStateWorkerOperation;
    const spy = vi.spyOn(module, "runOpenClawStateWorkerOperation");
    return spy[options.once ? "mockImplementationOnce" : "mockImplementation"](
      (context, operation, runOptions) =>
        run(
          context,
          (scope) =>
            operation({ execute: (command, args) => intercept(command, args, scope, context) }),
          runOptions,
        ),
    );
  },
};
