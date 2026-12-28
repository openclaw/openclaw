import {
  assertExistingDatabaseIdentity,
  type DatabasePathIdentity,
} from "../../infra/sqlite-worker-identity.js";
import {
  captureOpenClawAgentDatabaseReadValidation,
  hasRevokedOpenClawAgentDatabaseValidation,
} from "../../state/openclaw-agent-db-validation-cache.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import type { SessionAccessScope } from "./session-accessor.sqlite-contract.js";
import {
  resolveSqliteScope,
  toDatabaseOptions,
  type ResolvedSqliteScope,
} from "./session-accessor.sqlite-scope.js";
import {
  assertSessionStoreReadCandidate,
  captureSessionStoreCandidateIdentities,
} from "./session-store-read-candidates.js";
import { prepareSessionStoreCandidatesInWorker } from "./session-transcript-worker-resources.js";

export async function captureSessionStoreReadTarget(
  scope: SessionAccessScope,
  changedMessage: string,
  pointRead?: true,
) {
  const logical = resolveSqliteScope({ ...scope, storePath: undefined });
  const storePath =
    logical.path ?? scope.storePath ?? resolveOpenClawAgentSqlitePath(toDatabaseOptions(logical));
  const admitted = await captureOpenClawAgentDatabaseReadValidation({
    agentId: toDatabaseOptions(logical).agentId,
    path: storePath,
  });
  const prepared = admitted?.canonicalPath === storePath ? admitted : undefined;
  const candidates = prepared
    ? []
    : (await prepareSessionStoreCandidatesInWorker({ storePath }, pointRead)).candidates;
  const identities = captureSessionStoreCandidateIdentities(candidates);
  const nativeCandidates = candidates.map((candidate) => ({
    path: candidate.path,
    physicalPath: candidate.physicalPath,
    scope: candidate.scope,
  }));
  return {
    async resolve(resolved: ResolvedSqliteScope) {
      const options = {
        ...toDatabaseOptions(resolved),
        path: resolveOpenClawAgentSqlitePath(toDatabaseOptions(resolved)),
      };
      const validateRead = (sources: readonly { path: string; identity: DatabasePathIdentity }[]) =>
        prepareSessionStoreCandidatesInWorker(
          {
            validate: {
              readCustody: prepared
                ? []
                : [{ sourcePath: options.path, candidates: nativeCandidates }],
              candidates: [],
              sources,
            },
          },
          pointRead,
        );
      const selected = prepared ? undefined : await validateRead([]);
      const selectedPath =
        selected && "readPaths" in selected ? selected.readPaths?.[0] : undefined;
      const identity = prepared
        ? {
            key: `file:${prepared.validation.identity}`,
            birthtime: prepared.validation.birthtime,
            canonicalPath: prepared.canonicalPath,
          }
        : selectedPath
          ? identities.get(selectedPath)
          : undefined;
      if (!identity) {
        throw new Error(changedMessage);
      }
      let current = prepared;
      const renew = async (prepare?: () => Promise<void>) => {
        let next = await captureOpenClawAgentDatabaseReadValidation(options, "admission");
        if (!next && prepare) {
          await prepare();
          next = await captureOpenClawAgentDatabaseReadValidation(options, "admission");
        }
        if (!next) {
          current?.assertCurrent();
          throw new Error(changedMessage);
        }
        if (
          next.canonicalPath !== identity.canonicalPath ||
          next.validation.birthtime !== identity.birthtime ||
          `file:${next.validation.identity}` !== identity.key
        ) {
          throw new Error(changedMessage);
        }
        next.assertCurrent();
        return next;
      };
      const replacement = (prepare?: () => Promise<void>) =>
        current && hasRevokedOpenClawAgentDatabaseValidation(current, current.validation)
          ? renew(prepare)
          : undefined;
      const assertReadCurrent = () => {
        if (current) {
          current.assertCurrent();
          if (options.path !== current.canonicalPath) {
            throw new Error(changedMessage);
          }
        } else {
          assertSessionStoreReadCandidate(options.path, nativeCandidates);
          assertExistingDatabaseIdentity(options.path, identity.key, identity.birthtime);
        }
      };
      return {
        options,
        identity,
        preparePendingClaim: (prepare: () => Promise<void>) =>
          replacement(prepare)?.then((next) => {
            next.assertCurrent();
            current = next;
          }),
        preparePendingSettlement: (prepare?: () => Promise<void>) =>
          replacement(prepare)?.then((next) => () => {
            next.assertCurrent();
            assertExistingDatabaseIdentity(options.path, identity.key, identity.birthtime);
          }),
        source: {
          agentId: options.agentId,
          path: options.path,
          databaseIdentity: identity.key.slice(5),
          databaseBirthtime: identity.birthtime,
        },
        assertReadCurrent,
        async assertReadCurrentAsync() {
          if (prepared) {
            assertReadCurrent();
          } else {
            await validateRead([{ path: options.path, identity }]);
          }
        },
        async assertCurrentAsync() {
          if (prepared) {
            assertReadCurrent();
          }
          await validateRead([{ path: options.path, identity }]);
          if (prepared) {
            assertReadCurrent();
          }
        },
        assertCurrent: () => {
          assertReadCurrent();
          if (prepared) {
            assertExistingDatabaseIdentity(options.path, identity.key, identity.birthtime);
          }
        },
      };
    },
  };
}
