import fs from "node:fs/promises";
import path from "node:path";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import { isPathStrictlyInside } from "openclaw/plugin-sdk/file-access-runtime";
import { getChildLogger, info, success, type RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { hasNonEmptyString, isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { safeParseJson } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveOAuthDir } from "./auth-store.runtime.js";
import {
  assertWebCredsPathRegularFileOrMissing,
  isWhatsAppBaileysAuthFileName,
  readWebCredsJsonRaw,
  resolveWebCredsBackupPath,
  resolveWebCredsPath,
} from "./creds-files.js";
import { writeWebCredsRawAtomically } from "./creds-persistence.js";

export type WhatsAppLoginCleanupMode = "preserve-linked" | "clear-existing";
export type WhatsAppWebAuthClearResult = "not-needed" | "cleared" | "not-cleared";

export function classifyWebCreds(value: unknown): "linked" | "partial" | "unlinked" {
  if (
    !isRecord(value) ||
    !isRecord(value.me) ||
    !(hasNonEmptyString(value.me.id) || hasNonEmptyString(value.me.lid))
  ) {
    return "unlinked";
  }
  if (
    hasNonEmptyString(value.pairingCode) &&
    !(value.account && typeof value.account === "object") &&
    !(Array.isArray(value.signalIdentities) && value.signalIdentities.length > 0)
  ) {
    return "partial";
  }
  return "linked";
}

function isValidJson(raw: string): boolean {
  try {
    JSON.parse(raw);
    return true;
  } catch {
    return false;
  }
}

async function readLinkedBackup(authDir: string): Promise<string | null> {
  const raw = await readWebCredsJsonRaw(resolveWebCredsBackupPath(authDir));
  return raw && classifyWebCreds(safeParseJson(raw)) === "linked" ? raw : null;
}

async function needsLoginCleanup(
  authDir: string,
  mode: WhatsAppLoginCleanupMode,
): Promise<boolean> {
  const raw = await readWebCredsJsonRaw(resolveWebCredsPath(authDir));
  if (mode === "preserve-linked") {
    return raw !== null && classifyWebCreds(safeParseJson(raw)) === "partial";
  }
  return (raw !== null && isValidJson(raw)) || (await readLinkedBackup(authDir)) !== null;
}

export async function restoreCredsFromBackupIfNeeded(
  authDir: string,
  options?: { beforeCredentialPersistence?: () => Promise<void> },
): Promise<boolean> {
  const credsPath = resolveWebCredsPath(authDir);
  try {
    await assertWebCredsPathRegularFileOrMissing(credsPath);
  } catch {
    return false;
  }
  const raw = await readWebCredsJsonRaw(credsPath);
  if (raw && isValidJson(raw)) {
    return false;
  }
  const content = await readLinkedBackup(authDir);
  if (!content) {
    return false;
  }
  await options?.beforeCredentialPersistence?.();
  try {
    await writeWebCredsRawAtomically({
      filePath: credsPath,
      content,
      tempPrefix: ".creds.restore",
    });
  } catch {
    return false;
  }
  getChildLogger({ module: "web-session" }).warn(
    { credsPath },
    "restored corrupted WhatsApp creds.json from backup",
  );
  return true;
}

async function clearBaileysAuthFiles(
  authDir: string,
  beforeCredentialPersistence?: () => Promise<void>,
) {
  const rootStats = await fs.lstat(authDir).catch(() => null);
  if (!rootStats?.isDirectory() || rootStats.isSymbolicLink()) {
    return;
  }
  const entries = await fs.readdir(authDir, { withFileTypes: true });
  const credentialFiles = entries.filter(
    (entry) => entry.isFile() && isWhatsAppBaileysAuthFileName(entry.name),
  );
  if (credentialFiles.length === 0) {
    return;
  }
  await beforeCredentialPersistence?.();
  await Promise.all(
    credentialFiles.map(async (entry) => {
      await fs.rm(path.join(authDir, entry.name), { force: true });
    }),
  );
}

async function shouldClearOnLogout(authDir: string, isLegacyAuthDir: boolean): Promise<boolean> {
  try {
    const stats = await fs.lstat(authDir);
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      return false;
    }
    if (isLegacyAuthDir) {
      const entries = await fs.readdir(authDir, { withFileTypes: true });
      return entries.some((entry) => {
        if (!entry.isFile()) {
          return false;
        }
        return isWhatsAppBaileysAuthFileName(entry.name);
      });
    }
    const credsStats = await fs.lstat(resolveWebCredsPath(authDir)).catch(() => null);
    if (credsStats?.isFile()) {
      return true;
    }
    const backupStats = await fs.lstat(resolveWebCredsBackupPath(authDir)).catch(() => null);
    return backupStats?.isFile() === true;
  } catch (error) {
    return extractErrorCode(error) !== "ENOENT";
  }
}

async function pathHasSymlinkComponent(baseDir: string, targetPath: string): Promise<boolean> {
  const relativePath = path.relative(baseDir, targetPath);
  let currentPath = baseDir;
  for (const segment of relativePath.split(path.sep)) {
    currentPath = path.join(currentPath, segment);
    const stats = await fs.lstat(currentPath).catch(() => null);
    if (!stats || stats.isSymbolicLink()) {
      return true;
    }
  }
  return false;
}

type WebAuthDirOwnership =
  | { kind: "owned"; authDir: string }
  | { kind: "unsafe-owned" }
  | { kind: "external" };

async function isLegacyWebAuthDir(authDir: string): Promise<boolean> {
  const legacyAuthDir = path.resolve(resolveOAuthDir());
  const resolvedAuthDir = path.resolve(authDir);
  if (resolvedAuthDir !== legacyAuthDir) {
    return false;
  }
  const stats = await fs.lstat(resolvedAuthDir).catch(() => null);
  return stats?.isDirectory() === true && !stats.isSymbolicLink();
}

async function classifyWebAuthDirOwnership(authDir: string): Promise<WebAuthDirOwnership> {
  const whatsappAuthBase = path.resolve(resolveOAuthDir(), "whatsapp");
  const resolvedAuthDir = path.resolve(authDir);
  if (!isPathStrictlyInside(whatsappAuthBase, resolvedAuthDir)) {
    return { kind: "external" };
  }

  const [baseRealPath, authDirRealPath] = await Promise.all([
    fs.realpath(whatsappAuthBase).catch(() => null),
    fs.realpath(resolvedAuthDir).catch(() => null),
  ]);
  if (!baseRealPath || !authDirRealPath) {
    return { kind: "unsafe-owned" };
  }
  if (!isPathStrictlyInside(baseRealPath, authDirRealPath)) {
    return { kind: "unsafe-owned" };
  }
  if (await pathHasSymlinkComponent(whatsappAuthBase, resolvedAuthDir)) {
    return { kind: "unsafe-owned" };
  }
  return { kind: "owned", authDir: resolvedAuthDir };
}

export async function clearWebAuthFiles(params: {
  authDir: string;
  isLegacyAuthDir: boolean;
  mode: WhatsAppLoginCleanupMode | "logout";
  runtime: RuntimeEnv;
  beforeCredentialPersistence?: () => Promise<void>;
}): Promise<WhatsAppWebAuthClearResult> {
  if (params.mode === "logout") {
    if (!(await shouldClearOnLogout(params.authDir, params.isLegacyAuthDir))) {
      params.runtime.log(info("No WhatsApp Web session found; nothing to delete."));
      return "not-needed";
    }
  } else if (!(await needsLoginCleanup(params.authDir, params.mode))) {
    return "not-needed";
  }
  if (params.isLegacyAuthDir) {
    if (!(await isLegacyWebAuthDir(params.authDir))) {
      params.runtime.log(
        info("Skipped WhatsApp Web credential cleanup outside the managed legacy auth directory."),
      );
      return "not-cleared";
    }
    await clearBaileysAuthFiles(params.authDir, params.beforeCredentialPersistence);
  } else {
    const ownership = await classifyWebAuthDirOwnership(params.authDir);
    if (ownership.kind === "owned") {
      await params.beforeCredentialPersistence?.();
      await fs.rm(ownership.authDir, { recursive: true, force: true });
    } else if (ownership.kind === "unsafe-owned") {
      params.runtime.log(
        info(
          "Skipped WhatsApp Web credential cleanup because the auth directory crosses a symlink boundary.",
        ),
      );
      return "not-cleared";
    } else {
      params.runtime.log(
        info("Skipped WhatsApp Web credential cleanup outside the managed auth directory."),
      );
      return "not-cleared";
    }
  }
  params.runtime.log(success("Cleared WhatsApp Web credentials."));
  return "cleared";
}
