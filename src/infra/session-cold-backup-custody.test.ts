import { expect, it, vi } from "vitest";
import { createDeferredCore } from "../shared/deferred.js";
import {
  tryWithSessionColdFileUnlink,
  withSessionColdBackupCustody,
} from "./session-cold-backup-custody.js";

it("defers unlink until every overlapping backup settles, including a failed backup", async () => {
  const first = createDeferredCore();
  const second = createDeferredCore();
  const failure = new Error("backup failed");
  const backup = withSessionColdBackupCustody(() => first.promise);
  const overlapping = withSessionColdBackupCustody(() => second.promise);
  const unlink = vi.fn(async () => "unlinked");

  await expect(tryWithSessionColdFileUnlink(unlink)).resolves.toBeUndefined();
  first.resolve();
  await backup;
  await expect(tryWithSessionColdFileUnlink(unlink)).resolves.toBeUndefined();
  expect(unlink).not.toHaveBeenCalled();

  const failed = expect(overlapping).rejects.toBe(failure);
  second.reject(failure);
  await failed;
  await expect(tryWithSessionColdFileUnlink(unlink)).resolves.toBe("unlinked");
});

it("waits before taking a backup snapshot and releases custody even when unlink fails", async () => {
  const unlinkGate = createDeferredCore();
  const backupGate = createDeferredCore<string>();
  const failure = new Error("unlink failed");
  const unlink = tryWithSessionColdFileUnlink(() => unlinkGate.promise);
  const capture = vi.fn(() => backupGate.promise);
  const backup = withSessionColdBackupCustody(capture);
  const otherUnlink = vi.fn(async () => true);

  await expect(tryWithSessionColdFileUnlink(otherUnlink)).resolves.toBeUndefined();
  expect(capture).not.toHaveBeenCalled();
  const failed = expect(unlink).rejects.toBe(failure);
  unlinkGate.reject(failure);
  await failed;
  expect(capture).toHaveBeenCalledOnce();
  await expect(tryWithSessionColdFileUnlink(otherUnlink)).resolves.toBeUndefined();
  expect(otherUnlink).not.toHaveBeenCalled();

  backupGate.resolve("captured");
  await expect(backup).resolves.toBe("captured");
  await expect(tryWithSessionColdFileUnlink(otherUnlink)).resolves.toBe(true);
});
