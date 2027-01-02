#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { access } from "node:fs/promises";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveOpenClawCliInvocation, resolveOpenClawCliRespawn } from "./cli-invocation.mjs";
import { isForegroundGatewayRunArgv } from "./gateway-run-argv.mjs";
import {
  enableOpenClawCompileCache,
  resolveOpenClawCompileCacheDirectory,
  resolveOpenClawCompileCacheRespawnEnv,
} from "./node-compile-cache.mjs";
import { isNodeHostLauncherChild, runNodeHostLauncher } from "./node-host-launcher.mjs";
import {
  consumeLauncherRootOptionToken,
  isForegroundGmailRunInvocation,
  isNativeHookRelayInvocation,
  recoverNodeRuntime,
  runRespawnedChild,
  watchCliRespawnParent,
} from "./node-runtime-recovery.mjs";
import {
  canRunOpenClawNodeDiagnostics,
  classifyUnsupportedNodeCommand,
  emitNodeSecurityWarning,
  formatUnsupportedNodeDiagnosticWarning,
  SUPPORTED_NODE_VERSION_RANGE,
} from "./node-version.mjs";
import { forwardToReleaseLauncher } from "./release-launcher-forward.mjs";

watchCliRespawnParent();

const isSourceCheckoutLauncher = () =>
  existsSync(new URL("./.git", import.meta.url)) ||
  existsSync(new URL("./src/entry.ts", import.meta.url));

const { detectCurrentSqliteCapabilities, nodeRuntimeFailure } = await import("./node-sqlite.mjs");

const RECOMMENDED_NODE_MAJOR = 26;
const SUPPORTED_NODE_RANGE = SUPPORTED_NODE_VERSION_RANGE.replace(" || ", ", or ");
const COMPILE_CACHE_DISABLED_RESPAWNED_ENV = "OPENCLAW_COMPILE_CACHE_DISABLED_RESPAWNED";

const ensureSupportedRuntimeVersion = async (foregroundGateway, compileCacheDirectory) => {
  if (process.versions.bun) {
    // Bun >=1.4 (Rust rewrite) ships node:sqlite; feature-probe instead of
    // rejecting Bun outright so capable Bun builds can run OpenClaw.
    let hasNodeSqlite;
    try {
      hasNodeSqlite = Boolean(process.getBuiltinModule?.("node:sqlite"));
    } catch {
      hasNodeSqlite = false;
    }
    if (hasNodeSqlite) {
      return false;
    }
    process.stderr.write(
      "openclaw: this Bun runtime is unsupported because it does not provide node:sqlite.\n" +
        `Use Node.js ${SUPPORTED_NODE_RANGE}; Bun remains supported for installs and package scripts.\n`,
    );
    process.exitCode = 1;
    return true;
  }
  const probe = await detectCurrentSqliteCapabilities();
  const failure = nodeRuntimeFailure(process.versions.node, probe);
  if (!failure && (!import.meta.main || process.connected)) {
    return false;
  }
  const env =
    process.env.NODE_COMPILE_CACHE && foregroundGateway
      ? resolveOpenClawCompileCacheRespawnEnv({
          directory: compileCacheDirectory,
          foregroundGateway,
          replacingRuntime: true,
        })
      : undefined;
  if (!failure) {
    return await recoverNodeRuntime({ env });
  }
  const unsupportedCommand = classifyUnsupportedNodeCommand(process.argv);
  const canRunDiagnostics = canRunOpenClawNodeDiagnostics(process.versions.node, probe.available);
  const diagnosticExemption = unsupportedCommand === "diagnostic" && canRunDiagnostics;
  if (await recoverNodeRuntime({ env, allowInstall: !diagnosticExemption })) {
    return true;
  }
  if (!diagnosticExemption) {
    process.stderr.write(`openclaw: ${failure}\n`);
  }
  if (diagnosticExemption) {
    return false;
  }
  process.stderr.write(
    "If you use nvm, run:\n" +
      `  nvm install ${RECOMMENDED_NODE_MAJOR}\n` +
      `  nvm use ${RECOMMENDED_NODE_MAJOR}\n` +
      `  nvm alias default ${RECOMMENDED_NODE_MAJOR}\n`,
  );
  if (unsupportedCommand === "update" && canRunDiagnostics) {
    // A later CLI startup respawn must not repeat this invocation's recovery offer.
    process.env.OPENCLAW_NODE_UPDATE_RESPAWNED = "1";
    return false;
  }
  process.exitCode = 1;
  return true;
};

const isNodeCompileCacheDisabled = () => process.env.NODE_DISABLE_COMPILE_CACHE !== undefined;
const isNodeCompileCacheRequested = () =>
  Boolean(process.env.NODE_COMPILE_CACHE) && !isNodeCompileCacheDisabled();
const resolveLauncherEntry = () => {
  const moduleLauncher = fileURLToPath(import.meta.url);
  const invokedLauncher = process.argv[1];
  if (invokedLauncher) {
    try {
      // npm/pnpm's lexical install path matters only when it identifies this module.
      if (realpathSync(invokedLauncher) === realpathSync(moduleLauncher)) {
        return invokedLauncher;
      }
    } catch {
      // An unavailable entry path cannot identify this launcher.
    }
  }
  // Public cli-entry imports can belong to another application or have no argv[1].
  return moduleLauncher;
};

const respawnWithoutCompileCacheIfNeeded = () => {
  if (!isSourceCheckoutLauncher() || isForegroundGatewayRunArgv(process.argv)) {
    return false;
  }
  if (process.env[COMPILE_CACHE_DISABLED_RESPAWNED_ENV] === "1") {
    return false;
  }
  if (!module.getCompileCacheDir?.() && !isNodeCompileCacheRequested()) {
    return false;
  }
  const env = {
    ...process.env,
    NODE_DISABLE_COMPILE_CACHE: "1",
    [COMPILE_CACHE_DISABLED_RESPAWNED_ENV]: "1",
  };
  delete env.NODE_COMPILE_CACHE;
  return runRespawnedChild(
    resolveOpenClawCliRespawn({
      entryPath: resolveLauncherEntry(),
      env,
    }),
  );
};

const respawnWithPackagedCompileCacheIfNeeded = (directory) => {
  const foregroundGateway = isForegroundGatewayRunArgv(process.argv);
  const env = resolveOpenClawCompileCacheRespawnEnv({ directory, foregroundGateway });
  if (!env) {
    return false;
  }
  const { command, args } = resolveOpenClawCliInvocation({
    entryPath: resolveLauncherEntry(),
  });
  if (foregroundGateway && process.platform !== "win32" && process.execve) {
    process.execve(command, [command, ...args], env);
  }
  return runRespawnedChild(
    resolveOpenClawCliRespawn({
      entryPath: resolveLauncherEntry(),
      env,
    }),
  );
};

const getErrorMessage = (err) =>
  err && typeof err === "object" && "message" in err && typeof err.message === "string"
    ? err.message
    : "";

const isModuleNotFoundError = (err) =>
  err && typeof err === "object" && "code" in err && err.code === "ERR_MODULE_NOT_FOUND";

const isDirectModuleNotFoundError = (err, specifier) => {
  const message = getErrorMessage(err);
  const bunSpecifierMiss =
    message.includes(`Cannot find module '${specifier}'`) ||
    message.includes(`Cannot find module "${specifier}"`);
  const launcherPath = fileURLToPath(import.meta.url);
  const bunLauncherImporterMiss =
    message.includes(` from '${launcherPath}'`) ||
    message.includes(` from "${launcherPath}"`) ||
    message.includes(` imported from ${launcherPath}`);

  const expectedUrl = new URL(specifier, import.meta.url);
  const expectedPath = fileURLToPath(expectedUrl);
  const nodePathMiss =
    message.includes(`Cannot find module '${expectedPath}'`) ||
    message.includes(`Cannot find module "${expectedPath}"`);

  if (isModuleNotFoundError(err)) {
    if (err && typeof err === "object" && "url" in err && err.url === expectedUrl.href) {
      return true;
    }
    return nodePathMiss || (bunSpecifierMiss && bunLauncherImporterMiss);
  }

  return bunSpecifierMiss && bunLauncherImporterMiss;
};

const installProcessWarningFilter = async () => {
  // Keep bootstrap warnings consistent with the TypeScript runtime.
  for (const specifier of ["./dist/warning-filter.js", "./dist/warning-filter.mjs"]) {
    try {
      const mod = await import(specifier);
      if (typeof mod.installProcessWarningFilter === "function") {
        mod.installProcessWarningFilter();
        return;
      }
    } catch (err) {
      if (isDirectModuleNotFoundError(err, specifier)) {
        continue;
      }
      throw err;
    }
  }
};

const tryImport = async (specifier) => {
  try {
    await import(specifier);
    return true;
  } catch (err) {
    // Only swallow direct entry misses; rethrow transitive resolution failures.
    if (isDirectModuleNotFoundError(err, specifier)) {
      return false;
    }
    throw err;
  }
};

const exists = async (specifier) => {
  try {
    await access(new URL(specifier, import.meta.url));
    return true;
  } catch {
    return false;
  }
};

const buildMissingEntryErrorMessage = async () => {
  const lines = ["openclaw: missing dist/entry.(m)js (build output)."];
  if (!(await exists("./src/entry.ts"))) {
    return lines.join("\n");
  }

  lines.push("This install looks like an unbuilt source tree or GitHub source archive.");
  lines.push(
    "Build locally with `pnpm install && pnpm build`, or install a built package instead.",
  );
  lines.push(
    "For pinned GitHub installs, use `npm install -g github:openclaw/openclaw#<ref>` instead of a raw `/archive/<ref>.tar.gz` URL.",
  );
  lines.push("For releases, use `npm install -g openclaw@latest`.");
  return lines.join("\n");
};

const isBareRootHelpInvocation = (argv) =>
  argv.length === 3 && (argv[2] === "--help" || argv[2] === "-h");

const LAUNCHER_HELP_FLAGS = new Set(["-h", "--help"]);
const LAUNCHER_PRECOMPUTED_COMMAND_HELP = {
  browser: { command: "browser", metadataKey: "browserHelpText" },
  secrets: { command: "secrets", metadataKey: "secretsHelpText" },
  nodes: { command: "nodes", metadataKey: "nodesHelpText" },
};
const LAUNCHER_PRECOMPUTED_SUBCOMMAND_HELP = new Set([
  "config",
  "doctor",
  "gateway",
  "models",
  "plugins",
  "sessions",
]);

const hasLauncherContainerTarget = (argv) => {
  if (normalizeLauncherMetadataValue(process.env.OPENCLAW_CONTAINER)) {
    return true;
  }
  const args = argv.slice(2);
  for (const arg of args) {
    if (!arg || arg === "--") {
      return false;
    }
    if (arg === "--container" || arg.startsWith("--container=")) {
      return true;
    }
  }
  return false;
};

const resolvePrecomputedCommandHelpByName = (commandName) => {
  if (Object.hasOwn(LAUNCHER_PRECOMPUTED_COMMAND_HELP, commandName)) {
    return LAUNCHER_PRECOMPUTED_COMMAND_HELP[commandName];
  }
  if (LAUNCHER_PRECOMPUTED_SUBCOMMAND_HELP.has(commandName)) {
    return {
      command: commandName,
      metadataKey: "subcommandHelpText",
      subcommandKey: commandName,
    };
  }
  return null;
};

const resolvePrecomputedCommandHelp = (argv) => {
  const args = argv.slice(2);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg || arg === "--") {
      return null;
    }
    // The runtime entry owns profile validation and config projection before cached help.
    if (arg === "--dev" || arg === "--profile" || arg.startsWith("--profile=")) {
      return null;
    }
    const consumed = consumeLauncherRootOptionToken(args, index);
    if (consumed > 0) {
      index += consumed - 1;
      continue;
    }
    const commandHelp = resolvePrecomputedCommandHelpByName(arg);
    const helpFlags = args.slice(index + 1);
    return commandHelp &&
      helpFlags.length > 0 &&
      helpFlags.every((flag) => LAUNCHER_HELP_FLAGS.has(flag))
      ? commandHelp
      : null;
  }
  return null;
};

const isHelpFastPathDisabled = () =>
  process.env.OPENCLAW_DISABLE_CLI_STARTUP_HELP_FAST_PATH === "1";

const normalizeLauncherHomeValue = (value) => {
  const trimmed = value?.trim();
  return trimmed && trimmed !== "undefined" && trimmed !== "null" ? trimmed : undefined;
};

const resolveLauncherOsHomeDir = () =>
  normalizeLauncherHomeValue(process.env.HOME) ??
  normalizeLauncherHomeValue(process.env.USERPROFILE) ??
  os.homedir();

const resolveLauncherHomeDir = () => {
  const explicit = normalizeLauncherHomeValue(process.env.OPENCLAW_HOME);
  const rawHome =
    explicit && (explicit === "~" || explicit.startsWith("~/") || explicit.startsWith("~\\"))
      ? explicit.replace(/^~(?=$|[\\/])/, () => resolveLauncherOsHomeDir())
      : (explicit ?? resolveLauncherOsHomeDir());
  return path.resolve(rawHome);
};

const resolveLauncherUserPath = (input) => {
  if (input === "~") {
    return resolveLauncherHomeDir();
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(resolveLauncherHomeDir(), input.slice(2));
  }
  return path.resolve(input);
};

const resolveLauncherConfigPaths = () => {
  const explicit = process.env.OPENCLAW_CONFIG_PATH?.trim();
  if (explicit) {
    return [resolveLauncherUserPath(explicit)];
  }
  const stateOverride = process.env.OPENCLAW_STATE_DIR?.trim();
  if (stateOverride) {
    const stateDir = resolveLauncherUserPath(stateOverride);
    return [path.join(stateDir, "openclaw.json"), path.join(stateDir, "clawdbot.json")];
  }
  const homeDir = resolveLauncherHomeDir();
  return [
    path.join(homeDir, ".openclaw", "openclaw.json"),
    path.join(homeDir, ".openclaw", "clawdbot.json"),
    path.join(homeDir, ".clawdbot", "openclaw.json"),
    path.join(homeDir, ".clawdbot", "clawdbot.json"),
  ];
};

const LAUNCHER_PLUGIN_SCAN_IGNORE = new Set([
  ".git",
  ".hg",
  ".svn",
  ".turbo",
  ".yarn",
  ".yarn-cache",
  "build",
  "coverage",
  "dist",
  "node_modules",
]);

let cachedLauncherStartupMetadata;

const loadLauncherStartupMetadata = () => {
  if (cachedLauncherStartupMetadata !== undefined) {
    return cachedLauncherStartupMetadata;
  }
  try {
    const raw = readFileSync(new URL("./dist/cli-startup-metadata.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw);
    cachedLauncherStartupMetadata =
      parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    cachedLauncherStartupMetadata = null;
  }
  return cachedLauncherStartupMetadata;
};

const isPlainRecord = (value) =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const normalizePolicyId = (value) => (typeof value === "string" ? value.trim().toLowerCase() : "");

const hasIncludeDirective = (root) => {
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object") {
      continue;
    }
    if (Array.isArray(current)) {
      for (const item of current) {
        if (item && typeof item === "object") {
          stack.push(item);
        }
      }
      continue;
    }
    for (const [key, value] of Object.entries(current)) {
      if (key === "$include") {
        return true;
      }
      if (value && typeof value === "object") {
        stack.push(value);
      }
    }
  }
  return false;
};

const hasAnyMatchingKey = (record, ids) => {
  if (!isPlainRecord(record) || ids.size === 0) {
    return false;
  }
  for (const key of Object.keys(record)) {
    if (ids.has(normalizePolicyId(key))) {
      return true;
    }
  }
  return false;
};

const manifestHasMemoryKind = (kind) =>
  kind === "memory" || (Array.isArray(kind) && kind.includes("memory"));

const pluginDirAffectsRootHelp = (candidatePath, rootIds, discoveredIds, depth = 0) => {
  let stat;
  try {
    stat = statSync(candidatePath);
  } catch (err) {
    return err?.code !== "ENOENT";
  }
  if (!stat.isDirectory()) {
    return true;
  }
  const manifestPath = path.join(candidatePath, "openclaw.plugin.json");
  if (existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (!isPlainRecord(manifest)) {
        return true;
      }
      if (Array.isArray(manifest.cliCommands) && manifest.cliCommands.length > 0) {
        return true;
      }
      if (manifestHasMemoryKind(manifest.kind)) {
        return true;
      }
      const id = normalizePolicyId(manifest.id);
      if (!id || rootIds.has(id)) {
        return true;
      }
      discoveredIds.add(id);
      return false;
    } catch {
      return true;
    }
  }
  const pkgPath = path.join(candidatePath, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      if (Array.isArray(pkg?.openclaw?.extensions) && pkg.openclaw.extensions.length > 0) {
        return true;
      }
    } catch {
      return true;
    }
  }
  if (depth > 0) {
    return false;
  }
  let entries;
  try {
    entries = readdirSync(candidatePath, { withFileTypes: true });
  } catch {
    return true;
  }
  for (const entry of entries) {
    if (LAUNCHER_PLUGIN_SCAN_IGNORE.has(entry.name)) {
      continue;
    }
    const childPath = path.join(candidatePath, entry.name);
    if (entry.isDirectory() || entry.isSymbolicLink()) {
      if (pluginDirAffectsRootHelp(childPath, rootIds, discoveredIds, depth + 1)) {
        return true;
      }
    } else if (/\.(?:[cm]?js|[cm]?ts)$/u.test(entry.name)) {
      return true;
    }
  }
  return false;
};

const readLauncherCliHelpCatalog = () => {
  const catalog = loadLauncherStartupMetadata()?.cliHelpPluginCatalog;
  if (
    !isPlainRecord(catalog) ||
    !Array.isArray(catalog.bundledPluginIds) ||
    !Array.isArray(catalog.rootPluginIds) ||
    !Array.isArray(catalog.defaultEnabledRootPluginIds)
  ) {
    return null;
  }
  return {
    bundledIds: new Set(catalog.bundledPluginIds.map(normalizePolicyId).filter(Boolean)),
    rootIds: new Set(catalog.rootPluginIds.map(normalizePolicyId).filter(Boolean)),
    defaultEnabledIds: new Set(
      catalog.defaultEnabledRootPluginIds.map(normalizePolicyId).filter(Boolean),
    ),
    channelIds: new Set(
      (Array.isArray(catalog.channelIds) ? catalog.channelIds : [])
        .map(normalizePolicyId)
        .filter(Boolean),
    ),
    providerIds: new Set(
      (Array.isArray(catalog.providerIds) ? catalog.providerIds : [])
        .map(normalizePolicyId)
        .filter(Boolean),
    ),
  };
};

const hasConfiguredPluginSettings = (plugins) =>
  plugins.enabled === false ||
  (Array.isArray(plugins.allow) && plugins.allow.length > 0) ||
  (Array.isArray(plugins.deny) && plugins.deny.length > 0) ||
  (Array.isArray(plugins.load?.paths) && plugins.load.paths.length > 0) ||
  (isPlainRecord(plugins.slots) && Object.keys(plugins.slots).length > 0) ||
  (isPlainRecord(plugins.entries) && Object.keys(plugins.entries).length > 0) ||
  (isPlainRecord(plugins.installs) && Object.keys(plugins.installs).length > 0);

const hasConfiguredModelProviderMatch = (value, providerIds) => {
  if (typeof value === "string") {
    const slash = value.indexOf("/");
    return slash > 0 && providerIds.has(normalizePolicyId(value.slice(0, slash)));
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasConfiguredModelProviderMatch(item, providerIds));
  }
  if (isPlainRecord(value)) {
    return Object.values(value).some((item) => hasConfiguredModelProviderMatch(item, providerIds));
  }
  return false;
};

const hasIndirectPluginActivationConfig = (parsed, catalog) => {
  if (hasAnyMatchingKey(parsed.channels, catalog.channelIds)) {
    return true;
  }
  if (hasAnyMatchingKey(parsed.models?.providers, catalog.providerIds)) {
    return true;
  }
  if (parsed.browser?.enabled === false) {
    return true;
  }
  if (isPlainRecord(parsed.auth?.profiles)) {
    for (const profile of Object.values(parsed.auth.profiles)) {
      if (isPlainRecord(profile) && catalog.providerIds.has(normalizePolicyId(profile.provider))) {
        return true;
      }
    }
  }
  const agentConfigs = [
    ...(isPlainRecord(parsed.agents?.defaults) ? [parsed.agents.defaults] : []),
    ...(Array.isArray(parsed.agents?.list) ? parsed.agents.list.filter(isPlainRecord) : []),
  ];
  for (const agent of agentConfigs) {
    if (
      agent.agentRuntime !== undefined ||
      agent.cliBackends !== undefined ||
      agent.decisionModel !== undefined ||
      agent.worker !== undefined ||
      agent.sandbox !== undefined ||
      hasConfiguredModelProviderMatch(agent.model, catalog.providerIds) ||
      hasConfiguredModelProviderMatch(agent.models, catalog.providerIds)
    ) {
      return true;
    }
  }
  if (
    (typeof parsed.tools?.web?.search?.provider === "string" &&
      parsed.tools.web.search.provider.trim()) ||
    (typeof parsed.tools?.web?.fetch?.provider === "string" &&
      parsed.tools.web.fetch.provider.trim())
  ) {
    return true;
  }
  for (const key of ["workers", "storage", "talk", "speech", "acp"]) {
    if (isPlainRecord(parsed[key]) && Object.keys(parsed[key]).length > 0) {
      return true;
    }
  }
  return false;
};

const pluginsObjectAffectsRootHelp = (parsed, configPath) => {
  const plugins = parsed.plugins;
  const catalog = readLauncherCliHelpCatalog();
  if (!catalog) {
    return hasConfiguredPluginSettings(plugins);
  }
  if (plugins.enabled === false) {
    return true;
  }
  if (isPlainRecord(plugins.slots) && Object.keys(plugins.slots).length > 0) {
    return true;
  }
  if (hasIndirectPluginActivationConfig(parsed, catalog)) {
    return true;
  }
  if (
    Array.isArray(plugins.deny) &&
    plugins.deny.some((id) => catalog.rootIds.has(normalizePolicyId(id)))
  ) {
    return true;
  }
  if (Array.isArray(plugins.allow) && plugins.allow.length > 0) {
    const allowed = new Set();
    for (const item of plugins.allow) {
      const normalized = normalizePolicyId(item);
      if (!normalized) {
        return true;
      }
      allowed.add(normalized);
    }
    for (const id of catalog.defaultEnabledIds) {
      if (!allowed.has(id)) {
        return true;
      }
    }
    for (const id of allowed) {
      if (catalog.rootIds.has(id) && !catalog.defaultEnabledIds.has(id)) {
        return true;
      }
    }
  }
  if (hasAnyMatchingKey(plugins.entries, catalog.rootIds)) {
    return true;
  }
  const externalRoots = new Set();
  if (Array.isArray(plugins.load?.paths)) {
    for (const rawPath of plugins.load.paths) {
      if (typeof rawPath !== "string" || !rawPath.trim()) {
        return true;
      }
      externalRoots.add(resolveLauncherUserPath(rawPath.trim()));
    }
  }
  if (isPlainRecord(plugins.installs)) {
    for (const record of Object.values(plugins.installs)) {
      if (!isPlainRecord(record)) {
        return true;
      }
      const installPath =
        typeof record.installPath === "string" && record.installPath.trim()
          ? record.installPath.trim()
          : typeof record.sourcePath === "string" && record.sourcePath.trim()
            ? record.sourcePath.trim()
            : null;
      if (!installPath) {
        return true;
      }
      externalRoots.add(resolveLauncherUserPath(installPath));
    }
  }
  const stateDir = process.env.OPENCLAW_STATE_DIR?.trim()
    ? resolveLauncherUserPath(process.env.OPENCLAW_STATE_DIR.trim())
    : path.dirname(configPath);
  externalRoots.add(path.join(stateDir, "extensions"));
  const workspaceDirs = new Set([path.join(stateDir, "workspace")]);
  if (
    typeof parsed.agents?.defaults?.workspace === "string" &&
    parsed.agents.defaults.workspace.trim()
  ) {
    workspaceDirs.add(resolveLauncherUserPath(parsed.agents.defaults.workspace.trim()));
  }
  if (Array.isArray(parsed.agents?.list)) {
    for (const agent of parsed.agents.list) {
      if (typeof agent?.workspace === "string" && agent.workspace.trim()) {
        workspaceDirs.add(resolveLauncherUserPath(agent.workspace.trim()));
      }
    }
  }
  for (const workspaceDir of workspaceDirs) {
    externalRoots.add(path.join(workspaceDir, ".openclaw", "extensions"));
  }
  const discoveredIds = new Set();
  for (const candidatePath of externalRoots) {
    if (pluginDirAffectsRootHelp(candidatePath, catalog.rootIds, discoveredIds, 0)) {
      return true;
    }
  }
  const knownSafeIds = new Set(discoveredIds);
  for (const id of catalog.bundledIds) {
    if (!catalog.rootIds.has(id)) {
      knownSafeIds.add(id);
    }
  }
  if (Array.isArray(plugins.allow)) {
    for (const item of plugins.allow) {
      const id = normalizePolicyId(item);
      if (!id || (!catalog.defaultEnabledIds.has(id) && !knownSafeIds.has(id))) {
        return true;
      }
    }
  }
  if (isPlainRecord(plugins.entries)) {
    for (const [rawId, entry] of Object.entries(plugins.entries)) {
      if (isPlainRecord(entry) && entry.enabled === false) {
        continue;
      }
      const id = normalizePolicyId(rawId);
      if (!id || !knownSafeIds.has(id)) {
        return true;
      }
    }
  }
  if (isPlainRecord(plugins.installs)) {
    for (const rawId of Object.keys(plugins.installs)) {
      const id = normalizePolicyId(rawId);
      if (!id || !knownSafeIds.has(id)) {
        return true;
      }
    }
  }
  return false;
};

const shouldDeferRootHelpToRuntimeEntry = (target = "root") => {
  const profile = process.env.OPENCLAW_PROFILE?.trim();
  if (
    (profile && profile.toLowerCase() !== "default") ||
    process.env.OPENCLAW_BUNDLED_PLUGINS_DIR?.trim() ||
    process.env.OPENCLAW_DISABLE_BUNDLED_PLUGINS?.trim()
  ) {
    return true;
  }
  for (const configPath of resolveLauncherConfigPaths()) {
    let raw;
    try {
      raw = readFileSync(configPath, "utf8");
    } catch {
      continue;
    }
    if (!/\bplugins\b|\$include\b/.test(raw)) {
      return false;
    }
    if (/\$\{/.test(raw)) {
      return true;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return true;
    }
    if (!isPlainRecord(parsed) || hasIncludeDirective(parsed)) {
      return true;
    }
    if (!isPlainRecord(parsed.plugins)) {
      return false;
    }
    return target === "nodes"
      ? hasConfiguredPluginSettings(parsed.plugins)
      : pluginsObjectAffectsRootHelp(parsed, configPath);
  }
  return false;
};

const loadPrecomputedHelpText = (key, subkey) => {
  const parsed = loadLauncherStartupMetadata();
  const value = subkey ? parsed?.[key]?.[subkey] : parsed?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
};

function tryOutputLauncherVersion(argv) {
  try {
    if (normalizeLauncherMetadataValue(process.env.OPENCLAW_CONTAINER)) {
      return false;
    }
    if (!isLauncherVersionFastPathArgv(argv)) {
      return false;
    }
    const version = resolveLauncherVersion();
    const commit = resolveLauncherCommit();
    process.stdout.write(commit ? `OpenClaw ${version} (${commit})\n` : `OpenClaw ${version}\n`);
    return true;
  } catch {
    return false;
  }
}

function isLauncherVersionFastPathArgv(argv) {
  return argv.length === 3 && (argv[2] === "--version" || argv[2] === "-V" || argv[2] === "-v");
}

function normalizeLauncherMetadataValue(value) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed && trimmed !== "undefined" && trimmed !== "null" ? trimmed : undefined;
}

function readLauncherJson(relativePath) {
  try {
    return JSON.parse(readFileSync(new URL(relativePath, import.meta.url), "utf8"));
  } catch {
    return null;
  }
}

function resolveLauncherVersion() {
  // Report what is built, not what the source says: resolveLauncherCommit already
  // prefers dist provenance, so reading package.json first pairs a source version
  // with a built commit and hides a checkout that pulled without rebuilding.
  const buildInfo = readLauncherJson("./dist/build-info.json");
  const buildVersion = normalizeLauncherMetadataValue(buildInfo?.version);
  if (buildVersion) {
    return buildVersion;
  }
  const packageJson = readLauncherJson("./package.json");
  const packageVersion = normalizeLauncherMetadataValue(packageJson?.version);
  if (packageVersion) {
    return packageVersion;
  }
  return normalizeLauncherMetadataValue(process.env.OPENCLAW_BUNDLED_VERSION) ?? "0.0.0";
}

function resolveLauncherCommit() {
  const envCommit = formatLauncherCommit(process.env.GIT_COMMIT ?? process.env.GIT_SHA);
  if (envCommit) {
    return envCommit;
  }
  return (
    formatLauncherCommit(readLauncherJson("./dist/build-info.json")?.commit) ??
    readLauncherGitCommit() ??
    formatLauncherCommit(readLauncherJson("./package.json")?.gitHead) ??
    formatLauncherCommit(readLauncherJson("./package.json")?.githead)
  );
}

function formatLauncherCommit(value) {
  if (typeof value !== "string") {
    return null;
  }
  const match = value.trim().match(/[0-9a-fA-F]{7,40}/);
  return match ? match[0].slice(0, 7).toLowerCase() : null;
}

function readLauncherGitCommit() {
  try {
    const gitPath = fileURLToPath(new URL("./.git", import.meta.url));
    const headPath = resolveLauncherGitHeadPath(gitPath);
    if (!headPath) {
      return null;
    }
    const head = readFileSync(headPath, "utf8").trim();
    if (!head) {
      return null;
    }
    if (!head.startsWith("ref:")) {
      return formatLauncherCommit(head);
    }
    const ref = head.replace(/^ref:\s*/i, "").trim();
    if (!ref.startsWith("refs/") || path.isAbsolute(ref) || ref.split("/").includes("..")) {
      return null;
    }
    const refsBase = resolveLauncherGitRefsBase(headPath);
    const refPath = path.resolve(refsBase, ref);
    const rel = path.relative(refsBase, refPath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      return null;
    }
    try {
      return formatLauncherCommit(readFileSync(refPath, "utf8"));
    } catch {
      return readLauncherPackedRef(refsBase, ref);
    }
  } catch {
    return null;
  }
}

function resolveLauncherGitHeadPath(gitPath) {
  try {
    if (statSync(gitPath).isDirectory()) {
      return path.join(gitPath, "HEAD");
    }
    const raw = readFileSync(gitPath, "utf8").trim();
    if (!raw.startsWith("gitdir:")) {
      return null;
    }
    return path.join(
      path.resolve(path.dirname(gitPath), raw.slice("gitdir:".length).trim()),
      "HEAD",
    );
  } catch {
    return null;
  }
}

function resolveLauncherGitRefsBase(headPath) {
  const gitDir = path.dirname(headPath);
  try {
    const commonDir = readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
    return commonDir ? path.resolve(gitDir, commonDir) : gitDir;
  } catch {
    return gitDir;
  }
}

function readLauncherPackedRef(refsBase, ref) {
  try {
    const packedRefs = readFileSync(path.join(refsBase, "packed-refs"), "utf8");
    for (const line of packedRefs.split("\n")) {
      if (!line || line.startsWith("#") || line.startsWith("^")) {
        continue;
      }
      const [commit, packedRef] = line.trim().split(/\s+/, 2);
      if (packedRef === ref) {
        return formatLauncherCommit(commit);
      }
    }
  } catch {
    // fall through
  }
  return null;
}

const tryOutputBareRootHelp = async () => {
  if (!isBareRootHelpInvocation(process.argv)) {
    return false;
  }
  if (hasLauncherContainerTarget(process.argv) || shouldDeferRootHelpToRuntimeEntry()) {
    return false;
  }
  const precomputed = loadPrecomputedHelpText("rootHelpText");
  if (precomputed) {
    process.stdout.write(precomputed);
    return true;
  }
  for (const specifier of ["./dist/cli/program/root-help.js", "./dist/cli/program/root-help.mjs"]) {
    try {
      const mod = await import(specifier);
      if (typeof mod.outputRootHelp === "function") {
        await mod.outputRootHelp();
        return true;
      }
    } catch (err) {
      if (isDirectModuleNotFoundError(err, specifier)) {
        continue;
      }
      throw err;
    }
  }
  return false;
};

const tryOutputPrecomputedCommandHelp = () => {
  const commandHelp = resolvePrecomputedCommandHelp(process.argv);
  if (!commandHelp) {
    return false;
  }
  if (hasLauncherContainerTarget(process.argv)) {
    return false;
  }
  if (commandHelp.command === "nodes" && shouldDeferRootHelpToRuntimeEntry("nodes")) {
    return false;
  }
  const precomputed = loadPrecomputedHelpText(commandHelp.metadataKey, commandHelp.subcommandKey);
  if (!precomputed) {
    return false;
  }
  process.stdout.write(precomputed);
  return true;
};

// Native launchers pin state/config through their environment and invoke this exact
// command. Enter the installed protocol owner before plugin discovery, dotenv,
// package repair, or CLI diagnostics can inspect/migrate Gateway configuration.
// No general CLI command receives a config exemption; the native owner still
// admits the frame, manifest, exact origin and Windows binding/ACLs before keys.
const isBrowserNativeHostInvocation =
  process.argv[2] === "browser" &&
  process.argv[3] === "extension" &&
  process.argv[4] === "native-host";

if (isBrowserNativeHostInvocation) {
  try {
    // A browser-owned pipe must never launch an interactive runtime installer.
    const supported = process.versions.bun
      ? Boolean(process.getBuiltinModule?.("node:sqlite"))
      : !nodeRuntimeFailure(process.versions.node, await detectCurrentSqliteCapabilities());
    if (!supported) {
      process.exitCode = 1;
    } else {
      if (!process.versions.bun) {
        emitNodeSecurityWarning(process.versions.node);
      }
      await installProcessWarningFilter();
      // Fixed package artifact, not a path selected by argv, config or plugin discovery.
      // Its async entry owns stdin and drains the single response before process exit.
      await import("./dist/extensions/browser/native-host-entry.js");
    }
  } catch {
    // Fail closed without falling through to config loading or text on protocol stdout.
    process.exitCode = 1;
  }
} else if (
  !(await forwardToReleaseLauncher(new URL("./", import.meta.url), () =>
    ensureSupportedRuntimeVersion(false),
  ))
) {
  await runLauncher();
}

async function runLauncher() {
  // Resolve Node before loading pending package lifecycle code or any built runtime modules.
  const foregroundGateway = isForegroundGatewayRunArgv(process.argv);
  const compileCacheDirectory =
    foregroundGateway || !isSourceCheckoutLauncher()
      ? resolveOpenClawCompileCacheDirectory({
          installRoot: fileURLToPath(new URL(".", import.meta.url)),
          foregroundGateway,
        })
      : undefined;

  const waitingForNodeUpdateRespawn = await ensureSupportedRuntimeVersion(
    foregroundGateway,
    compileCacheDirectory,
  );
  if (waitingForNodeUpdateRespawn) {
    return;
  }
  if (
    !waitingForNodeUpdateRespawn &&
    (await runNodeHostLauncher({
      entryPath: fileURLToPath(import.meta.url),
      packageRoot: fileURLToPath(new URL("./", import.meta.url)),
    }))
  ) {
    return;
  }
  const currentNodeRuntimeFailure = process.versions.bun
    ? null
    : nodeRuntimeFailure(process.versions.node, await detectCurrentSqliteCapabilities());

  if (!waitingForNodeUpdateRespawn) {
    // Diagnostics must not replay package lifecycle scripts under an unsupported Node.
    if (
      !currentNodeRuntimeFailure &&
      !isSourceCheckoutLauncher() &&
      (existsSync(new URL("./.openclaw-lifecycle-pending", import.meta.url)) ||
        existsSync(new URL("./dist/openclaw-install-guard", import.meta.url)))
    ) {
      try {
        const { completePendingPackageLifecycle } =
          await import("./dist/infra/package-lifecycle.js");
        await completePendingPackageLifecycle({
          packageRoot: fileURLToPath(new URL("./", import.meta.url)),
        });
      } catch (error) {
        process.stderr.write(
          `openclaw: package lifecycle is incomplete. Reinstall with package scripts enabled, then retry. ${error instanceof Error ? error.message : String(error)} (install commands: https://docs.openclaw.ai/install#npm-pnpm-or-bun)\n`,
        );
        process.exitCode = 1;
        return;
      }
    }
    if (tryOutputLauncherVersion(process.argv)) {
      if (!process.versions.bun && !currentNodeRuntimeFailure) {
        emitNodeSecurityWarning(process.versions.node);
      }
      if (currentNodeRuntimeFailure) {
        process.stderr.write(`${formatUnsupportedNodeDiagnosticWarning(process.versions.node)}\n`);
      }
      return;
    }
  }

  // Codex owns the relay timeout by PID. Keep the launcher as that exact process
  // so a timeout cannot strand a compile-cache respawn child.
  const waitingForCompileCacheRespawn =
    waitingForNodeUpdateRespawn ||
    (!process.connected &&
      (!foregroundGateway || import.meta.main) &&
      !isNodeHostLauncherChild() &&
      !isForegroundGmailRunInvocation(process.argv) &&
      !(process.platform !== "win32" && isNativeHookRelayInvocation(process.argv)) &&
      ((await respawnWithoutCompileCacheIfNeeded()) ||
        (await respawnWithPackagedCompileCacheIfNeeded(compileCacheDirectory))));

  // https://nodejs.org/api/module.html#module-compile-cache
  if (!waitingForCompileCacheRespawn && module.enableCompileCache) {
    enableOpenClawCompileCache({ directory: compileCacheDirectory, foregroundGateway });
  }

  if (!waitingForCompileCacheRespawn) {
    if (!isHelpFastPathDisabled() && (await tryOutputBareRootHelp())) {
      if (!process.versions.bun && !currentNodeRuntimeFailure) {
        emitNodeSecurityWarning(process.versions.node);
      }
      if (currentNodeRuntimeFailure) {
        process.stderr.write(`${formatUnsupportedNodeDiagnosticWarning(process.versions.node)}\n`);
      }
    } else if (!isHelpFastPathDisabled() && tryOutputPrecomputedCommandHelp()) {
      if (!process.versions.bun && !currentNodeRuntimeFailure) {
        emitNodeSecurityWarning(process.versions.node);
      }
    } else {
      if (
        !process.versions.bun &&
        !currentNodeRuntimeFailure &&
        !import.meta.main &&
        resolveLauncherEntry() !== process.argv[1]
      ) {
        emitNodeSecurityWarning(process.versions.node);
      }
      await installProcessWarningFilter();
      if (await tryImport("./dist/entry.js")) {
        // OK
      } else if (await tryImport("./dist/entry.mjs")) {
        // OK
      } else {
        throw new Error(await buildMissingEntryErrorMessage());
      }
    }
  }
}
