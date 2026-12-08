import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { z } from "zod";
import type { EngineConnection } from "../infra/sql-connection.js";
import { runSqliteReadSnapshotSync } from "../infra/sqlite-transaction.js";
import {
  deferSqliteWorkerCommitReceipt,
  requestSqliteWorkerOperationAdmission,
} from "../infra/sqlite-worker-operation-admission.js";
import {
  GitHubPreviewStateError,
  readGitHubPreviewSecret,
  writeGitHubPreviewSecret,
} from "../secrets/store/secret-store-hidden-github.kernel.js";
import {
  githubAppClientIdSchema,
  githubOAuthRefreshFields,
  githubOAuthSecret,
} from "../shared/github-oauth-values.js";
import { resolvePersonalGitHubOwnerInDatabase } from "./user-github-connections.kernel.js";
import type {
  WorkerOperationHandlers,
  WorkerWriteOperationContext,
} from "./worker-operation-registry.js";

const connectionSchema = z
  .strictObject({
    clientId: githubAppClientIdSchema,
    generation: z.string().uuid(),
    accountId: githubOAuthRefreshFields.accountId,
    login: githubOAuthRefreshFields.login,
    accessToken: githubOAuthSecret,
    refreshToken: githubOAuthRefreshFields.refreshToken,
    accessExpiresAtMs: githubOAuthRefreshFields.accessExpiresAtMs,
    refreshExpiresAtMs: githubOAuthRefreshFields.refreshExpiresAtMs,
  })
  .refine(({ accessExpiresAtMs, refreshExpiresAtMs }) => refreshExpiresAtMs > accessExpiresAtMs);

export type GitHubPreviewConnection = z.infer<typeof connectionSchema>;

function parseConnection(value: unknown): GitHubPreviewConnection {
  const parsed = connectionSchema.safeParse(value);
  if (!parsed.success) {
    throw new GitHubPreviewStateError();
  }
  return parsed.data;
}

function readConnection(db: EngineConnection, owner: string): GitHubPreviewConnection | undefined {
  const raw = readGitHubPreviewSecret(db, owner);
  return raw === undefined ? undefined : parseConnection(safeParseJson(raw));
}

export const userGitHubPreviewReadOperations = {
  "userGitHubPreviewConnections.read": ({ owner }: { owner: string }, db) => ({
    type: "userGitHubPreviewConnections.read" as const,
    connection: runSqliteReadSnapshotSync(db, () => {
      if (resolvePersonalGitHubOwnerInDatabase(owner, db) !== owner) {
        throw new Error("GitHub preview connection owner changed.");
      }
      return readConnection(db, owner);
    }),
  }),
} satisfies WorkerOperationHandlers<EngineConnection>;

export const userGitHubPreviewWriteOperations = {
  "userGitHubPreviewConnections.write": (
    input: { owner: string; expectedGeneration?: string; next?: GitHubPreviewConnection },
    context,
  ) =>
    context.write(
      ({ db }) => {
        requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: undefined });
        const { owner, expectedGeneration, next } = input;
        if (resolvePersonalGitHubOwnerInDatabase(owner, db) !== owner) {
          return false;
        }
        const current = readConnection(db, owner);
        if (current?.generation !== expectedGeneration) {
          return false;
        }
        if (
          next &&
          current?.generation === next.generation &&
          (current.clientId !== next.clientId || current.accountId !== next.accountId)
        ) {
          throw new Error("Changing the GitHub preview account or app requires a new generation.");
        }
        writeGitHubPreviewSecret(db, owner, next ? JSON.stringify(parseConnection(next)) : null);
        requestSqliteWorkerOperationAdmission({ stage: "commit", facts: owner });
        deferSqliteWorkerCommitReceipt(db, owner);
        return true;
      },
      { operationLabel: "users.githubPreview.write" },
    ),
} satisfies WorkerOperationHandlers<WorkerWriteOperationContext>;
