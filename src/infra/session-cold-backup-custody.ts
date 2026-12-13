import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const custody = resolveGlobalSingleton<{ backups: number; unlink?: Promise<void> }>(
  Symbol.for("openclaw.sessionColdBackupCustody"),
  () => ({ backups: 0 }),
);

export async function withSessionColdBackupCustody<T>(operation: () => Promise<T>): Promise<T> {
  custody.backups += 1;
  try {
    if (custody.unlink) {
      await custody.unlink;
    }
    return await operation();
  } finally {
    custody.backups -= 1;
  }
}

export async function tryWithSessionColdFileUnlink<T>(
  operation: () => Promise<T>,
): Promise<T | undefined> {
  if (custody.backups > 0 || custody.unlink) {
    return undefined;
  }
  const { promise, resolve } = createDeferredCore();
  custody.unlink = promise;
  try {
    return await operation();
  } finally {
    custody.unlink = undefined;
    resolve();
  }
}
