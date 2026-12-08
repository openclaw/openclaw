import {
  createSqliteWorkerOperationAdmission,
  observeSqliteWorkerCommittedFacts,
} from "../infra/sqlite-worker-operation-admission.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { executeExistingOpenClawStateRead } from "./openclaw-state-db-readonly.js";
import {
  captureOpenClawStateReadWorkerContext,
  captureOpenClawStateWorkerContext,
} from "./openclaw-state-worker-context.js";
import { runOpenClawStateWorkerOperation } from "./openclaw-state-worker-store.js";
import type { GitHubPreviewConnection } from "./user-github-preview-connections.worker.js";
import { captureUserProfileAuthorityRead } from "./user-profile-events.js";

export type { GitHubPreviewConnection } from "./user-github-preview-connections.worker.js";

export type PreparedGitHubPreviewConnection = {
  sourceIdentity: object;
  read(): GitHubPreviewConnection | undefined;
  write(
    expectedGeneration: string | undefined,
    next: GitHubPreviewConnection | undefined,
  ): Promise<boolean>;
};

const selections = new WeakMap<object, Map<string, object>>();

export async function prepareGitHubPreviewConnection(
  owner: string,
): Promise<PreparedGitHubPreviewConnection> {
  const context = captureOpenClawStateReadWorkerContext();
  const path = context.admission.databasePath;
  const writeContext = captureOpenClawStateWorkerContext({ path });
  const { identity } = context.admission;
  const sourceIdentity = context.stateIntegrity?.lifetime.revision;
  const assertSourceCurrent = () => {
    context.admission.assertCurrent();
    writeContext.admission.assertCurrent();
    if (
      writeContext.admission.identity.key !== identity.key ||
      writeContext.admission.identity.birthtime !== identity.birthtime ||
      writeContext.stateIntegrity?.lifetime.revision !== sourceIdentity
    ) {
      throw new Error("GitHub preview connection database changed.");
    }
  };
  assertSourceCurrent();
  if (!sourceIdentity) {
    throw new Error("GitHub preview connection requires a database lifetime.");
  }
  const owners = selections.get(sourceIdentity) ?? new Map<string, object>();
  selections.set(sourceIdentity, owners);
  const selection = owners.get(owner) ?? {};
  owners.set(owner, selection);
  const authority = await captureUserProfileAuthorityRead(context.admission, undefined, "identity");
  const result = await executeExistingOpenClawStateRead(
    { path, env: context.environment },
    { type: "userGitHubPreviewConnections.read", input: { owner } },
    { current: true, context },
  );
  const profileIsCurrent = authority.bind(owner);
  const connection = result?.connection && Object.freeze(result.connection);
  if (connection) {
    registerSecretValueForRedaction(connection.accessToken);
    registerSecretValueForRedaction(connection.refreshToken);
  }
  const read = () => {
    assertSourceCurrent();
    if (owners.get(owner) !== selection || !profileIsCurrent?.()) {
      throw new Error("GitHub preview connection changed.");
    }
    return connection;
  };
  const write: PreparedGitHubPreviewConnection["write"] = async (expectedGeneration, next) => {
    const input = { owner, expectedGeneration, next: next && { ...next } };
    if (input.next) {
      registerSecretValueForRedaction(input.next.accessToken);
      registerSecretValueForRedaction(input.next.refreshToken);
    }
    try {
      return (
        (await runOpenClawStateWorkerOperation(
          writeContext,
          (scope) => scope.execute({ type: "userGitHubPreviewConnections.write", input }),
          {
            assertCurrent: assertSourceCurrent,
            existingOnly: true,
            createAdmission: () => {
              const admission = createSqliteWorkerOperationAdmission((request, grant) => {
                assertSourceCurrent();
                if (request.stage === "commit" && request.facts !== owner) {
                  throw new Error("Invalid GitHub preview connection commit facts.");
                }
                grant();
              });
              observeSqliteWorkerCommittedFacts(admission, ({ facts }) => {
                if (facts !== owner) {
                  throw new Error("Invalid GitHub preview connection commit receipt.");
                }
                owners.delete(owner);
              });
              return { admission, nativeLocations: [path] };
            },
          },
        )) ?? false
      );
    } catch (error) {
      owners.delete(owner);
      throw error;
    }
  };
  read();
  return { sourceIdentity, read, write };
}
