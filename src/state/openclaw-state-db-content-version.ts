import fs from "node:fs";
import { canRetainDigest } from "../infra/sqlite-file-generation.js";
import { readSqliteSourceContentVersionSync } from "../infra/sqlite-snapshot-source.js";
import { getOpenClawDatabaseMaintenanceScope } from "./openclaw-state-db-async-lifecycle.js";
import {
  captureOpenClawStateDatabaseReadAdmission,
  openClawStateDatabaseCache,
} from "./openclaw-state-db-cache.js";
import { isExistingOpenClawStateSchema } from "./openclaw-state-db-schema-policy.js";
import { existingPathOrUndefined } from "./openclaw-state-db.paths.js";

const versions = new WeakMap<object, { admission: object; fingerprint: string; version: string }>();

function observeFamily(pathname: string) {
  const observedAtNs = BigInt(Date.now()) * 1_000_000n;
  const canonical = fs.realpathSync.native(pathname);
  let stable = true;
  let regular = true;
  const fingerprint = ["", "-wal", "-journal"]
    .map((suffix) => {
      const stat = fs.lstatSync(canonical + suffix, { bigint: true, throwIfNoEntry: false });
      if (stat) {
        regular &&= stat.isFile();
        stable &&= canRetainDigest(stat, observedAtNs);
      }
      const identity = stat && [
        stat.dev,
        stat.ino,
        stat.size,
        stat.birthtimeNs,
        stat.mtimeNs,
        stat.ctimeNs,
      ];
      return `${canonical}:${identity?.join(":")}`;
    })
    .join("|");
  return { fingerprint, stable, regular };
}

export function readAdmittedStateContentVersion(
  pathname: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const assertCurrent = () => {
    getOpenClawDatabaseMaintenanceScope()?.assertReadAdmission();
    openClawStateDatabaseCache.assertOpenClawStateDatabaseFreshOpenAllowedAtPath(pathname, env);
  };
  assertCurrent();
  if (existingPathOrUndefined(pathname) === undefined) {
    return undefined;
  }
  const { fingerprint, stable, regular } = observeFamily(pathname);
  const admission = captureOpenClawStateDatabaseReadAdmission(pathname);
  const owner = regular && (stable ? admission : getOpenClawDatabaseMaintenanceScope());
  const previous = owner ? versions.get(owner) : undefined;
  const hit = previous?.admission === admission && previous.fingerprint === fingerprint;
  const version = hit ? previous.version : readSqliteSourceContentVersionSync(pathname);
  assertCurrent();
  if (version === undefined) {
    return undefined;
  }
  const schema = isExistingOpenClawStateSchema(pathname);
  if (fingerprint !== observeFamily(pathname).fingerprint) {
    return undefined;
  }
  if (owner && !hit) {
    versions.set(owner, { admission, fingerprint, version });
  }
  return `${schema}:${version}:${fingerprint}`;
}
