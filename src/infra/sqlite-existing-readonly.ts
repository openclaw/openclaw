import fs from "node:fs";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "../state/openclaw-state-db-contract.js";
import {
  openNodeSqliteDatabase,
  resolveImmutableSqliteFileUri,
  resolveReadOnlyShmSqliteFileUri,
} from "./node-sqlite.js";

function isClosedWalStore(file: string): boolean {
  const header = Buffer.alloc(20);
  const fd = fs.openSync(file, "r");
  try {
    return fs.readSync(fd, header, 0, 20, 0) === 20 && header[18] === 2 && header[19] === 2;
  } finally {
    fs.closeSync(fd);
  }
}

export function openExistingSqliteReadOnly(file: string) {
  if (fs.existsSync(`${file}-wal`)) {
    return openNodeSqliteDatabase(resolveReadOnlyShmSqliteFileUri(file), { readOnly: true });
  }
  if (!fs.existsSync(`${file}-journal`) && isClosedWalStore(file)) {
    return openNodeSqliteDatabase(resolveImmutableSqliteFileUri(file), { readOnly: true });
  }
  return openNodeSqliteDatabase(file, { readOnly: true, timeout: OPENCLAW_SQLITE_BUSY_TIMEOUT_MS });
}
