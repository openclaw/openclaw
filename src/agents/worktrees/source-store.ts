import { randomUUID } from "node:crypto";
import { executeExistingOpenClawStateRead } from "../../state/openclaw-state-db-readonly.js";
import { runWorktreeRunEndCommand } from "./registry-run-end.js";
import { captureWorktreeRunEndContext } from "./run-end-lifecycle.js";
import type {
  ManagedWorktreeSource,
  WorktreeSourceTransport,
  WorktreeWorkerAuthority,
} from "./types.js";

export async function readWorktreeSourceAccesses(env: NodeJS.ProcessEnv, sourceIds: string[]) {
  const context = captureWorktreeRunEndContext(env);
  const result = await executeExistingOpenClawStateRead(
    { env: context.environment, path: context.admission.databasePath },
    { type: "worktreeSources.accesses", input: { sourceIds } },
    { context, current: true },
  );
  context.admission.assertCurrent();
  return result?.accesses ?? [];
}

export async function readWorktreeSourceExposures(env: NodeJS.ProcessEnv) {
  const context = captureWorktreeRunEndContext(env);
  const result = await executeExistingOpenClawStateRead(
    { env: context.environment, path: context.admission.databasePath },
    { type: "worktreeSources.exposures", input: undefined },
    { context, current: true },
  );
  context.admission.assertCurrent();
  return result?.paths ?? [];
}

export async function listWorktreeSources(env: NodeJS.ProcessEnv) {
  const context = captureWorktreeRunEndContext(env);
  const result = await executeExistingOpenClawStateRead(
    { env: context.environment, path: context.admission.databasePath },
    { type: "worktreeSources.list", input: undefined },
    { context, current: true },
  );
  context.admission.assertCurrent();
  return result?.sources ?? [];
}

export async function readWorktreeSourceStashHistory(env: NodeJS.ProcessEnv, originKey: string) {
  const context = captureWorktreeRunEndContext(env);
  const result = await executeExistingOpenClawStateRead(
    { env: context.environment, path: context.admission.databasePath },
    { type: "worktreeSources.stashHistory", input: { originKey } },
    { context, current: true },
  );
  context.admission.assertCurrent();
  return result;
}

export function recordWorktreeSourceExposure(
  env: NodeJS.ProcessEnv,
  paths: readonly string[],
  sourceIds: readonly string[],
  trustedTransports: Array<{ id: string; transport: WorktreeSourceTransport }>,
  authority?: WorktreeWorkerAuthority,
) {
  return runWorktreeRunEndCommand(
    captureWorktreeRunEndContext(env),
    {
      type: "worktrees.recordSourceExposure",
      input: {
        value: { paths, sourceIds, trustedTransports, now: Date.now() },
        receipt: randomUUID(),
      },
    },
    authority,
  );
}

export async function readWorktreeSource(env: NodeJS.ProcessEnv, id: string) {
  const context = captureWorktreeRunEndContext(env);
  const result = await executeExistingOpenClawStateRead(
    { env: context.environment, path: context.admission.databasePath },
    { type: "worktreeSources.get", input: { id } },
    { context, current: true },
  );
  context.admission.assertCurrent();
  return result?.source;
}

export async function findCapturedWorktreeSource(env: NodeJS.ProcessEnv, originKey: string) {
  const context = captureWorktreeRunEndContext(env);
  const result = await executeExistingOpenClawStateRead(
    { env: context.environment, path: context.admission.databasePath },
    { type: "worktreeSources.capture", input: { originKey } },
    { context, current: true },
  );
  context.admission.assertCurrent();
  return result?.source;
}

export async function findWorktreeSource(env: NodeJS.ProcessEnv, storagePath: string) {
  const context = captureWorktreeRunEndContext(env);
  const result = await executeExistingOpenClawStateRead(
    { env: context.environment, path: context.admission.databasePath },
    { type: "worktreeSources.find", input: { storagePath } },
    { context, current: true },
  );
  context.admission.assertCurrent();
  return result?.source;
}

export async function readWorktreeSourceMigration(env: NodeJS.ProcessEnv, worktreeId: string) {
  const context = captureWorktreeRunEndContext(env);
  const result = await executeExistingOpenClawStateRead(
    { env: context.environment, path: context.admission.databasePath },
    { type: "worktreeSources.migration", input: { worktreeId } },
    { context, current: true },
  );
  context.admission.assertCurrent();
  return result?.migration;
}

export function writeWorktreeSource(
  env: NodeJS.ProcessEnv,
  source: ManagedWorktreeSource,
  authority?: WorktreeWorkerAuthority,
) {
  return runWorktreeRunEndCommand(
    captureWorktreeRunEndContext(env),
    { type: "worktrees.writeSource", input: { value: source, receipt: randomUUID() } },
    authority,
  );
}

export function writeWorktreeSourceMigration(
  env: NodeJS.ProcessEnv,
  input: {
    migrationId: string;
    worktreeId: string;
    sourceId?: string;
    receipt: string;
    now: number;
  },
  authority?: WorktreeWorkerAuthority,
) {
  return runWorktreeRunEndCommand(
    captureWorktreeRunEndContext(env),
    { type: "worktrees.writeSourceMigration", input: { value: input, receipt: randomUUID() } },
    authority,
  );
}
