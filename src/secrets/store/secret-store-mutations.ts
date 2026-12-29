import { randomUUID } from "node:crypto";
import { registerSecretValueForRedaction } from "../../logging/secret-redaction-registry.js";
import type { OpenClawStateDatabaseOptions } from "../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { runOpenClawStateWorkerOperation } from "../../state/openclaw-state-worker-store.js";
import { secretStoreWriteAdmission as admission } from "./secret-store-admission.js";
import { observeSecretStoreMutation } from "./secret-store-changes.js";
import { assertSecretStoreValue } from "./secret-store-validation.js";
import type {
  SecretStoreAllowedHostsExpectation,
  SecretStoreBatchWriteParams as KernelBatchParams,
  SecretStoreWriteParams as KernelWriteParams,
  SecretStoreWriteSnapshot,
} from "./secret-store-write.js";
import type { SecretStoreInjection } from "./secret-store.types.js";

export type { SecretStoreWriteEntry } from "./secret-store-write.js";
type WorkerWriteOptions = {
  database?: Pick<NonNullable<KernelWriteParams["database"]>, "path" | "env">;
  assertCurrent?: () => void;
};
export type SecretStoreWriteParams = Omit<KernelWriteParams, "database"> & WorkerWriteOptions;
export type SecretStoreBatchWriteParams = Omit<KernelBatchParams, "database"> & WorkerWriteOptions;

function write(params: SecretStoreBatchWriteParams, capturePrevious: boolean) {
  const context = captureOpenClawStateWorkerContext(params.database);
  const { database: _database, assertCurrent, ...input } = params;
  const captured = structuredClone(input);
  const now = Date.now();
  for (const entry of captured.entries) {
    registerSecretValueForRedaction(entry.value);
    if (entry.expectedValue !== undefined) {
      registerSecretValueForRedaction(entry.expectedValue);
    }
  }
  const result = observeSecretStoreMutation(
    runOpenClawStateWorkerOperation(
      context,
      async (scope) => {
        const results = await scope.execute({
          type: "secrets.write",
          input: { ...captured, capturePrevious, now },
        });
        for (const written of results) {
          if (written.previous) {
            registerSecretValueForRedaction(written.previous.value);
          }
        }
        return results;
      },
      admission(context, assertCurrent),
    ),
    context.admission.databasePath,
    captured.entries.map((entry) => entry.name),
  );
  return { context, result };
}

export async function writeSecretStoreEntries(params: SecretStoreBatchWriteParams) {
  return (await write(params, false).result).map((result) => result.kind);
}

export async function writeSecretStoreEntry(params: SecretStoreWriteParams) {
  const { scope, database, updatedBy, inheritExistingKind, assertCurrent, ...entry } = params;
  const [kind] = await writeSecretStoreEntries({
    scope,
    database,
    updatedBy,
    inheritExistingKind,
    assertCurrent,
    entries: [entry],
  });
  if (!kind) {
    throw new Error("Secret store write returned no entry result.");
  }
  return kind;
}

export async function deleteSecretStoreEntry(
  params: Pick<SecretStoreWriteParams, "scope" | "name" | "database" | "assertCurrent">,
): Promise<void> {
  const context = captureOpenClawStateWorkerContext(params.database);
  const input = { scope: { ...params.scope }, name: params.name, now: Date.now() };
  await observeSecretStoreMutation(
    runOpenClawStateWorkerOperation(
      context,
      (owner) =>
        owner.execute({
          type: "secrets.delete",
          input,
        }),
      admission(context, params.assertCurrent),
    ),
    context.admission.databasePath,
    [params.name],
  );
}

export async function writeSecretStoreEntryWithRollback(params: SecretStoreWriteParams) {
  const { scope, database, updatedBy, inheritExistingKind, assertCurrent, ...entry } = params;
  const capturedScope = { ...scope };
  const writer = `${updatedBy ?? "secret-store"}:${randomUUID()}`;
  const pending = write(
    {
      scope: capturedScope,
      database,
      updatedBy: writer,
      inheritExistingKind,
      assertCurrent,
      entries: [entry],
    },
    true,
  );
  const [result] = await pending.result;
  if (!result) {
    throw new Error("Secret store write returned no entry result.");
  }
  const previous: SecretStoreWriteSnapshot | undefined = result.previous;
  let rollback: Promise<boolean> | undefined;
  return {
    rollback: () => {
      const now = Date.now();
      return (rollback ??= observeSecretStoreMutation(
        runOpenClawStateWorkerOperation(
          pending.context,
          (owner) =>
            owner.execute({
              type: "secrets.rollback",
              input: {
                scope: capturedScope,
                name: entry.name,
                expectedUpdatedBy: writer,
                previous,
                now,
              },
            }),
          admission(pending.context),
        ),
        pending.context.admission.databasePath,
        [entry.name],
      ));
    },
  };
}

export async function writeSecretStoreEntryForConfigRef(params: {
  baseName: string;
  value: string;
  updatedBy: string;
  assertCurrent?: () => void;
  database?: Pick<OpenClawStateDatabaseOptions, "path" | "env">;
}): Promise<string> {
  registerSecretValueForRedaction(params.value);
  assertSecretStoreValue(params.value, "secret", params.baseName);
  const context = captureOpenClawStateWorkerContext(params.database);
  const { name } = await runOpenClawStateWorkerOperation(
    context,
    (scope) =>
      scope.execute({
        type: "secrets.writeForConfigRef",
        input: {
          baseName: params.baseName,
          value: params.value,
          writer: params.updatedBy,
          now: Date.now(),
        },
      }),
    admission(context, () => params.assertCurrent?.()),
  );
  return name;
}

export async function updateSecretStoreAllowedHosts(
  params: Pick<
    SecretStoreWriteParams,
    "scope" | "name" | "database" | "assertCurrent" | "updatedBy"
  > & {
    allowedHosts: readonly string[];
    expectedEntry?: SecretStoreAllowedHostsExpectation;
  },
): Promise<void> {
  const context = captureOpenClawStateWorkerContext(params.database);
  const { database: _database, assertCurrent, ...input } = params;
  await observeSecretStoreMutation(
    runOpenClawStateWorkerOperation(
      context,
      (owner) =>
        owner.execute({
          type: "secrets.allowedHosts",
          input: { ...structuredClone(input), now: Date.now() },
        }),
      admission(context, assertCurrent),
    ),
    context.admission.databasePath,
    [params.name],
  );
}

export async function updateSecretStoreInjection(
  params: Pick<
    SecretStoreWriteParams,
    "scope" | "name" | "database" | "assertCurrent" | "updatedBy"
  > & { injection: SecretStoreInjection; allowedHosts?: readonly string[] },
): Promise<void> {
  const context = captureOpenClawStateWorkerContext(params.database);
  const { database: _database, assertCurrent, ...input } = params;
  await observeSecretStoreMutation(
    runOpenClawStateWorkerOperation(
      context,
      (owner) =>
        owner.execute({
          type: "secrets.injection",
          input: { ...structuredClone(input), now: Date.now() },
        }),
      admission(context, assertCurrent),
    ),
    context.admission.databasePath,
    [params.name],
  );
}
