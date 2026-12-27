import fsSync from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { tryReadJson } from "@openclaw/fs-safe/json";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { resolveRuntimeWorkerEnv } from "openclaw/plugin-sdk/process-runtime";
import { isRecord as isConfigRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { escapeRegExp } from "openclaw/plugin-sdk/text-utility-runtime";
import { parse as parseToml } from "smol-toml";
import { buildAdapterWrapperScript } from "./adapter-wrapper-script.js";
import {
  CODEX_ACP_BIN,
  CODEX_ACP_PACKAGE,
  LEGACY_CODEX_ACP_PACKAGE,
  OPENCLAW_CODEX_CONFIG_ARG,
} from "./codex-adapter.js";
import { renderIsolatedCodexConfig } from "./codex-trust-config.js";
import {
  RUN_CONFIGURED_COMMAND_SENTINEL,
  splitCommandParts,
  type AcpxAgentCommand,
} from "./command-line.js";
import { resolveAcpxPluginRoot } from "./config.js";
import type { ResolvedAcpxPluginConfig } from "./config.js";

const CLAUDE_ACP_PACKAGE = "@agentclientprotocol/claude-agent-acp";
const CLAUDE_ACP_BIN = "claude-agent-acp";

type PackageManifest = {
  name?: unknown;
  bin?: unknown;
  dependencies?: Record<string, unknown>;
};

function readSelfManifest(): PackageManifest {
  const manifestPath = path.join(resolveAcpxPluginRoot(import.meta.url), "package.json");
  return JSON.parse(fsSync.readFileSync(manifestPath, "utf8")) as PackageManifest;
}

function readManifestDependencyVersion(packageName: string): string {
  const version = readSelfManifest().dependencies?.[packageName];
  if (typeof version !== "string" || version.trim() === "") {
    throw new Error(`Missing ${packageName} dependency version in @openclaw/acpx manifest`);
  }
  return version;
}

const CODEX_ACP_PACKAGE_VERSION = readManifestDependencyVersion(CODEX_ACP_PACKAGE);
const CLAUDE_ACP_PACKAGE_VERSION = readManifestDependencyVersion(CLAUDE_ACP_PACKAGE);

function basename(value: string): string {
  return value.split(/[\\/]/).pop() ?? value;
}

function resolvePackageBinPath(
  packageJsonPath: string,
  manifest: PackageManifest,
  binName: string,
): string | undefined {
  const { bin } = manifest;
  const relativeBinPath =
    typeof bin === "string"
      ? bin
      : bin && typeof bin === "object"
        ? (bin as Record<string, unknown>)[binName]
        : undefined;
  if (typeof relativeBinPath !== "string" || relativeBinPath.trim() === "") {
    return undefined;
  }
  return path.resolve(path.dirname(packageJsonPath), relativeBinPath);
}

async function resolveInstalledAcpPackageBinPath(
  packageName: string,
  binName: string,
  runtimeSource = import.meta.url,
): Promise<string | undefined> {
  try {
    const packageJsonPath = createRequire(runtimeSource).resolve(`${packageName}/package.json`);
    const manifest = await tryReadJson<PackageManifest>(packageJsonPath);
    if (manifest?.name !== packageName) {
      return undefined;
    }
    const binPath = resolvePackageBinPath(packageJsonPath, manifest, binName);
    if (!binPath) {
      return undefined;
    }
    await fs.access(binPath);
    return binPath;
  } catch {
    return undefined;
  }
}

type AdapterLaunch = { orphanGraceMs: number; standalone: boolean; installedBinPath?: string };

function buildCodexAcpWrapperScript(launch: AdapterLaunch): string {
  return buildAdapterWrapperScript({
    displayName: "Codex",
    packageSpec: `${CODEX_ACP_PACKAGE}@${CODEX_ACP_PACKAGE_VERSION}`,
    binName: CODEX_ACP_BIN,
    ...launch,
    stderrLogFileNamePrefix: "codex-acp-wrapper.stderr",
    openClawWrapperArgs: [OPENCLAW_CODEX_CONFIG_ARG],
    envSetup: `const codexHome = fileURLToPath(new URL("./codex-home/", import.meta.url));
const codexAuthPath = fileURLToPath(new URL("./codex-home/auth.json", import.meta.url));
const codexApiKey = (process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY || "").trim();
let shouldWriteCodexApiKeyAuth = false;
if (codexApiKey) {
  if (!existsSync(codexAuthPath)) {
    shouldWriteCodexApiKeyAuth = true;
  } else {
    try {
      const existingCodexAuth = JSON.parse(readFileSync(codexAuthPath, "utf8"));
      shouldWriteCodexApiKeyAuth =
        !existingCodexAuth ||
        typeof existingCodexAuth !== "object" ||
        typeof existingCodexAuth.OPENAI_API_KEY === "string";
    } catch {
      shouldWriteCodexApiKeyAuth = true;
    }
  }
}
if (shouldWriteCodexApiKeyAuth) {
  writeFileSync(
    codexAuthPath,
    JSON.stringify({
      OPENAI_API_KEY: codexApiKey,
      tokens: null,
      last_refresh: null,
    }) + "\\n",
    { mode: 0o600 },
  );
}
const env = {
  ...process.env,
  CODEX_HOME: codexHome,
};`,
    envConfigSetup: `function isCodexConfigObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function mergeCodexConfig(base, override) {
  const merged = Object.assign(Object.create(null), base);
  for (const [key, value] of Object.entries(override)) {
    const existing = merged[key];
    merged[key] =
      isCodexConfigObject(existing) && isCodexConfigObject(value)
        ? mergeCodexConfig(existing, value)
        : value;
  }
  return merged;
}

const openClawCodexConfigs = readOpenClawWrapperArgs(
  rawConfiguredArgs,
  ${JSON.stringify(OPENCLAW_CODEX_CONFIG_ARG)},
);
if (openClawCodexConfigs.length > 0) {
  let existingCodexConfig = {};
  if (typeof env.CODEX_CONFIG === "string" && env.CODEX_CONFIG.trim()) {
    try {
      const parsedCodexConfig = JSON.parse(env.CODEX_CONFIG);
      if (!parsedCodexConfig || typeof parsedCodexConfig !== "object" || Array.isArray(parsedCodexConfig)) {
        throw new Error("CODEX_CONFIG must be a JSON object");
      }
      existingCodexConfig = parsedCodexConfig;
    } catch {
      console.error("[openclaw] CODEX_CONFIG must be a valid JSON object");
      process.exitCode = 1;
      return;
    }
  }
  for (const openClawCodexConfig of openClawCodexConfigs) {
    try {
      const parsedOpenClawCodexConfig = JSON.parse(openClawCodexConfig);
      if (
        !parsedOpenClawCodexConfig ||
        typeof parsedOpenClawCodexConfig !== "object" ||
        Array.isArray(parsedOpenClawCodexConfig)
      ) {
        throw new Error("invalid OpenClaw Codex config");
      }
      existingCodexConfig = mergeCodexConfig(existingCodexConfig, parsedOpenClawCodexConfig);
    } catch {
      console.error("[openclaw] invalid generated Codex ACP startup config");
      process.exitCode = 1;
      return;
    }
  }
  env.CODEX_CONFIG = JSON.stringify(existingCodexConfig);
}`,
  });
}

function buildClaudeAcpWrapperScript(launch: AdapterLaunch): string {
  return buildAdapterWrapperScript({
    displayName: "Claude",
    packageSpec: `${CLAUDE_ACP_PACKAGE}@${CLAUDE_ACP_PACKAGE_VERSION}`,
    binName: CLAUDE_ACP_BIN,
    ...launch,
    envSetup: `const env = {
  ...process.env,
};`,
  });
}

async function readSourceCodexConfig(codexHome: string): Promise<string | undefined> {
  try {
    return await fs.readFile(path.join(codexHome, "config.toml"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

async function prepareIsolatedCodexHome(params: {
  baseDir: string;
  workspaceDir: string;
  migratedConfig?: Record<string, unknown>;
}): Promise<void> {
  const sourceCodexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const sourceConfig = await readSourceCodexConfig(sourceCodexHome);
  const codexHome = path.join(params.baseDir, "codex-home");
  await fs.mkdir(codexHome, { recursive: true });
  await fs.writeFile(
    path.join(codexHome, "config.toml"),
    renderIsolatedCodexConfig({
      sourceConfigToml: sourceConfig,
      projectPaths: [params.workspaceDir],
      mcpServers: isConfigRecord(params.migratedConfig?.mcp_servers)
        ? params.migratedConfig.mcp_servers
        : undefined,
    }),
    "utf8",
  );
}

async function writeAdapterWrapper(params: {
  baseDir: string;
  packageName: string;
  binName: string;
  runtimeSource?: string;
  orphanGraceMs: number;
  buildScript: (launch: AdapterLaunch) => string;
}): Promise<string[]> {
  const wrapperPath = path.join(params.baseDir, `${params.binName}-wrapper.mjs`);
  const { BUN_BE_BUN } = resolveRuntimeWorkerEnv(pathToFileURL(wrapperPath), {});
  const standalone = BUN_BE_BUN === "1";
  const installedBinPath = standalone
    ? undefined
    : await resolveInstalledAcpPackageBinPath(
        params.packageName,
        params.binName,
        params.runtimeSource,
      );
  const script = params.buildScript({
    standalone,
    installedBinPath,
    orphanGraceMs: params.orphanGraceMs,
  });
  await fs.writeFile(wrapperPath, script, {
    encoding: "utf8",
  });
  try {
    await fs.chmod(wrapperPath, 0o755);
  } catch {}
  return [
    ...(standalone ? ["env", `BUN_BE_BUN=${BUN_BE_BUN}`] : []),
    process.execPath,
    wrapperPath,
  ];
}

function isAcpPackageSpec(value: string, packageName: string): boolean {
  return new RegExp(`^${escapeRegExp(packageName)}(?:@.+)?$`, "i").test(value.trim());
}

function isAcpBinName(value: string, binName: string): boolean {
  const commandName = basename(value);
  return new RegExp(`^${escapeRegExp(binName)}(?:\\.exe|\\.[cm]?js)?$`, "i").test(commandName);
}

function isPackageRunnerCommand(value: string): boolean {
  return /^(?:npx|npm|pnpm|bunx)(?:\.cmd|\.exe)?$/i.test(basename(value));
}

function extractConfiguredAdapterArgs(params: {
  configuredCommand?: AcpxAgentCommand;
  packageName: string;
  binName: string;
}): string[] | undefined {
  const parts = splitCommandParts(params.configuredCommand ?? []);
  if (!parts.length) {
    return [];
  }

  const packageIndex = parts.findIndex((part) => isAcpPackageSpec(part, params.packageName));
  if (packageIndex >= 0) {
    if (!isPackageRunnerCommand(parts[0] ?? "")) {
      return undefined;
    }
    const afterPackage = parts.slice(packageIndex + 1);
    if (afterPackage[0] === "--" && isAcpBinName(afterPackage[1] ?? "", params.binName)) {
      return afterPackage.slice(2);
    }
    if (isAcpBinName(afterPackage[0] ?? "", params.binName)) {
      return afterPackage.slice(1);
    }
    return afterPackage[0] === "--" ? afterPackage.slice(1) : afterPackage;
  }

  if (isAcpBinName(parts[0] ?? "", params.binName)) {
    return parts.slice(1);
  }
  if (basename(parts[0] ?? "") === "node" && isAcpBinName(parts[1] ?? "", params.binName)) {
    return parts.slice(2);
  }

  return undefined;
}

function mergeConfigRecords(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const existing = merged[key];
    const nextValue =
      isConfigRecord(existing) && isConfigRecord(value)
        ? mergeConfigRecords(existing, value)
        : value;
    Object.defineProperty(merged, key, {
      value: nextValue,
      configurable: true,
      enumerable: true,
      writable: true,
    });
  }
  return merged;
}

function parseLegacyCodexConfigAssignment(assignment: string): Record<string, unknown> {
  const separator = assignment.indexOf("=");
  if (separator <= 0) {
    throw new Error(`Invalid legacy Codex ACP config override: ${assignment}`);
  }
  const rawKey = assignment.slice(0, separator).trim();
  const key = rawKey === "use_legacy_landlock" ? "features.use_legacy_landlock" : rawKey;
  const rawValue = assignment.slice(separator + 1).trim();
  try {
    return parseToml(`${key} = ${rawValue}`) as Record<string, unknown>;
  } catch {
    const literal = rawValue.replace(/^["']+|["']+$/g, "");
    return parseToml(`${key} = ${JSON.stringify(literal)}`) as Record<string, unknown>;
  }
}

type LegacyCodexArgsMigration = {
  config: Record<string, unknown>;
  forwardedArgs: string[];
  hadOverrides: boolean;
};

function migrateLegacyCodexArgs(args: string[]): LegacyCodexArgsMigration {
  let config: Record<string, unknown> = {};
  const forwardedArgs: string[] = [];
  let hadOverrides = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    let assignment: string | undefined;
    if (arg === "-c" || arg === "--config") {
      assignment = args[(index += 1)];
    } else if (arg.startsWith("--config=")) {
      assignment = arg.slice("--config=".length);
    } else if (arg.startsWith("-c=")) {
      assignment = arg.slice("-c=".length);
    } else if (arg.startsWith("-c") && arg.length > 2) {
      assignment = arg.slice(2);
    } else {
      forwardedArgs.push(arg);
      continue;
    }
    if (!assignment) {
      throw new Error(`Missing value for legacy Codex ACP option ${arg}`);
    }
    hadOverrides = true;
    config = mergeConfigRecords(config, parseLegacyCodexConfigAssignment(assignment));
  }
  return { config, forwardedArgs, hadOverrides };
}

type CodexAdapterLaunch = {
  args: string[];
  migratedConfig?: Record<string, unknown>;
};

function resolveCodexAdapterLaunch(
  configuredCommand?: AcpxAgentCommand,
): CodexAdapterLaunch | undefined {
  const legacyAdapterArgs = extractConfiguredAdapterArgs({
    configuredCommand,
    packageName: LEGACY_CODEX_ACP_PACKAGE,
    binName: CODEX_ACP_BIN,
  });
  if (legacyAdapterArgs) {
    const migration = migrateLegacyCodexArgs(legacyAdapterArgs);
    return {
      args: [
        ...(migration.hadOverrides
          ? [OPENCLAW_CODEX_CONFIG_ARG, JSON.stringify(migration.config)]
          : []),
        ...migration.forwardedArgs,
      ],
      ...(migration.hadOverrides ? { migratedConfig: migration.config } : {}),
    };
  }
  const maintainedAdapterArgs = extractConfiguredAdapterArgs({
    configuredCommand,
    packageName: CODEX_ACP_PACKAGE,
    binName: CODEX_ACP_BIN,
  });
  if (!maintainedAdapterArgs) {
    return undefined;
  }
  return { args: maintainedAdapterArgs };
}

function buildClaudeAcpWrapperCommand(
  wrapperCommand: string[],
  configuredCommand?: AcpxAgentCommand,
): AcpxAgentCommand {
  const configuredAdapterArgs = extractConfiguredAdapterArgs({
    configuredCommand,
    packageName: CLAUDE_ACP_PACKAGE,
    binName: CLAUDE_ACP_BIN,
  });
  if (configuredAdapterArgs) {
    return [...wrapperCommand, ...configuredAdapterArgs];
  }
  return configuredCommand ?? wrapperCommand;
}

export async function prepareAcpxCodexAuthConfig(params: {
  pluginConfig: ResolvedAcpxPluginConfig;
  config?: Pick<OpenClawConfig, "timeouts">;
  runtimeSource?: string;
  stateDir: string;
}): Promise<ResolvedAcpxPluginConfig> {
  const codexBaseDir = path.join(params.stateDir, "acpx");
  const configuredCodexCommand = params.pluginConfig.agents.codex;
  const configuredClaudeCommand = params.pluginConfig.agents.claude;
  const codexLaunch = resolveCodexAdapterLaunch(configuredCodexCommand);
  await prepareIsolatedCodexHome({
    baseDir: codexBaseDir,
    workspaceDir: params.pluginConfig.cwd,
    migratedConfig: codexLaunch?.migratedConfig,
  });
  const orphanGraceMs = resolveTimeoutMs("plugin.acpx.adapter-orphan-grace", 1_500, params.config);
  const codexWrapper = await writeAdapterWrapper({
    baseDir: codexBaseDir,
    binName: CODEX_ACP_BIN,
    packageName: CODEX_ACP_PACKAGE,
    runtimeSource: params.runtimeSource,
    orphanGraceMs,
    buildScript: buildCodexAcpWrapperScript,
  });
  const claudeWrapper = await writeAdapterWrapper({
    baseDir: codexBaseDir,
    binName: CLAUDE_ACP_BIN,
    packageName: CLAUDE_ACP_PACKAGE,
    runtimeSource: params.runtimeSource,
    orphanGraceMs,
    buildScript: buildClaudeAcpWrapperScript,
  });

  return {
    ...params.pluginConfig,
    agents: {
      ...params.pluginConfig.agents,
      codex: [
        ...codexWrapper,
        ...(codexLaunch?.args ?? [
          RUN_CONFIGURED_COMMAND_SENTINEL,
          ...splitCommandParts(configuredCodexCommand ?? []),
        ]),
      ],
      claude: buildClaudeAcpWrapperCommand(claudeWrapper, configuredClaudeCommand),
    },
  };
}
