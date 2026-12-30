import fs from "node:fs/promises";
import path from "node:path";
import { inspectPathPermissions } from "@openclaw/fs-safe/permissions";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { parseDocument } from "yaml";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { readSecureFile } from "../infra/fs-safe.js";
import { resolveConfiguredGitHubHost } from "./github-host.js";

export const GITHUB_EXEC_CREDENTIAL_UNAVAILABLE =
  "GitHub Identity credential is unavailable or insecure. Reconnect or change GitHub Identity, then retry.";

async function privateProfileStat(profileDir: string) {
  const stat = await fs.lstat(profileDir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(GITHUB_EXEC_CREDENTIAL_UNAVAILABLE);
  }
  if (process.platform === "win32") {
    const permissions = await inspectPathPermissions(profileDir);
    if (
      !permissions.ok ||
      permissions.source !== "windows-acl" ||
      permissions.ownerTrusted !== true ||
      permissions.groupReadable ||
      permissions.worldReadable ||
      permissions.groupWritable ||
      permissions.worldWritable
    ) {
      throw new Error(GITHUB_EXEC_CREDENTIAL_UNAVAILABLE);
    }
  } else if ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
    throw new Error(GITHUB_EXEC_CREDENTIAL_UNAVAILABLE);
  }
  return stat;
}

export async function readGitHubExecToken(profileDir: string, host?: string): Promise<string> {
  try {
    const githubHost = resolveConfiguredGitHubHost({ gateway: { github: { host } } });
    const profile = await privateProfileStat(profileDir);
    const realProfileDir = await fs.realpath(profileDir);
    const filePath = path.join(profileDir, "hosts.yml");
    const hosts = await fs.lstat(filePath);
    if (!hosts.isFile() || hosts.isSymbolicLink() || hosts.nlink !== 1) {
      throw new Error(GITHUB_EXEC_CREDENTIAL_UNAVAILABLE);
    }
    const snapshot = await readSecureFile({
      filePath,
      trust: { trustedDirs: [realProfileDir] },
      io: {
        maxBytes: 64 * 1024,
        timeoutMs: resolveTimeoutMs("agents.github-exec-credential", 5_000),
      },
    });
    try {
      const currentProfile = await privateProfileStat(profileDir);
      if (
        currentProfile.dev !== profile.dev ||
        currentProfile.ino !== profile.ino ||
        path.dirname(snapshot.realPath) !== realProfileDir ||
        snapshot.stat.nlink !== 1
      ) {
        throw new Error(GITHUB_EXEC_CREDENTIAL_UNAVAILABLE);
      }
      const document = parseDocument(snapshot.buffer.toString("utf8"), { prettyErrors: false });
      if (document.errors.length || document.warnings.length) {
        throw new Error(GITHUB_EXEC_CREDENTIAL_UNAVAILABLE);
      }
      const parsed: unknown = document.toJS({ maxAliasCount: 0 });
      const hostEntry = isRecord(parsed) ? parsed[githubHost] : undefined;
      const token =
        isRecord(hostEntry) && typeof hostEntry.oauth_token === "string"
          ? hostEntry.oauth_token.trim()
          : "";
      if (!token || /[\r\n\0]/u.test(token)) {
        throw new Error(GITHUB_EXEC_CREDENTIAL_UNAVAILABLE);
      }
      return token;
    } finally {
      snapshot.buffer.fill(0);
    }
  } catch {
    throw new Error(GITHUB_EXEC_CREDENTIAL_UNAVAILABLE);
  }
}
