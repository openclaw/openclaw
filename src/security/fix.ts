import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createIcaclsResetCommand, formatIcaclsResetCommand } from "@openclaw/fs-safe/advanced";
import { inspectPathPermissions, modeBits } from "@openclaw/fs-safe/permissions";
import { walkDirectory } from "@openclaw/fs-safe/walk";
import {
  listAgentEntries,
  listAgentIds,
  resolveEffectiveAgentDir,
  tryResolveDefaultAgentId,
} from "../agents/agent-scope-config.js";
import { resolveAuthProfileDatabaseFilePaths } from "../agents/auth-profiles/sqlite.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../channels/plugins/types.plugin.js";
import { createConfigIO, replaceConfigFile } from "../config/config.js";
import { collectIncludePathsRecursive } from "../config/includes-scan.js";
import { resolveConfigPath, resolveOAuthDir, resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasErrnoCode } from "../infra/errno.js";
import { runExec } from "../process/exec.js";
import { LEGACY_IMPLICIT_AGENT_ID } from "../routing/session-key.js";
import { hasWritableDarwinAcl } from "./audit-extra.async.js";
import { isPathInsideWithRealpath } from "./scan-paths.js";

type SecurityFixAction = {
  path: string;
  ok: boolean;
  skipped?: string;
  error?: string;
} & ({ kind: "chmod"; mode: number } | { kind: "icacls"; command: string });

type SecurityPermissionTarget = {
  path: string;
  mode: number;
  require: "dir" | "file";
  externalStore?: string;
};

async function inspectExternalStorePath(
  store: string,
  env: NodeJS.ProcessEnv,
): Promise<{ directory: string } | { skipped: string }> {
  const { root } = path.parse(store);
  if (
    store === root ||
    (process.platform === "darwin" && ["/private", "/private/tmp", "/private/var"].includes(store))
  ) {
    return { skipped: "external-store: system directory" };
  }
  let directory = root;
  for (const segment of ["", ...store.slice(root.length).split(path.sep).filter(Boolean)]) {
    directory = path.join(directory, segment);
    try {
      let stat = await fs.lstat(directory);
      if (stat.isSymbolicLink()) {
        const systemAlias =
          process.platform === "darwin" &&
          directory !== store &&
          (directory === "/tmp" || directory === "/var") &&
          stat.uid === 0;
        if (
          !systemAlias ||
          path.resolve("/", await fs.readlink(directory)) !== "/private" + directory
        ) {
          return {
            skipped: directory === store ? "symlink" : `external-store: symlink at ${directory}`,
          };
        }
        directory = path.join("/private", directory);
        const systemParent = await fs.lstat("/private");
        if (
          !systemParent.isDirectory() ||
          systemParent.uid !== 0 ||
          (systemParent.mode & 0o022) !== 0 ||
          (await hasWritableDarwinAcl("/private"))
        ) {
          return { skipped: "external-store: untrusted directory at /private" };
        }
        stat = await fs.lstat(directory);
      }
      if (!stat.isDirectory()) {
        return { skipped: `external-store: not a directory at ${directory}` };
      }
      if (process.platform === "win32") {
        const permissions = await inspectPathPermissions(directory, { env });
        if (
          !permissions.ok ||
          permissions.source !== "windows-acl" ||
          permissions.isSymlink ||
          !permissions.isDir ||
          permissions.ownerTrusted !== true
        ) {
          return { skipped: `external-store: unverified directory ACL at ${directory}` };
        }
        if (permissions.groupWritable || permissions.worldWritable) {
          return { skipped: `external-store: writable by others at ${directory}` };
        }
      } else if ((stat.uid !== 0 && stat.uid !== process.getuid?.()) || (stat.mode & 0o022) !== 0) {
        return { skipped: `external-store: untrusted owner or writable by others at ${directory}` };
      }
      if (process.platform === "darwin" && (await hasWritableDarwinAcl(directory))) {
        return { skipped: `external-store: writable ACL at ${directory}` };
      }
    } catch (error) {
      return {
        skipped: hasErrnoCode(error, "ENOENT")
          ? "missing"
          : `external-store: cannot inspect ${directory}`,
      };
    }
  }
  return { directory };
}

async function applyPermissionFix(
  target: SecurityPermissionTarget,
  env: NodeJS.ProcessEnv,
  blockedStore?: string,
): Promise<SecurityFixAction> {
  const action: SecurityFixAction =
    process.platform === "win32"
      ? {
          kind: "icacls",
          path: target.path,
          command: formatIcaclsResetCommand(target.path, {
            isDir: target.require === "dir",
            env,
          }),
          ok: false,
        }
      : { kind: "chmod", path: target.path, mode: target.mode, ok: false };
  if (blockedStore) {
    return { ...action, skipped: blockedStore };
  }
  try {
    let targetPath = target.path;
    if (target.externalStore) {
      const inspected = await inspectExternalStorePath(target.externalStore, env);
      if ("skipped" in inspected) {
        return { ...action, skipped: inspected.skipped };
      }
      targetPath = path.join(inspected.directory, path.relative(target.externalStore, target.path));
      if (action.kind === "chmod") {
        const flags =
          constants.O_NOFOLLOW |
          constants.O_NONBLOCK |
          (target.require === "dir" ? constants.O_DIRECTORY : 0);
        const handle = await fs
          .open(targetPath, flags | constants.O_RDONLY)
          .catch((error: unknown) => {
            if (target.require === "file" && hasErrnoCode(error, "EACCES")) {
              return fs.open(targetPath, flags | constants.O_WRONLY);
            }
            throw error;
          })
          .catch((error: unknown) => {
            if (hasErrnoCode(error, "ELOOP") || hasErrnoCode(error, "ENOTDIR")) {
              return undefined;
            }
            throw error;
          });
        if (!handle) {
          return { ...action, skipped: "symlink" };
        }
        try {
          const st = await handle.stat();
          if (target.require === "dir" && !st.isDirectory()) {
            return { ...action, skipped: "not-a-directory" };
          }
          if (target.require === "file" && !st.isFile()) {
            return { ...action, skipped: "not-a-file" };
          }
          if (
            target.require === "dir" &&
            ((st.uid !== 0 && st.uid !== process.getuid?.()) || (st.mode & 0o022) !== 0)
          ) {
            return { ...action, skipped: "external-store: untrusted owner or writable by others" };
          }
          if (modeBits(st.mode) === target.mode) {
            return { ...action, skipped: "already" };
          }
          await handle.chmod(target.mode);
          return { ...action, ok: true };
        } finally {
          await handle.close();
        }
      }
    }
    const st = await fs.lstat(targetPath);
    if (st.isSymbolicLink()) {
      return { ...action, skipped: "symlink" };
    }
    if (target.require === "dir" && !st.isDirectory()) {
      return { ...action, skipped: "not-a-directory" };
    }
    if (target.require === "file" && !st.isFile()) {
      return { ...action, skipped: "not-a-file" };
    }
    if (action.kind === "chmod") {
      if (modeBits(st.mode) === target.mode) {
        return { ...action, skipped: "already" };
      }
      await fs.chmod(target.path, target.mode);
    } else {
      const cmd = createIcaclsResetCommand(targetPath, {
        isDir: st.isDirectory(),
        env,
      });
      if (!cmd) {
        return { ...action, skipped: "missing-user" };
      }
      await runExec(cmd.command, cmd.args);
      action.command = cmd.display;
    }
    return { ...action, ok: true };
  } catch (err) {
    const code = (err as { code?: string }).code;
    return code === "ENOENT"
      ? { ...action, skipped: "missing" }
      : { ...action, error: String(err) };
  }
}

function setGroupPolicyAllowlist(params: {
  cfg: OpenClawConfig;
  channel: string;
  changes: string[];
}): void {
  if (!params.cfg.channels) {
    return;
  }
  const section = params.cfg.channels[params.channel as keyof OpenClawConfig["channels"]] as
    | Record<string, unknown>
    | undefined;
  if (!section || typeof section !== "object") {
    return;
  }

  const topPolicy = section.groupPolicy;
  if (topPolicy === "open") {
    section.groupPolicy = "allowlist";
    params.changes.push(`channels.${params.channel}.groupPolicy=open -> allowlist`);
  }

  const accounts = section.accounts;
  if (!accounts || typeof accounts !== "object") {
    return;
  }
  for (const [accountId, accountValue] of Object.entries(accounts)) {
    if (!accountId) {
      continue;
    }
    if (!accountValue || typeof accountValue !== "object") {
      continue;
    }
    const account = accountValue as Record<string, unknown>;
    if (account.groupPolicy === "open") {
      account.groupPolicy = "allowlist";
      params.changes.push(
        `channels.${params.channel}.accounts.${accountId}.groupPolicy=open -> allowlist`,
      );
    }
  }
}

async function applySecurityFixConfigMutations(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  channelPlugins?: ChannelPlugin[];
}) {
  let nextCfg = params.cfg;
  const channelChanges: string[] = [];
  const collectPlugins = async (): Promise<ChannelPlugin[]> => {
    if (params.channelPlugins) {
      return params.channelPlugins;
    }
    try {
      const pluginIds = Object.keys(params.cfg.channels ?? {}).filter(Boolean);
      if (pluginIds.length === 0) {
        return [];
      }
      const wanted = new Set(pluginIds);
      const { listBundledChannelPlugins } = await import("../channels/plugins/bundled.js");
      return listBundledChannelPlugins().filter((plugin) => wanted.has(plugin.id));
    } catch {
      return [];
    }
  };

  for (const plugin of await collectPlugins()) {
    const mutation = await plugin.security?.applyConfigFixes?.({
      cfg: nextCfg,
      env: params.env,
    });
    if (!mutation || mutation.changes.length === 0) {
      continue;
    }
    nextCfg = mutation.config;
    channelChanges.push(...mutation.changes);
  }
  const cfg = structuredClone(nextCfg ?? {});
  const changes: string[] = [];
  for (const channel of Object.keys(cfg.channels ?? {})) {
    setGroupPolicyAllowlist({ cfg, channel, changes });
  }
  return { cfg, changes: [...changes, ...channelChanges] };
}

async function collectSecurityPermissionTargets(params: {
  env: NodeJS.ProcessEnv;
  stateDir: string;
  configPath: string;
  cfg: OpenClawConfig;
  includePaths?: readonly string[];
}): Promise<SecurityPermissionTarget[]> {
  const targets: SecurityPermissionTarget[] = [
    { path: params.stateDir, mode: 0o700, require: "dir" },
    { path: params.configPath, mode: 0o600, require: "file" },
    ...(params.includePaths ?? []).map((targetPath) => ({
      path: targetPath,
      mode: 0o600,
      require: "file" as const,
    })),
  ];
  const credsDir = resolveOAuthDir(params.env, params.stateDir);
  targets.push({ path: credsDir, mode: 0o700, require: "dir" });
  const collectFiles = async (directory: string, suffix: string) => {
    const { entries } = await walkDirectory(directory, {
      maxDepth: 1,
      symlinks: "skip",
      include: (entry) => entry.kind === "file" && entry.name.endsWith(suffix),
    }).catch(() => ({ entries: [] }));
    for (const entry of entries) {
      targets.push({ path: path.join(directory, entry.name), mode: 0o600, require: "file" });
    }
  };
  await collectFiles(credsDir, ".json");

  const ids = new Set([LEGACY_IMPLICIT_AGENT_ID]);
  const defaultAgentId = tryResolveDefaultAgentId(params.cfg);
  if (defaultAgentId) {
    ids.add(defaultAgentId);
  }
  for (const id of listAgentIds(params.cfg)) {
    ids.add(id);
  }
  const configuredStores = new Set(
    listAgentEntries(params.cfg)
      .filter((entry) => entry.agentDir?.trim())
      .map((entry) => entry.id),
  );
  const realpaths = new Map<string, string>();

  for (const normalizedAgentId of ids) {
    const agentRoot = path.join(params.stateDir, "agents", normalizedAgentId);
    const agentDir = resolveEffectiveAgentDir(params.cfg, normalizedAgentId, params);
    const sessionsDir = path.join(agentRoot, "sessions");
    const externalStore =
      configuredStores.has(normalizedAgentId) &&
      !isPathInsideWithRealpath(params.stateDir, agentDir, {
        cache: realpaths,
        requireRealpath: false,
      })
        ? path.resolve(agentDir)
        : undefined;

    targets.push({ path: agentRoot, mode: 0o700, require: "dir" });
    targets.push({ path: agentDir, mode: 0o700, require: "dir", externalStore });

    const customAgentDirIsSymlink =
      !externalStore &&
      agentDir !== path.join(agentRoot, "agent") &&
      (await fs.lstat(agentDir).catch(() => null))?.isSymbolicLink();
    if (!customAgentDirIsSymlink) {
      for (const databasePath of resolveAuthProfileDatabaseFilePaths(agentDir)) {
        targets.push({ path: databasePath, mode: 0o600, require: "file", externalStore });
      }
      const authPath = path.join(agentDir, "auth-profiles.json");
      targets.push({ path: authPath, mode: 0o600, require: "file", externalStore });
    }

    targets.push({ path: sessionsDir, mode: 0o700, require: "dir" });

    const storePath = path.join(sessionsDir, "sessions.json");
    targets.push({ path: storePath, mode: 0o600, require: "file" });

    await collectFiles(sessionsDir, ".jsonl");
  }
  const externalTargets = targets.filter((target) => target.externalStore);
  if (externalTargets.length === 0) {
    return targets;
  }
  const directories = new Map<string, string>();
  const targetIdentity = async (target: SecurityPermissionTarget): Promise<string> => {
    const directory = target.require === "dir" ? target.path : path.dirname(target.path);
    let resolved = directories.get(directory);
    if (resolved === undefined) {
      resolved = await fs.realpath(directory).catch(() => path.resolve(directory));
      directories.set(directory, resolved);
    }
    return target.require === "dir" ? resolved : path.join(resolved, path.basename(target.path));
  };
  const guardedPaths = new Set<string>();
  for (const target of externalTargets) {
    guardedPaths.add(await targetIdentity(target));
  }
  const distinctTargets: SecurityPermissionTarget[] = [];
  for (const target of targets) {
    if (target.externalStore || !guardedPaths.has(await targetIdentity(target))) {
      distinctTargets.push(target);
    }
  }
  return distinctTargets;
}

export async function fixSecurityFootguns(opts?: {
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  configPath?: string;
  channelPlugins?: ChannelPlugin[];
}) {
  const env = opts?.env ?? process.env;
  const stateDir = opts?.stateDir ?? resolveStateDir(env);
  const configPath = opts?.configPath ?? resolveConfigPath(env, stateDir);
  const actions: SecurityFixAction[] = [];
  const errors: string[] = [];

  const io = createConfigIO({ env, configPath });
  const { snapshot: snap, writeOptions } = await io.readConfigFileSnapshotForWrite();
  if (!snap.valid) {
    errors.push(...snap.issues.map((i) => `${i.path}: ${i.message}`));
  }

  let configWritten = false;
  let changes: string[] = [];
  if (snap.valid) {
    const fixed = await applySecurityFixConfigMutations({
      cfg: snap.config,
      env,
      channelPlugins: opts?.channelPlugins,
    });
    changes = fixed.changes;

    if (changes.length > 0) {
      try {
        await replaceConfigFile({
          nextConfig: fixed.cfg,
          snapshot: snap,
          writeOptions,
          io,
          afterWrite: { mode: "auto" },
        });
        configWritten = true;
      } catch (err) {
        errors.push(`replaceConfigFile failed: ${String(err)}`);
      }
    }
  }

  let includePaths: string[] = [];
  if (snap.exists) {
    includePaths = await collectIncludePathsRecursive({
      configPath: snap.path,
      parsed: snap.parsed,
      env,
    }).catch(() => []);
  }

  const permissionTargets = await collectSecurityPermissionTargets({
    env,
    stateDir,
    configPath,
    cfg: snap.config ?? {},
    includePaths,
  }).catch((err: unknown) => {
    errors.push(`collectSecurityPermissionTargets failed: ${String(err)}`);
    return [] as SecurityPermissionTarget[];
  });
  const blockedStores = new Map<string, string>();
  for (const target of permissionTargets) {
    const store = target.externalStore;
    const action = await applyPermissionFix(
      target,
      env,
      store ? blockedStores.get(store) : undefined,
    );
    if (store && target.require === "dir" && action.skipped && action.skipped !== "already") {
      blockedStores.set(store, action.skipped);
    }
    actions.push(action);
  }

  return {
    ok: errors.length === 0,
    stateDir,
    configPath,
    configWritten,
    changes,
    actions,
    errors,
  };
}
