import { createHash } from "node:crypto";
import path from "node:path";
import { resolveIMessageHomeDir } from "../cli-path.js";
import { getIMessageRuntime } from "../runtime.js";

const IMESSAGE_RECOVERY_CURSOR_NAMESPACE = "imessage.recovery-cursor";
const IMESSAGE_RECOVERY_CURSOR_MAX_ENTRIES = 64;
const RECOVERY_CURSOR_STORE_OPTIONS = {
  namespace: IMESSAGE_RECOVERY_CURSOR_NAMESPACE,
  maxEntries: IMESSAGE_RECOVERY_CURSOR_MAX_ENTRIES,
};

const LEGACY_CATCHUP_CURSOR_NAMESPACE = "imessage.catchup-cursors";
const LEGACY_CATCHUP_CURSOR_MAX_ENTRIES = 256;

type RecoveryCursor = { lastRowid: number };
let cursorWrites: Promise<unknown> = Promise.resolve();

function openRecoveryCursorStore() {
  return getIMessageRuntime().state.openKeyedStoreV2<RecoveryCursor>(RECOVERY_CURSOR_STORE_OPTIONS);
}

function normalizeLocalDbPath(dbPath: string): string {
  let resolved = dbPath.trim();
  if (resolved.startsWith("~")) {
    const home = resolveIMessageHomeDir();
    if (home) {
      resolved = path.join(home, resolved.slice(1).replace(/^\/+/, ""));
    }
  }
  return path.resolve(resolved);
}

export function resolveIMessageRecoveryCursorDbIdentity(params: {
  cliPath?: string;
  dbPath?: string;
  remoteHost?: string;
}): string {
  const remoteHost = params.remoteHost?.trim();
  if (remoteHost) {
    return `remote:${remoteHost}:${params.dbPath?.trim() || "default"}`;
  }
  const dbPath = params.dbPath?.trim();
  if (dbPath) {
    return `local:${normalizeLocalDbPath(dbPath)}`;
  }
  const cliPath = params.cliPath?.trim();
  const isDefaultCli = !cliPath || cliPath === "imsg" || path.basename(cliPath) === "imsg";
  if (isDefaultCli) {
    const home = resolveIMessageHomeDir();
    return home
      ? `local:${normalizeLocalDbPath(path.join(home, "Library", "Messages", "chat.db"))}`
      : "local:default";
  }
  return `local:cli:${cliPath}`;
}

function recoveryCursorStoreKey(accountId: string, dbIdentity: string): string {
  return createHash("sha256")
    .update(JSON.stringify([accountId, dbIdentity]), "utf8")
    .digest("hex")
    .slice(0, 32);
}

function legacyNulRecoveryCursorStoreKey(accountId: string, dbIdentity: string): string {
  return `${accountId}\u0000${dbIdentity}`;
}

type RecoveryCursorUpdate =
  | { kind: "advance"; rowid: number }
  | { kind: "rewind"; rowid: number; expectedRowid: number };

function decideRecoveryCursorUpdate(
  current: RecoveryCursor | undefined,
  update: RecoveryCursorUpdate,
): RecoveryCursor | undefined {
  if (update.kind === "rewind") {
    if (current?.lastRowid !== update.expectedRowid) {
      return undefined;
    }
  } else if (current && current.lastRowid >= update.rowid) {
    return undefined;
  }
  return { lastRowid: update.rowid };
}

function applyRecoveryCursorUpdate(
  key: string,
  update: RecoveryCursorUpdate,
): Promise<RecoveryCursor | undefined> {
  const write = cursorWrites.then(async () => {
    const store = openRecoveryCursorStore();
    const current = await store.lookup(key);
    const next = decideRecoveryCursorUpdate(current, update);
    if (!next) {
      return current;
    }
    await store.register(key, next);
    return next;
  });
  cursorWrites = write.catch(() => {});
  return write;
}

async function readRecoveryCursor(accountId: string, dbIdentity: string): Promise<number | null> {
  const store = openRecoveryCursorStore();
  const key = recoveryCursorStoreKey(accountId, dbIdentity);
  const value = await store.lookup(key);
  if (value) {
    return Number.isFinite(value.lastRowid) ? value.lastRowid : null;
  }
  const nulKey = legacyNulRecoveryCursorStoreKey(accountId, dbIdentity);
  const hasNulKey = (await store.entries()).some((entry) => entry.key === nulKey);
  const legacy = await store.consume(hasNulKey ? nulKey : accountId);
  if (legacy && Number.isFinite(legacy.lastRowid)) {
    await store.registerIfAbsent(key, { lastRowid: legacy.lastRowid });
    const adopted = await store.lookup(key);
    return adopted && Number.isFinite(adopted.lastRowid) ? adopted.lastRowid : null;
  }
  return null;
}

async function migrateLegacyCatchupCursor(
  accountId: string,
  dbIdentity: string,
): Promise<number | null> {
  const legacy = getIMessageRuntime().state.openKeyedStoreV2<{ lastSeenRowid?: unknown }>({
    namespace: LEGACY_CATCHUP_CURSOR_NAMESPACE,
    maxEntries: LEGACY_CATCHUP_CURSOR_MAX_ENTRIES,
  });
  const key = createHash("sha256").update(accountId, "utf8").digest("hex").slice(0, 32);
  const value = await legacy.consume(key);
  const rowid =
    typeof value?.lastSeenRowid === "number" && Number.isFinite(value.lastSeenRowid)
      ? value.lastSeenRowid
      : null;
  if (rowid !== null) {
    await advanceIMessageRecoveryCursor(accountId, dbIdentity, rowid);
  }
  return rowid;
}

async function reconcileRecoveryCursorToWatermark(
  accountId: string,
  dbIdentity: string,
  cursorRowid: number | null,
  watermarkRowid: number | null,
): Promise<number | null> {
  if (cursorRowid === null || watermarkRowid === null || cursorRowid <= watermarkRowid) {
    return cursorRowid;
  }
  try {
    const current = await applyRecoveryCursorUpdate(recoveryCursorStoreKey(accountId, dbIdentity), {
      kind: "rewind",
      rowid: watermarkRowid,
      expectedRowid: cursorRowid,
    });
    return current?.lastRowid ?? watermarkRowid;
  } catch {
    return watermarkRowid;
  }
}

export async function loadIMessageRecoveryCursor(
  accountId: string,
  dbIdentity: string,
  options: { watermarkRowid?: number | null } = {},
): Promise<number | null> {
  const watermarkRowid =
    typeof options.watermarkRowid === "number" && Number.isFinite(options.watermarkRowid)
      ? options.watermarkRowid
      : null;
  const current = await readRecoveryCursor(accountId, dbIdentity);
  if (current !== null) {
    return await reconcileRecoveryCursorToWatermark(accountId, dbIdentity, current, watermarkRowid);
  }
  return await reconcileRecoveryCursorToWatermark(
    accountId,
    dbIdentity,
    await migrateLegacyCatchupCursor(accountId, dbIdentity),
    watermarkRowid,
  );
}

export async function advanceIMessageRecoveryCursor(
  accountId: string,
  dbIdentity: string,
  rowid: number,
): Promise<void> {
  if (!Number.isFinite(rowid)) {
    return;
  }
  try {
    await applyRecoveryCursorUpdate(recoveryCursorStoreKey(accountId, dbIdentity), {
      kind: "advance",
      rowid,
    });
  } catch {}
}
