import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { hasErrnoCode, ignoreMissingPath, isMissingPathError } from "../infra/errno.js";
import { normalizeEnvVarKey } from "../infra/host-env-security.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { isGatewayServiceEnv, resolveGatewayServiceDescription } from "./constants.js";
import {
  LAUNCH_AGENT_ENV_FILE_HEADER,
  buildLaunchAgentEnvironmentWrapper,
  isGeneratedLaunchAgentEnvironmentWrapper,
} from "./launchd-env-wrapper.js";
import { resolveLaunchAgentLabel } from "./launchd-label.js";
import {
  prepareLaunchAgentCaEnvironment,
  rethrowCaMigrationAuthorityError,
} from "./launchd-legacy-ca-migration.js";
import {
  LAUNCH_AGENT_ENV_WRAPPER_SHELL,
  buildLaunchAgentPlist,
  decodeLaunchdPlistMetadata,
  readLaunchAgentCommandFields,
  resolveLaunchAgentProgramArguments,
  resolveGeneratedEnvWrapperLayout,
  retargetLaunchAgentPlist,
  normalizeLaunchdPlistXml,
  quoteLaunchAgentEnvironmentValue,
  readLaunchAgentProgramArgumentsFromFile,
} from "./launchd-plist.js";
import { assertNoSystemLaunchDaemonOwnership } from "./launchd-system.js";
import { resolveMacosAppServiceEnv } from "./macos-app-cli.js";
import { formatLine, normalizeWindowsPathSeparators } from "./output.js";
import { resolveDaemonHomeDir, resolveGatewayStateDir } from "./paths.js";
import { resolveGatewaySupervisorLogPaths } from "./restart-logs.js";
import { isBunRuntime, isNodeRuntime, resolveRuntimeScriptPosition } from "./runtime-binary.js";
import { hasEnvironmentFileSource, hasInlineEnvironmentSource } from "./service-managed-env.js";
import {
  publishServiceFile,
  matchesServiceFilePublication,
  matchesServiceFileState,
  readServiceFileState,
  type GatewayServiceDefinitionTransactionHooks,
} from "./service-stage.js";
import type {
  GatewayServiceCommandConfig,
  GatewayServiceEnv,
  GatewayServiceInstallArgs,
} from "./service-types.js";
import {
  assertGatewayServiceUpdateCurrent,
  withGatewayServiceInstallationRecovery,
} from "./service-update-authority.js";

const LAUNCH_AGENT_DIR_MODE = 0o755;
const LAUNCH_AGENT_PLIST_MODE = 0o644;
const LAUNCH_AGENT_PRIVATE_DIR_MODE = 0o700;
const LAUNCH_AGENT_ENV_FILE_MODE = 0o600;
const LAUNCH_AGENT_ENV_WRAPPER_MODE = 0o700;
const LAUNCH_AGENT_ENV_DIR_NAME = "service-env";
export function resolveLaunchAgentPlistPathForLabel(
  env: Record<string, string | undefined>,
  label: string,
): string {
  const home = normalizeWindowsPathSeparators(resolveDaemonHomeDir(env));
  return path.posix.join(home, "Library", "LaunchAgents", `${label}.plist`);
}

export async function removeBootedOutLaunchAgentPlist(
  plistPath: string,
  trashPath: string,
): Promise<{ trashed: boolean }> {
  try {
    await fs.mkdir(path.dirname(trashPath), { recursive: true });
    await fs.rename(plistPath, trashPath);
    return { trashed: true };
  } catch (error) {
    if (!hasErrnoCode(error, "EPERM") && !hasErrnoCode(error, "EACCES")) {
      throw error;
    }
  }
  await fs.unlink(plistPath);
  return { trashed: false };
}

function resolveLaunchAgentEnvDir(env: GatewayServiceEnv): string {
  return path.join(resolveGatewayStateDir(env), LAUNCH_AGENT_ENV_DIR_NAME);
}

export function resolveLaunchAgentEnvFilePath(env: GatewayServiceEnv, label: string): string {
  return path.join(resolveLaunchAgentEnvDir(env), `${label}.env`);
}

export function resolveLaunchAgentEnvWrapperPath(env: GatewayServiceEnv, label: string): string {
  return path.join(resolveLaunchAgentEnvDir(env), `${label}-env-wrapper.sh`);
}

export async function resolveRetainedLaunchAgentEnvironmentPaths(
  env: GatewayServiceEnv,
): Promise<string[]> {
  const directory = resolveLaunchAgentEnvDir(env);
  const entries = await fs.readdir(directory).catch((error: unknown) => {
    if (isMissingPathError(error)) {
      return [];
    }
    throw error;
  });
  const labels = new Set(
    entries.flatMap((name) => {
      const match = /^([A-Za-z0-9._-]+)(?:-env-wrapper\.sh|\.env)$/.exec(name);
      return match?.[1] ? [match[1]] : [];
    }),
  );
  const { readLoadedLaunchAgentState } = await import("./launchd-runtime.js");
  const retained: string[] = [];
  for (const label of labels) {
    try {
      const saved = await readExistingLaunchAgentPlist(
        resolveLaunchAgentPlistPathForLabel(env, label),
      );
      const loaded = await readLoadedLaunchAgentState({ ...env, OPENCLAW_LAUNCHD_LABEL: label });
      const definitions = [
        saved ? await decodeLaunchdPlistMetadata(saved.contents) : undefined,
        loaded.launchAgent && {
          Program: loaded.launchAgent.program,
          ProgramArguments: loaded.launchAgent.programArguments,
        },
      ];
      for (const definition of definitions) {
        if (!definition) {
          continue;
        }
        const { args } = readLaunchAgentCommandFields(definition);
        const program = typeof definition.Program === "string" ? definition.Program : args[0];
        const effectiveArgs = [program ?? "", ...args.slice(1)];
        const layout = resolveGeneratedEnvWrapperLayout(
          effectiveArgs,
          resolveLaunchAgentEnvironmentReadOptions(env, label),
        );
        if (layout) {
          retained.push(effectiveArgs[layout.commandStartIndex - 2]!, layout.envFilePath);
        }
      }
    } catch (error) {
      if (hasCommandProcessCleanupError(error)) {
        throw error;
      }
      retained.push(
        resolveLaunchAgentEnvWrapperPath(env, label),
        resolveLaunchAgentEnvFilePath(env, label),
      );
    }
  }
  return retained;
}

export async function removeLaunchAgentEnvironmentFiles(
  files: readonly string[],
  removeDefinition: () => Promise<void>,
): Promise<void> {
  const originals = new Map<string, LaunchAgentFileSnapshot>();
  for (const file of new Set(files)) {
    const stat = await fs.lstat(file).catch(ignoreMissingPath);
    if (!stat?.isFile()) {
      continue;
    }
    const snapshot = await readExistingLaunchAgentPlist(file);
    const contents = snapshot?.contents.toString("utf8");
    if (
      snapshot &&
      contents !== undefined &&
      (isGeneratedLaunchAgentEnvironmentWrapper(contents) ||
        contents.startsWith(`${LAUNCH_AGENT_ENV_FILE_HEADER}\n`))
    ) {
      originals.set(file, snapshot);
    }
  }
  const removed = new Set<string>();
  try {
    for (const file of originals.keys()) {
      await fs.unlink(file);
      removed.add(file);
    }
    await removeDefinition();
  } catch (error) {
    try {
      for (const file of removed) {
        const snapshot = originals.get(file)!;
        await fs.writeFile(file, snapshot.contents, { flag: "wx", mode: snapshot.mode });
      }
    } catch (recoveryError) {
      throw new AggregateError(
        [error, recoveryError],
        "The service files could not be restored after cleanup failed.",
      );
    }
    throw error;
  }
  for (const directory of new Set(files.map((file) => path.dirname(file)))) {
    await fs.rmdir(directory).catch((error: unknown) => {
      if (
        !isMissingPathError(error) &&
        !hasErrnoCode(error, "ENOTEMPTY") &&
        !hasErrnoCode(error, "EEXIST")
      ) {
        throw error;
      }
    });
  }
}

export async function inspectLaunchAgentEnvironmentQuotes(env: GatewayServiceEnv) {
  const filePath = resolveLaunchAgentEnvFilePath(env, resolveLaunchAgentLabel(env));
  const original = await fs.readFile(filePath, "utf8").catch((error: unknown) => {
    return ignoreMissingPath(error) ?? null;
  });
  if (!original?.startsWith(`${LAUNCH_AGENT_ENV_FILE_HEADER}\n`)) {
    return null;
  }
  const keys: string[] = [];
  const contents = original.replace(
    /^export ([A-Za-z_][A-Za-z0-9_]*)='((?:[^']|'\\'')*)'(?=\n|$)/gm,
    (entry, key: string, value: string) => {
      if (value.length < 2 || !value.startsWith('"') || !value.endsWith('"')) {
        return entry;
      }
      keys.push(key);
      return `export ${key}='${value.slice(1, -1)}'`;
    },
  );
  if (!keys.length) {
    return null;
  }
  return {
    filePath,
    keys,
    repair: async (assertCurrent: () => void) => {
      const verify = async () => {
        if ((await fs.readFile(filePath, "utf8")) !== original) {
          throw new Error("Service env file changed after inspection; rerun doctor.");
        }
        assertCurrent();
      };
      await verify();
      const backupPath = `${filePath}.quotes-${randomUUID()}.bak`;
      assertCurrent();
      await fs.writeFile(backupPath, original, { flag: "wx", mode: 0o600, flush: true });
      await publishServiceFile({
        filePath,
        contents,
        mode: LAUNCH_AGENT_ENV_FILE_MODE,
        beforeRename: verify,
        assertCurrent,
      });
      return backupPath;
    },
  };
}

function collectLaunchAgentEnvironmentEntries(
  environment: GatewayServiceEnv | undefined,
): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const [rawKey, value] of Object.entries(environment ?? {})) {
    const key = normalizeEnvVarKey(rawKey, { portable: true });
    if (!key || value === undefined || (!value.trim() && key !== "NODE_OPTIONS")) {
      continue;
    }
    entries.push([key, value]);
  }
  return entries.toSorted(([left], [right]) => left.localeCompare(right));
}

function buildLaunchAgentEnvironmentFile(entries: Array<[string, string]>): string {
  return [
    LAUNCH_AGENT_ENV_FILE_HEADER,
    ...entries.map(([key, value]) => `export ${key}=${quoteLaunchAgentEnvironmentValue(value)}`),
    "",
  ].join("\n");
}

async function warnAboutLaunchAgentWrapperOverwrite(
  wrapperPath: string,
  stdout: NodeJS.WritableStream | undefined,
  warn: ((message: string) => void) | undefined,
): Promise<void> {
  const existingWrapper = await fs.readFile(wrapperPath, "utf8").catch(() => null);
  if (existingWrapper === null || isGeneratedLaunchAgentEnvironmentWrapper(existingWrapper)) {
    return;
  }
  const warning = `Existing generated LaunchAgent env wrapper at ${wrapperPath} contains custom behavior and will be overwritten; move custom behavior to openclaw gateway install --wrapper <path> or OPENCLAW_WRAPPER.`;
  if (warn) {
    warn(warning);
  } else {
    stdout?.write(`${formatLine("Warning", warning)}\n`);
  }
}

async function prepareLaunchAgentPlist(
  params: Omit<GatewayServiceInstallArgs, "stdout"> & {
    program?: string;
    label: string;
    plistPath: string;
    preservePolicy?: readonly string[];
    savedBunPlist?: Buffer;
    stdoutPath: string;
    stdout?: NodeJS.WritableStream;
    definitionTransaction: GatewayServiceDefinitionTransactionHooks;
  },
): Promise<string> {
  const warn = (message: string) => {
    if (params.warn) {
      params.warn(message);
    } else {
      params.stdout?.write(`${formatLine("Warning", message)}\n`);
    }
  };
  let installedExtraCa: string | undefined;
  try {
    const installed = await readLaunchAgentProgramArgumentsFromFile(params.plistPath, {
      ...resolveLaunchAgentEnvironmentReadOptions(params.env, params.label),
      requireEffective: true,
    });
    installedExtraCa = installed?.environment?.NODE_EXTRA_CA_CERTS;
  } catch (error) {
    rethrowCaMigrationAuthorityError(error);
    warn(
      "CA migration unavailable: the installed service environment could not be inspected. The installer retains its hardened trust policy; inspect service CA configuration and configure a distinct maintained NODE_EXTRA_CA_CERTS bundle if private connections fail.",
    );
  }
  const environment = await prepareLaunchAgentCaEnvironment({
    env: params.env,
    label: params.label,
    environment: params.environment,
    installedExtraCa,
    assertCurrent: () => params.definitionTransaction.assertCurrent(),
    warn,
  });
  const entries = collectLaunchAgentEnvironmentEntries(environment);
  let { program, programArguments } = params;
  if (entries.length > 0) {
    const envDir = resolveLaunchAgentEnvDir(params.env);
    const envFilePath = resolveLaunchAgentEnvFilePath(params.env, params.label);
    const wrapperPath = resolveLaunchAgentEnvWrapperPath(params.env, params.label);
    const generatedWrapper = buildLaunchAgentEnvironmentWrapper();
    await ensureSecureDirectory(envDir, LAUNCH_AGENT_PRIVATE_DIR_MODE);
    await publishServiceFile({
      filePath: envFilePath,
      contents: buildLaunchAgentEnvironmentFile(entries),
      mode: LAUNCH_AGENT_ENV_FILE_MODE,
      definitionTransaction: params.definitionTransaction,
    });
    await warnAboutLaunchAgentWrapperOverwrite(wrapperPath, params.stdout, params.warn);
    await publishServiceFile({
      filePath: wrapperPath,
      contents: generatedWrapper,
      mode: LAUNCH_AGENT_ENV_WRAPPER_MODE,
      definitionTransaction: params.definitionTransaction,
    });
    if (
      !(
        ((program ?? programArguments[0]) === wrapperPath && programArguments[1] === envFilePath) ||
        (programArguments[0] === LAUNCH_AGENT_ENV_WRAPPER_SHELL &&
          programArguments[1] === wrapperPath &&
          programArguments[2] === envFilePath)
      )
    ) {
      programArguments = [
        LAUNCH_AGENT_ENV_WRAPPER_SHELL,
        wrapperPath,
        envFilePath,
        ...(program ? [program, ...programArguments.slice(1)] : programArguments),
      ];
      program = undefined;
    }
  }
  if (params.savedBunPlist) {
    return retargetLaunchAgentPlist(params.savedBunPlist, programArguments, undefined, true);
  }
  const plist = buildLaunchAgentPlist({
    program,
    label: params.label,
    comment: resolveGatewayServiceDescription(params),
    programArguments,
    workingDirectory: params.workingDirectory,
    stdoutPath: params.stdoutPath,
    stderrPath: params.stdoutPath,
  });
  if (!params.preservePolicy?.length) {
    return plist;
  }
  const { preserveServicePolicyXml } = await import("./service-policy-xml.js");
  return preserveServicePolicyXml(
    plist,
    await normalizeLaunchdPlistXml(await fs.readFile(params.plistPath)),
    params.preservePolicy,
    "plist",
  );
}

export function resolveLaunchAgentPlistPath(env: GatewayServiceEnv): string {
  const label = resolveLaunchAgentLabel(env);
  return resolveLaunchAgentPlistPathForLabel(env, label);
}

export function resolveLaunchAgentEnvironmentReadOptions(env: GatewayServiceEnv, label: string) {
  return {
    expectedEnvironmentWrapperPath: resolveLaunchAgentEnvWrapperPath(env, label),
    expectedEnvironmentFilePath: resolveLaunchAgentEnvFilePath(env, label),
    generatedEnvironmentLabel: label,
  };
}

type LaunchAgentFileSnapshot = { contents: Buffer; mode: number };

export async function readExistingLaunchAgentPlist(
  plistPath: string,
): Promise<LaunchAgentFileSnapshot | null> {
  try {
    const handle = await fs.open(plistPath, "r");
    try {
      const contents = await handle.readFile();
      const metadata = await handle.stat();
      return { contents, mode: metadata.mode & 0o7777 };
    } finally {
      await handle.close();
    }
  } catch (error) {
    return ignoreMissingPath(error) ?? null;
  }
}

type LaunchAgentFileState = NonNullable<Awaited<ReturnType<typeof readServiceFileState>>>;
type LaunchAgentFilePublication = Awaited<ReturnType<typeof captureLaunchAgentInstallFiles>>;

export async function captureLaunchAgentInstallFiles(env: GatewayServiceEnv) {
  const label = resolveLaunchAgentLabel(env);
  const paths = [
    resolveLaunchAgentPlistPath(env),
    resolveLaunchAgentEnvFilePath(env, label),
    resolveLaunchAgentEnvWrapperPath(env, label),
  ];
  const originals = new Map<
    string,
    { snapshot: LaunchAgentFileSnapshot | null; state: LaunchAgentFileState | null }
  >();
  await withGatewayServiceInstallationRecovery(
    async () => {
      for (const file of paths) {
        const state = await readServiceFileState(file);
        const snapshot = await readExistingLaunchAgentPlist(file);
        const contents = snapshot?.contents ?? null;
        if (
          !isDeepStrictEqual(state, await readServiceFileState(file)) ||
          (state === null) !== (contents === null) ||
          (state && contents && sha256Hex(contents) !== state.sha256)
        ) {
          throw new Error("LaunchAgent artifact changed while capturing its original definition.");
        }
        originals.set(file, { snapshot, state });
      }
    },
    async () => false,
  );
  const published = new Map<string, LaunchAgentFileState>();
  const prepared = new Map<string, LaunchAgentFileState>();
  const verify = async (file: string) => {
    const current = await readServiceFileState(file);
    const expected = published.get(file);
    if (
      expected
        ? !matchesServiceFileState(current, expected)
        : !isDeepStrictEqual(current, originals.get(file)?.state)
    ) {
      throw new Error(`LaunchAgent artifact changed after capture or publication: ${file}`);
    }
    return current;
  };
  const beforeWrite = async () => {
    assertGatewayServiceUpdateCurrent();
    for (const [file, pending] of prepared) {
      const current = await readServiceFileState(file);
      if (matchesServiceFilePublication(current, pending)) {
        published.set(file, current);
      } else {
        await verify(file);
      }
      prepared.delete(file);
    }
    for (const file of originals.keys()) {
      await verify(file);
    }
    assertGatewayServiceUpdateCurrent();
  };
  const refuseTaskPublication = async () => {
    throw new Error("LaunchAgent file receipts cannot publish Scheduled Tasks.");
  };
  const hooks: GatewayServiceDefinitionTransactionHooks = {
    assertCurrent: assertGatewayServiceUpdateCurrent,
    beforeWrite,
    filePrepared: async (file, temporary) => {
      if (!originals.has(file) || temporary === null) {
        throw new Error("Not a captured LaunchAgent publication target.");
      }
      const pending = await readServiceFileState(temporary);
      assertGatewayServiceUpdateCurrent();
      if (!pending) {
        throw new Error("Prepared LaunchAgent artifact disappeared before publication.");
      }
      prepared.set(file, pending);
    },
    fileWritten: async (file, contents) => {
      const current = await readServiceFileState(file);
      const pending = prepared.get(file);
      assertGatewayServiceUpdateCurrent();
      if (
        !pending ||
        !matchesServiceFilePublication(current, pending) ||
        contents === null ||
        current?.sha256 !== sha256Hex(contents)
      ) {
        throw new Error(`LaunchAgent artifact changed after publication: ${file}`);
      }
      published.set(file, current);
      prepared.delete(file);
    },
    taskPrepared: refuseTaskPublication,
    taskWritten: refuseTaskPublication,
  };
  return {
    originals,
    hooks,
    assertCurrent: beforeWrite,
    restore: async (): Promise<boolean> => {
      if (!published.size && !prepared.size) {
        return false;
      }
      await beforeWrite();
      if (!published.size) {
        return false;
      }
      const order = (file: string) =>
        file === paths[0] ? 1 : originals.get(file)!.snapshot ? 0 : 2;
      for (const file of [...published.keys()].toSorted((a, b) => order(a) - order(b))) {
        const original = originals.get(file)!;
        if (original.snapshot !== null && original.state) {
          await publishServiceFile({
            filePath: file,
            contents: original.snapshot.contents,
            mode: original.snapshot.mode,
            definitionTransaction: hooks,
          });
          original.state = published.get(file)!;
        } else {
          await verify(file);
          assertGatewayServiceUpdateCurrent();
          await fs.unlink(file);
          original.state = null;
        }
        published.delete(file);
      }
      return true;
    },
  };
}

async function publishLaunchAgentPlist(params: {
  label: string;
  plistPath: string;
  contents: string;
  mode?: number;
  definitionTransaction: GatewayServiceDefinitionTransactionHooks;
}): Promise<void> {
  await publishServiceFile({
    filePath: params.plistPath,
    contents: params.contents,
    mode: params.mode ?? LAUNCH_AGENT_PLIST_MODE,
    definitionTransaction: params.definitionTransaction,
    beforeRename: () => assertNoSystemLaunchDaemonOwnership(params.label),
  });
  await assertNoSystemLaunchDaemonOwnership(params.label);
}

async function ensureSecureDirectory(
  targetPath: string,
  dirMode = LAUNCH_AGENT_DIR_MODE,
): Promise<void> {
  assertGatewayServiceUpdateCurrent();
  await fs.mkdir(targetPath, { recursive: true, mode: dirMode });
  try {
    const stat = await fs.stat(targetPath);
    const mode = stat.mode & 0o777;
    const forbiddenMode = dirMode === LAUNCH_AGENT_PRIVATE_DIR_MODE ? 0o077 : 0o022;
    const tightenedMode = mode & ~forbiddenMode;
    if (tightenedMode !== mode) {
      assertGatewayServiceUpdateCurrent();
      await fs.chmod(targetPath, tightenedMode);
    }
  } catch {}
}

export async function writeLaunchAgentPlist(
  args: GatewayServiceInstallArgs,
  publication?: LaunchAgentFilePublication,
): Promise<{ plistPath: string; stdoutPath: string }> {
  assertGatewayServiceUpdateCurrent();
  const definitionTransaction = args.definitionTransaction ?? publication?.hooks;
  if (!definitionTransaction) {
    const captured = await captureLaunchAgentInstallFiles(args.env);
    return withGatewayServiceInstallationRecovery(
      () => writeLaunchAgentPlist(args, captured),
      captured.restore,
    );
  }
  const { env, programArguments, workingDirectory, environment, description, stdout, warn } = args;
  const label = resolveLaunchAgentLabel(env);
  await assertNoSystemLaunchDaemonOwnership(label);

  const { logDir, stdoutPath } = resolveGatewaySupervisorLogPaths(env);
  await ensureSecureDirectory(logDir);

  const plistPath = resolveLaunchAgentPlistPathForLabel(env, label);
  const home = normalizeWindowsPathSeparators(resolveDaemonHomeDir(env));
  const libraryDir = path.posix.join(home, "Library");
  await ensureSecureDirectory(home);
  await ensureSecureDirectory(libraryDir);
  await ensureSecureDirectory(path.dirname(plistPath));
  const tmpDir = environment?.TMPDIR?.trim();
  if (tmpDir) {
    await ensureSecureDirectory(tmpDir, LAUNCH_AGENT_PRIVATE_DIR_MODE);
  }
  const plist = await prepareLaunchAgentPlist({
    env,
    label,
    plistPath,
    preservePolicy: definitionTransaction.preservePolicy,
    programArguments,
    workingDirectory,
    description,
    stdoutPath,
    environment,
    stdout,
    warn,
    definitionTransaction,
  });

  await publishLaunchAgentPlist({ label, plistPath, contents: plist, definitionTransaction });
  return { plistPath, stdoutPath };
}

function resolveNvmOpenClawPackageRoot(entry: string): string | undefined {
  return entry.match(/^(\/.*\/versions\/node\/v[^/]+\/lib\/node_modules\/openclaw)\//u)?.[1];
}

function isMissing(file: string): Promise<boolean> {
  return fs.access(file).then(() => false, isMissingPathError);
}

async function captureManagedGatewayLaunchAgent(env: GatewayServiceEnv, requireSaved: boolean) {
  const label = resolveLaunchAgentLabel(env);
  const plistPath = resolveLaunchAgentPlistPath(env);
  const publication = await captureLaunchAgentInstallFiles(env);
  const saved = publication.originals.get(plistPath)?.snapshot;
  if (!saved) {
    if (requireSaved) {
      throw new Error("No saved Gateway LaunchAgent was found.");
    }
    return false;
  }
  const plist = await decodeLaunchdPlistMetadata(saved.contents);
  if (plist?.Label !== label || plist.Program !== undefined) {
    return false;
  }
  const wrapper = resolveLaunchAgentEnvWrapperPath(env, label);
  const command = await resolveLaunchAgentProgramArguments(plist, plistPath, {
    expectedEnvironmentWrapperPath: wrapper,
    expectedEnvironmentFilePath: resolveLaunchAgentEnvFilePath(env, label),
    requireEffective: true,
  });
  const argv = command.programArguments;
  const gateway = argv.indexOf("gateway");
  const oldEntry = argv[gateway - 1] ?? "";
  const { resolveOpenClawPackageRoot } = await import("../infra/openclaw-root.js");
  const { buildGatewayInstallEntrypointCandidates } = await import("./gateway-entrypoint.js");
  let oldRoot = oldEntry && (await resolveOpenClawPackageRoot({ cwd: path.dirname(oldEntry) }));
  const nvmRoot = resolveNvmOpenClawPackageRoot(oldEntry);
  if (!oldRoot && nvmRoot && (await fs.lstat(nvmRoot).then(() => false, isMissingPathError))) {
    oldRoot = nvmRoot;
  }
  const packaged =
    oldRoot &&
    [
      path.join(oldRoot, "openclaw.mjs"),
      ...buildGatewayInstallEntrypointCandidates(oldRoot),
    ].includes(oldEntry);
  const { isManagedReleaseLauncher } = await import("../update/launcher.js");
  const resident = !packaged && (await isManagedReleaseLauncher(oldEntry, env));
  const { readServiceHeapExecArgv } = await import("./gateway-heap.js");
  const runtime = argv[0] ?? "";
  const heap = readServiceHeapExecArgv(argv);
  const flags = argv
    .slice(1, gateway - 1)
    .filter((arg) => !isBunRuntime(runtime) || arg !== "--no-install");
  const raw = readLaunchAgentCommandFields(plist).args;
  const prefix = raw.slice(0, raw.length - argv.length);
  if (
    (!packaged && !resident) ||
    !path.isAbsolute(runtime) ||
    !(isNodeRuntime(runtime) || isBunRuntime(runtime)) ||
    !isDeepStrictEqual(flags, heap) ||
    (prefix.length &&
      !isGeneratedLaunchAgentEnvironmentWrapper(
        publication.originals.get(wrapper)?.snapshot?.contents.toString("utf8") ?? "",
      )) ||
    command.environment?.OPENCLAW_WRAPPER ||
    !isGatewayServiceEnv(command.environment ?? {})
  ) {
    return false;
  }
  const { absoluteBunSqliteLibraryPath } = await import("../infra/bun-sqlite-library-probe.js");
  const savedValue = command.environment?.OPENCLAW_SQLITE_LIBRARY?.trim();
  const savedLibrary =
    savedValue && absoluteBunSqliteLibraryPath(savedValue, command.workingDirectory ?? "/");
  const resolveBun = async (runtimePath: string, effectiveEnv: GatewayServiceEnv) => {
    const { resolvePinnedDaemonRuntimePath } = await import("./runtime-paths.js");
    const requestedLibrary = env.OPENCLAW_SQLITE_LIBRARY?.trim();
    const sqliteLibrary =
      requestedLibrary && (!savedLibrary || (await isMissing(savedLibrary)))
        ? absoluteBunSqliteLibraryPath(requestedLibrary)
        : undefined;
    const bun = await resolvePinnedDaemonRuntimePath(runtimePath, "bun", {
      ...effectiveEnv,
      OPENCLAW_SQLITE_LIBRARY: sqliteLibrary ?? savedLibrary,
    });
    if (!bun) {
      throw new Error("A pinned Bun executable is required.");
    }
    return { bun, sqliteLibrary };
  };
  const publish = async (programArguments: string[], sqliteLibrary?: string) => {
    const sources = command.environmentValueSources;
    const updates = await resolveMacosAppServiceEnv(env, { ...command, programArguments }, runtime);
    if (sqliteLibrary) {
      updates.OPENCLAW_SQLITE_LIBRARY = sqliteLibrary;
    }
    const inlineEnvironment: Record<string, string> = {};
    const source = (key: string) =>
      sources?.[key] ?? (prefix.length && key !== "OPENCLAW_SQLITE_LIBRARY" ? "file" : "inline");
    const inFile = (key: string) => hasEnvironmentFileSource(source(key));
    for (const [key, value] of Object.entries(updates)) {
      if (hasInlineEnvironmentSource(source(key))) {
        inlineEnvironment[key] = value;
      }
    }
    if (Object.keys(updates).some(inFile)) {
      const fileEntries = Object.entries({ ...command.environment, ...updates }).filter(([key]) =>
        inFile(key),
      );
      await publishServiceFile({
        filePath: resolveLaunchAgentEnvFilePath(env, label),
        contents: buildLaunchAgentEnvironmentFile(fileEntries),
        mode: LAUNCH_AGENT_ENV_FILE_MODE,
        definitionTransaction: publication.hooks,
        beforeRename: () => assertNoSystemLaunchDaemonOwnership(label),
      });
    }
    const contents = await retargetLaunchAgentPlist(
      saved.contents,
      [...prefix, ...programArguments],
      inlineEnvironment,
    );
    await publishLaunchAgentPlist({
      label,
      plistPath,
      contents,
      mode: saved.mode,
      definitionTransaction: publication.hooks,
    });
  };
  return {
    command,
    argv,
    gateway,
    heap,
    runtime,
    oldEntry,
    packagedRoot: packaged ? oldRoot : undefined,
    resident,
    resolveBun,
    savedLibrary,
    label,
    publication,
    publish,
  };
}

async function resolveAppServiceBun(
  requested: string,
  previous: string,
  packageRoot: string,
  stateDir: string,
): Promise<string | undefined> {
  const runtimes = path.join(stateDir, "runtime");
  const parts = path.relative(runtimes, previous).split(path.sep);
  if (
    requested !== path.join(runtimes, "service", "bun") ||
    parts.length !== 3 ||
    parts[0] === ".." ||
    parts[1] !== "bin" ||
    parts[2] !== "bun"
  ) {
    return undefined;
  }
  const { readBuiltGatewayBuildId } = await import("../infra/update-git-runtime.js");
  if (parts[0] !== (await readBuiltGatewayBuildId(packageRoot))) {
    return undefined;
  }
  const { resolvePathViaExistingAncestorSync } = await import("../infra/boundary-path.js");
  const { isPathInside } = await import("../infra/path-guards.js");
  const realRoot = await fs.realpath(runtimes);
  if (!isPathInside(realRoot, resolvePathViaExistingAncestorSync(previous))) {
    return undefined;
  }
  if (!isPathInside(realRoot, await fs.realpath(requested))) {
    throw new Error(
      "The app service runtime belongs to another installation. Check it with openclaw gateway status --deep.",
    );
  }
  await fs.access(requested, fsConstants.X_OK);
  return requested;
}

export async function prepareAppLauncherRepair(env: GatewayServiceEnv, serviceRuntime?: string) {
  const { GIT_RELEASE_LAUNCHER, appLauncherNeedsRepair, gitReleaseSlot, resolveGitReleasePrefix } =
    await import("../infra/git-release-paths.js");
  const prefix = resolveGitReleasePrefix(env);
  const launcher = path.join(prefix, GIT_RELEASE_LAUNCHER);
  const { isManagedReleaseLauncher, writeLauncher } = await import("../update/launcher.js");
  const managed = await isManagedReleaseLauncher(launcher, env);
  const { readInstallOwner } = await import("../infra/install-owner.js");
  const appOwnsRelease = async () => {
    const { readPackageReleaseSlotSync } = await import("../infra/package-release-slot-path.js");
    const slot = readPackageReleaseSlotSync(gitReleaseSlot(prefix));
    return slot && (await readInstallOwner(slot.releaseRoot))?.owner === "macos-app";
  };
  const canRestore = async () => {
    if (!(await appOwnsRelease())) {
      return false;
    }
    const directory = await fs.lstat(prefix);
    if (!directory.isDirectory() || directory.uid !== process.getuid?.()) {
      return false;
    }
    return appLauncherNeedsRepair(prefix);
  };
  if (!managed && (serviceRuntime || !(await canRestore()))) {
    return undefined;
  }
  const agent = await captureManagedGatewayLaunchAgent(env, false);
  if (!agent || (agent.resident && !serviceRuntime)) {
    return undefined;
  }
  const { resolveStateDir } = await import("../config/paths.js");
  const { mergeGatewayServiceEnv } = await import("./service-env-merge.js");
  const { isPathInside } = await import("../infra/path-guards.js");
  const serviceEnv: GatewayServiceEnv = {
    ...mergeGatewayServiceEnv(env, agent.command),
    OPENCLAW_LAUNCHD_LABEL: agent.label,
  };
  const serviceStateDir = resolveStateDir(serviceEnv);
  if (agent.packagedRoot && (await readInstallOwner(agent.packagedRoot))?.owner !== "macos-app") {
    return undefined;
  }
  const runtimePackage = path.join(path.dirname(agent.runtime), "../lib/node_modules/openclaw");
  const appBun =
    serviceRuntime &&
    (await resolveAppServiceBun(serviceRuntime, agent.runtime, runtimePackage, serviceStateDir));
  const switching = serviceRuntime && agent.runtime !== serviceRuntime;
  if (switching && (agent.resident || isBunRuntime(agent.runtime)) && !appBun) {
    return undefined;
  }
  if (appBun && (await readInstallOwner(runtimePackage))?.owner !== "macos-app") {
    return undefined;
  }
  const state = await fs.realpath(resolveStateDir(env));
  const serviceState = await fs.realpath(serviceStateDir);
  if (serviceState !== state || !isPathInside(state, await fs.realpath(agent.oldEntry))) {
    throw new Error(
      "The Gateway service belongs to another installation. Run openclaw gateway status --deep to find its location.",
    );
  }
  const launcherArgs = agent.argv.with(agent.gateway - 1, launcher);
  const programArguments = appBun ? launcherArgs.with(0, appBun) : launcherArgs;
  const repaired = { ...agent.command, programArguments };
  return async (stdout?: GatewayServiceInstallArgs["stdout"]) => {
    if (managed && !(await appOwnsRelease())) {
      const selected = await fs.realpath(gitReleaseSlot(prefix)).catch(ignoreMissingPath);
      const serving = agent.packagedRoot
        ? selected === (await fs.realpath(agent.packagedRoot))
        : selected &&
          isPathInside(state, selected) &&
          (await readInstallOwner(selected))?.owner === "macos-app";
      if (!serving) {
        throw new Error("Cannot verify that the app manages the selected Gateway release.");
      }
    }
    const { readDaemonRuntimePin, commitDaemonRuntimePin } = await import("./runtime-pin-state.js");
    const scope = { kind: "gateway", env: serviceEnv } as const;
    const expected = readDaemonRuntimePin(scope, repaired, (pin) => {
      if (stdout && pin.runtime === "bun" && pin.path !== agent.runtime) {
        return [{ ...agent.command, programArguments: launcherArgs.with(0, pin.path) }];
      }
      if (!managed) {
        return [];
      }
      return appBun && !agent.resident
        ? [agent.command, { ...agent.command, programArguments: launcherArgs }]
        : [agent.command];
    });
    let pin = expected.pin;
    if (appBun) {
      if (pin && (pin.runtime !== "bun" || (pin.path !== agent.runtime && pin.path !== appBun))) {
        throw new Error(
          "The saved runtime pin names another executable. Run openclaw gateway status --deep to inspect the service.",
        );
      }
      pin = { runtime: "bun", path: appBun };
    } else if (stdout && pin?.runtime === "bun" && pin.path !== agent.runtime) {
      if (
        !(await resolveAppServiceBun(pin.path, agent.runtime, runtimePackage, serviceStateDir)) ||
        (await readInstallOwner(runtimePackage))?.owner !== "macos-app"
      ) {
        throw new Error("Cannot verify the app runtime for the saved Gateway launcher.");
      }
      programArguments[0] = pin.path;
    }
    if (!managed && (!stdout || pin?.path !== programArguments[0])) {
      throw new Error("Cannot verify the saved launcher command. Open the app to restore it.");
    }
    const library =
      serviceRuntime && programArguments[0] === serviceRuntime
        ? (await agent.resolveBun(serviceRuntime, serviceEnv)).sqliteLibrary
        : undefined;
    if (agent.resident && !switching && !library) {
      await agent.publication.assertCurrent();
      return;
    }
    const stage = async () => {
      if (!managed) {
        await agent.publication.assertCurrent();
        if (await canRestore()) {
          await writeLauncher(prefix);
        }
        if (!(await isManagedReleaseLauncher(launcher, env))) {
          throw new Error("The launcher changed during repair. Check the saved service and retry.");
        }
      }
      await agent.publish(programArguments, library);
    };
    const commitPin = () => commitDaemonRuntimePin(scope, { expected, pin }, repaired);
    if (stdout) {
      const {
        resolveRecordedDaemonRuntime,
        resolveReplacementServiceNode,
        resolvePreferredBunPath,
      } = await import("./runtime-paths.js");
      serviceEnv.OPENCLAW_SQLITE_LIBRARY = agent.savedLibrary;
      const recorded = await resolveRecordedDaemonRuntime(programArguments[0], serviceEnv);
      if (recorded && recorded.status !== "supported") {
        let replacement: string | undefined;
        if (!expected.pin) {
          replacement =
            recorded.runtime === "node"
              ? await resolveReplacementServiceNode(serviceEnv)
              : await resolvePreferredBunPath({ env: serviceEnv, runtime: recorded.runtime });
        }
        const selected =
          replacement && (await resolveRecordedDaemonRuntime(replacement, serviceEnv));
        if (!selected || selected.status !== "supported" || selected.runtime !== recorded.runtime) {
          throw new Error(
            `The saved Gateway runtime at ${recorded.path} cannot run OpenClaw. Restore it or rerun openclaw gateway install --force with an explicit --runtime and --runtime-path.`,
          );
        }
        programArguments[0] = selected.path;
      }
      const { installLaunchAgent } = await import("./launchd-install.js");
      await installLaunchAgent(
        { ...repaired, env, stdout },
        { files: agent.publication, stage, commitPin },
      );
      return;
    }
    await withGatewayServiceInstallationRecovery(stage, agent.publication.restore, commitPin);
  };
}

export async function stageLaunchAgentBunRuntime({
  env,
  runtimePath,
}: {
  env: GatewayServiceEnv;
  runtimePath: string;
}) {
  const agent = await captureManagedGatewayLaunchAgent(env, true);
  if (!agent) {
    return false;
  }
  const { command, argv, gateway, heap, oldEntry, resident, publication } = agent;
  const { mergeGatewayServiceEnv } = await import("./service-env-merge.js");
  const effectiveEnv = mergeGatewayServiceEnv(env, command);
  const { resolveConfigPath, resolveStateDir } = await import("../config/paths.js");
  if (
    resolveConfigPath(effectiveEnv) !== resolveConfigPath(env) ||
    resolveStateDir(effectiveEnv) !== resolveStateDir(env)
  ) {
    throw new Error(
      "The saved Gateway uses a different config or state directory. Check it with openclaw gateway status --deep.",
    );
  }
  const { resolveOpenClawPackageRoot } = await import("../infra/openclaw-root.js");
  const { resolveGatewayInstallEntrypoint } = await import("./gateway-entrypoint.js");
  const { resolveRuntimeArgs } = await import("../infra/runtime-worker-url.js");
  const entry = resident
    ? oldEntry
    : await resolveGatewayInstallEntrypoint(
        (await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url })) ?? undefined,
      );
  const { isDisposableEntrypoint } = await import("./durable-service-entrypoint.js");
  if (!entry || (await isDisposableEntrypoint(entry))) {
    throw new Error("A persistent OpenClaw installation is required.");
  }
  const { bun, sqliteLibrary } = await agent.resolveBun(runtimePath, effectiveEnv);
  const programArguments = [
    bun,
    ...resolveRuntimeArgs(bun),
    ...heap,
    entry,
    ...argv.slice(gateway),
  ];
  const { readDaemonRuntimePinForInstall, commitDaemonRuntimePin } =
    await import("./runtime-pin-state.js");
  const scope = { kind: "gateway", env } as const;
  const expected = readDaemonRuntimePinForInstall(scope, command, true);
  await withGatewayServiceInstallationRecovery(
    () => agent.publish(programArguments, sqliteLibrary),
    publication.restore,
    () =>
      commitDaemonRuntimePin(
        scope,
        { expected, pin: { runtime: "bun", path: bun } },
        { ...command, programArguments },
      ),
  );
  return true;
}

async function repairMissingLaunchAgentPaths(
  command: GatewayServiceCommandConfig,
  env: GatewayServiceEnv,
  label: string,
): Promise<(() => void) | undefined> {
  const argv = command.programArguments;
  const [node] = argv;
  if (!node || !path.isAbsolute(node) || !isNodeRuntime(node)) {
    return undefined;
  }
  const missingNode = await isMissing(node);
  const { position } = resolveRuntimeScriptPosition(argv);
  const npmPackage = "lib/node_modules/openclaw";
  let missingEntry: number | undefined;
  if (typeof position === "number") {
    const entry = argv[position]!;
    if (path.isAbsolute(entry) && (await isMissing(entry))) {
      const oldRoot =
        resolveNvmOpenClawPackageRoot(entry) ?? path.resolve(path.dirname(node), "..", npmPackage);
      const { buildGatewayInstallEntrypointCandidates } = await import("./gateway-entrypoint.js");
      if (buildGatewayInstallEntrypointCandidates(oldRoot).includes(entry)) {
        missingEntry = position;
      }
    }
  }
  if (!missingNode && missingEntry === undefined) {
    return undefined;
  }
  const { withDaemonRuntimePinMigration, readDaemonRuntimePin, commitDaemonRuntimePin } =
    await import("./runtime-pin-state.js");
  const { mergeGatewayServiceEnv } = await import("./service-env-merge.js");
  const scope = {
    kind: "gateway",
    env: { ...mergeGatewayServiceEnv(env, command), OPENCLAW_LAUNCHD_LABEL: label },
  } as const;
  const expected = await withDaemonRuntimePinMigration(scope.env, () =>
    readDaemonRuntimePin(scope, command),
  );
  const { pin } = expected;
  if (pin && missingNode) {
    return undefined;
  }

  const { resolveReplacementServiceNode } = await import("./runtime-paths.js");
  const replacement = missingNode ? await resolveReplacementServiceNode(env) : node;
  if (!replacement) {
    return undefined;
  }
  if (missingEntry !== undefined) {
    const { resolveOpenClawPackageRoot } = await import("../infra/openclaw-root.js");
    const { resolveGatewayInstallEntrypoint } = await import("./gateway-entrypoint.js");
    const root = await resolveOpenClawPackageRoot({ argv1: process.argv[1] });
    const next = root?.endsWith(`/${npmPackage}`) && (await resolveGatewayInstallEntrypoint(root));
    if (!next) {
      return undefined;
    }
    argv[missingEntry] = next;
  }
  argv[0] = replacement;
  return pin ? () => commitDaemonRuntimePin(scope, { expected, pin }, command) : undefined;
}

export async function rewriteLaunchAgentPlistForRestart({
  repairMissingNode,
  env,
  label,
  plistPath,
  stdout,
  warn,
}: {
  env: GatewayServiceEnv;
  label: string;
  plistPath: string;
  stdout?: NodeJS.WritableStream;
  warn?: (message: string) => void;
  repairMissingNode?: boolean;
}): Promise<boolean> {
  const existing = await readLaunchAgentProgramArgumentsFromFile(plistPath, {
    ...resolveLaunchAgentEnvironmentReadOptions(env, label),
    forRewrite: true,
  });
  if (!existing?.programArguments.length) {
    return false;
  }

  const rebindPin =
    repairMissingNode && !existing.program && !existing.environment?.OPENCLAW_WRAPPER
      ? await repairMissingLaunchAgentPaths(existing, env, label)
      : undefined;

  const publication = await captureLaunchAgentInstallFiles(env);
  const definitionTransaction = publication.hooks;
  const rewrite = async () => {
    const { logDir, stdoutPath } = resolveGatewaySupervisorLogPaths(env);
    await ensureSecureDirectory(logDir);

    const serviceDescription = resolveGatewayServiceDescription({
      env,
    });
    const canonicalEnvironment: GatewayServiceEnv = {
      ...existing.environment,
      OPENCLAW_SERVICE_VERSION: undefined,
    };
    if (
      !existing.program &&
      !existing.environment?.OPENCLAW_WRAPPER &&
      isGatewayServiceEnv(existing.environment ?? {})
    ) {
      Object.assign(canonicalEnvironment, await resolveMacosAppServiceEnv(env, existing));
    }
    const plist = await prepareLaunchAgentPlist({
      env,
      label,
      program: existing.program,
      plistPath,
      savedBunPlist:
        !existing.program &&
        isBunRuntime(existing.programArguments[0] ?? "") &&
        isGatewayServiceEnv(existing.environment ?? {})
          ? publication.originals.get(plistPath)?.snapshot?.contents
          : undefined,
      preservePolicy: existing.preservePolicy,
      programArguments: existing.programArguments,
      workingDirectory: existing.workingDirectory,
      description: serviceDescription,
      stdoutPath,
      environment: canonicalEnvironment,
      stdout,
      warn,
      definitionTransaction,
    });
    const previousPlist = await fs.readFile(plistPath, "utf8").catch(() => "");
    if (previousPlist === plist) {
      assertGatewayServiceUpdateCurrent();
      await fs.chmod(plistPath, LAUNCH_AGENT_PLIST_MODE).catch(() => undefined);
      return false;
    }
    await publishLaunchAgentPlist({ label, plistPath, contents: plist, definitionTransaction });
    return true;
  };
  return withGatewayServiceInstallationRecovery(rewrite, publication.restore, rebindPin);
}
