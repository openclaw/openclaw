import { createHash } from "node:crypto";
import { constants as fsConstants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { AgentHarnessRuntimeArtifactBinding } from "openclaw/plugin-sdk/agent-harness-runtime";
import { isPathInside, sha256File } from "openclaw/plugin-sdk/file-access-runtime";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import { canAccess } from "openclaw/plugin-sdk/path-existence-runtime";
import { resolveWindowsExecutablePath } from "openclaw/plugin-sdk/windows-spawn";
import type { CodexAppServerClient, CodexAppServerRuntimeIdentity } from "./client.js";
import type { CodexAppServerStartOptions } from "./config.js";
import { isCodexAppServerProxyLaunch } from "./launch-args.js";
import {
  resolveCodexNpmPayload,
  resolveManagedCodexPackageEntrypoint,
  resolvePackagedCodexNativeCommand,
} from "./managed-binary.js";
import {
  captureCodexConfiguredConnection,
  finalizeCodexConfiguredConnection,
  isCodexConfiguredConnectionArtifact,
  validateCodexConfiguredConnectionCapture,
  type CodexConfiguredConnectionCapture,
} from "./runtime-artifact-connection.js";
import type { CodexAppServerSpawnIdentity } from "./spawn-identity.js";
import {
  resolveCodexAppServerSpawnEnv,
  resolveCodexAppServerSpawnInvocation,
} from "./transport-stdio.js";

const ARTIFACT_ID_PREFIX = "codex-app-server:v1:";
const ARTIFACT_HASH_DOMAIN = "openclaw-codex-app-server-runtime-artifact-v1\0";
const MAX_ARTIFACT_ID_BYTES = 32 * 1024;
const MAX_ARTIFACT_PATH_BYTES = 4096;
const MAX_ARTIFACT_INVOCATION_PATHS = 8;
const MAX_ARTIFACT_DEPTH = 64;
const MAX_ARTIFACT_ENTRIES = 32_768;
const MAX_ARTIFACT_FILES = 8192;
const MAX_ARTIFACT_TOTAL_BYTES = 1024n * 1024n * 1024n;
const SAFE_NODE_OPTIONS_BOOLEAN_FLAGS = new Set([
  "--enable-network-family-autoselection",
  "--network-family-autoselection",
  "--no-deprecation",
  "--no-network-family-autoselection",
  "--no-warnings",
  "--pending-deprecation",
  "--throw-deprecation",
  "--trace-deprecation",
  "--trace-warnings",
  "--use-bundled-ca",
  "--use-env-proxy",
  "--use-openssl-ca",
  "--use-system-ca",
]);
const SAFE_NODE_OPTIONS_NUMERIC_FLAGS = new Set([
  "--max-old-space-size",
  "--max-semi-space-size",
  "--network-family-autoselection-attempt-timeout",
  "--stack-trace-limit",
]);
const SAFE_NODE_OPTIONS_DNS_RESULT_ORDERS = new Set(["ipv4first", "ipv6first", "verbatim"]);
const ARTIFACT_BINDINGS_SYMBOL = Symbol.for("openclaw.codexAppServerRuntimeArtifactBindings");

type CodexRuntimeFilesystemDescriptor = Readonly<{
  version: 1;
  commandPath: string;
  commandRealPath: string;
  invocationPaths: readonly string[];
  nativePath: string;
  packageRoot?: string;
  codeModeHostCandidatePath: string;
  codeModeHostPath?: string;
  argsFingerprint: string;
  commandSource?: CodexAppServerStartOptions["commandSource"];
  managedCommandOrder?: CodexAppServerStartOptions["managedCommandOrder"];
}>;

type CodexRuntimeArtifactDescriptor = CodexRuntimeFilesystemDescriptor &
  Readonly<{
    serverVersion: string;
    userAgentFingerprint?: string;
  }>;

export type CodexAppServerRuntimeArtifactCapture =
  | CodexConfiguredConnectionCapture
  | Readonly<{
      kind: "local-executable";
      descriptor: CodexRuntimeFilesystemDescriptor;
      contentFingerprint: string;
    }>;

type ArtifactHashBudget = {
  fileCount: number;
  totalBytes: bigint;
};

function getRuntimeArtifactBindings(): WeakMap<
  CodexAppServerClient,
  AgentHarnessRuntimeArtifactBinding
> {
  return resolveGlobalSingleton(
    ARTIFACT_BINDINGS_SYMBOL,
    () => new WeakMap<CodexAppServerClient, AgentHarnessRuntimeArtifactBinding>(),
  );
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) {
    return;
  }
  throw signal.reason instanceof Error
    ? signal.reason
    : new Error("Codex runtime artifact capture aborted");
}

function compareArtifactNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

const ARTIFACT_STAT_FIELDS = ["dev", "ino", "mode", "size", "mtimeNs", "ctimeNs"] as const;

function sameOpenedFile(left: BigIntStats, right: BigIntStats): boolean {
  return ARTIFACT_STAT_FIELDS.every((field) => left[field] === right[field]);
}

async function readRegularFileFingerprint(params: {
  filePath: string;
  budget: ArtifactHashBudget;
  signal?: AbortSignal;
}): Promise<Readonly<{ contentHash: string; mode: string; size: string }>> {
  throwIfAborted(params.signal);
  const lexical = await fs.lstat(params.filePath, { bigint: true });
  if (!lexical.isFile()) {
    throw new Error(`Codex runtime artifact contains a non-regular file: ${params.filePath}`);
  }
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await fs.open(params.filePath, flags);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) {
      throw new Error(`Codex runtime artifact contains a non-regular file: ${params.filePath}`);
    }
    if (params.budget.fileCount + 1 > MAX_ARTIFACT_FILES) {
      throw new Error("Codex runtime artifact exceeds the bounded file count");
    }
    if (params.budget.totalBytes + before.size > MAX_ARTIFACT_TOTAL_BYTES) {
      throw new Error("Codex runtime artifact exceeds the bounded content size");
    }
    const hash = await sha256File(handle, {
      maxBytes: Number(before.size),
      signal: params.signal,
    });
    const after = await handle.stat({ bigint: true });
    const current = await fs.stat(params.filePath, { bigint: true });
    if (
      BigInt(hash.bytes) !== before.size ||
      !sameOpenedFile(before, after) ||
      !sameOpenedFile(after, current)
    ) {
      throw new Error(`Codex runtime artifact changed while reading: ${params.filePath}`);
    }
    params.budget.fileCount += 1;
    params.budget.totalBytes += after.size;
    return {
      contentHash: hash.digest,
      mode: String(after.mode),
      size: String(after.size),
    };
  } finally {
    await handle.close();
  }
}

async function listPackageFiles(params: {
  rootPath: string;
  signal?: AbortSignal;
}): Promise<{ files: string[]; standaloneLink?: BigIntStats }> {
  const files: string[] = [];
  let standaloneLink: BigIntStats | undefined;
  let entryCount = 0;
  const visit = async (directory: string, depth: number): Promise<void> => {
    throwIfAborted(params.signal);
    if (depth > MAX_ARTIFACT_DEPTH) {
      throw new Error("Codex runtime artifact exceeds the bounded directory depth");
    }
    const entries = await fs.readdir(directory, { withFileTypes: true, encoding: "utf8" });
    for (const entry of entries.toSorted((left, right) =>
      compareArtifactNames(left.name, right.name),
    )) {
      throwIfAborted(params.signal);
      entryCount += 1;
      if (entryCount > MAX_ARTIFACT_ENTRIES) {
        throw new Error("Codex runtime artifact exceeds the bounded entry count");
      }
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(entryPath, depth + 1);
        continue;
      }
      if (entry.isSymbolicLink() && directory === params.rootPath && entry.name === "codex") {
        const before = await fs.lstat(entryPath, { bigint: true });
        const targetPath = path.join(params.rootPath, "bin", "codex");
        if (
          !before.isSymbolicLink() ||
          (await fs.readlink(entryPath)) !== "bin/codex" ||
          (await fs.realpath(entryPath)) !== targetPath ||
          !(await fs.lstat(targetPath)).isFile()
        ) {
          throw new Error(`Codex runtime artifact contains an unsupported entry: ${entryPath}`);
        }
        standaloneLink = await fs.lstat(entryPath, { bigint: true });
        if (!sameOpenedFile(before, standaloneLink)) {
          throw new Error(`Codex runtime artifact changed while reading: ${entryPath}`);
        }
        continue;
      }
      if (!entry.isFile()) {
        throw new Error(`Codex runtime artifact contains an unsupported entry: ${entryPath}`);
      }
      files.push(path.relative(params.rootPath, entryPath).split(path.sep).join("/"));
    }
  };
  await visit(params.rootPath, 0);
  return { files, standaloneLink };
}

function assertSafeNodeOptions(env: NodeJS.ProcessEnv): void {
  for (const [rawKey, value] of Object.entries(env)) {
    const key = rawKey.toUpperCase();
    if (key !== "NODE_OPTIONS" || !value?.trim()) {
      continue;
    }
    const result = attestNodeOptions(value);
    if (result.ok) {
      continue;
    }
    if (result.option) {
      throw new Error(`Codex runtime artifact cannot attest NODE_OPTIONS option ${result.option}`);
    }
    throw new Error("Codex runtime artifact cannot safely parse NODE_OPTIONS");
  }
}

type NodeOptionsAttestationResult =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; option?: string }>;

function parseNodeOptions(value: string): string[] | undefined {
  const tokens: string[] = [];
  let inQuotes = false;
  let startsNewToken = true;
  for (let index = 0; index < value.length; index += 1) {
    let character = value[index]!;
    if (character === "\\" && inQuotes) {
      index += 1;
      if (index >= value.length) {
        return undefined;
      }
      character = value[index]!;
    } else if (character === " " && !inQuotes) {
      startsNewToken = true;
      continue;
    } else if (character === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (startsNewToken) {
      tokens.push(character);
      startsNewToken = false;
    } else {
      tokens[tokens.length - 1] += character;
    }
  }
  return inQuotes ? undefined : tokens;
}

function normalizedNodeOptionName(token: string): string | undefined {
  const equalsIndex = token.indexOf("=");
  const rawName = equalsIndex === -1 ? token : token.slice(0, equalsIndex);
  const name = rawName.replaceAll("_", "-");
  return /^--[a-z][a-z0-9-]{0,63}$/u.test(name) ? name : undefined;
}

function attestNodeOptions(value: string): NodeOptionsAttestationResult {
  const tokens = parseNodeOptions(value);
  if (!tokens || tokens.length === 0) {
    return { ok: false };
  }
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const equalsIndex = token.indexOf("=");
    const flag = normalizedNodeOptionName(token);
    if (!flag) {
      return { ok: false };
    }
    const inlineValue = equalsIndex === -1 ? undefined : token.slice(equalsIndex + 1);
    if (SAFE_NODE_OPTIONS_BOOLEAN_FLAGS.has(flag)) {
      if (inlineValue === undefined) {
        continue;
      }
      return { ok: false, option: flag };
    }
    if (
      flag === "--disable-warning" &&
      inlineValue &&
      /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/u.test(inlineValue)
    ) {
      continue;
    }
    const dnsOrder = flag === "--dns-result-order";
    if (!dnsOrder && !SAFE_NODE_OPTIONS_NUMERIC_FLAGS.has(flag)) {
      return { ok: false, option: flag };
    }
    const argument = inlineValue ?? tokens[++index];
    if (
      !argument ||
      !(dnsOrder ? SAFE_NODE_OPTIONS_DNS_RESULT_ORDERS.has(argument) : /^\d+$/u.test(argument))
    ) {
      return { ok: false, option: flag };
    }
  }
  return { ok: true };
}

async function hashSelectedArtifactFiles(
  descriptor: CodexRuntimeFilesystemDescriptor,
  signal?: AbortSignal,
  pinned?: { files: Map<string, string>; packageRoot: string },
): Promise<string> {
  throwIfAborted(signal);
  if ((await fs.realpath(descriptor.commandPath)) !== descriptor.commandRealPath) {
    throw new Error("Codex runtime launcher selection changed");
  }
  const packageRoot = descriptor.packageRoot;
  const resolvedPackageRoot = await resolvePackageRoot(descriptor.nativePath);
  if (resolvedPackageRoot !== packageRoot) {
    throw new Error("Codex runtime package selection changed");
  }
  if (packageRoot && (await fs.realpath(packageRoot)) !== packageRoot) {
    throw new Error("Codex runtime package root changed");
  }
  const allFiles = [
    descriptor.commandRealPath,
    ...descriptor.invocationPaths,
    ...(pinned?.files.keys() ?? []),
    descriptor.nativePath,
    ...(descriptor.codeModeHostPath ? [descriptor.codeModeHostPath] : []),
  ];
  for (const filePath of allFiles) {
    if ((await fs.realpath(filePath)) !== filePath) {
      throw new Error(`Codex runtime artifact file selection changed: ${filePath}`);
    }
  }
  if (descriptor.codeModeHostPath) {
    if ((await fs.realpath(descriptor.codeModeHostCandidatePath)) !== descriptor.codeModeHostPath) {
      throw new Error("Codex code-mode host selection changed");
    }
  } else {
    try {
      await fs.lstat(descriptor.codeModeHostCandidatePath);
      throw new Error("Codex code-mode host selection changed");
    } catch (error) {
      if (!isMissingPathError(error)) {
        throw error;
      }
    }
  }
  const externalFiles = [...new Set(allFiles)]
    .filter((filePath) => !packageRoot || !isPathInside(packageRoot, filePath))
    .toSorted(compareArtifactNames);
  const budget: ArtifactHashBudget = { fileCount: 0, totalBytes: 0n };
  const referenceBudget: ArtifactHashBudget = { fileCount: 0, totalBytes: 0n };
  const readFile = async (filePath: string, reference?: string) => {
    const file = await readRegularFileFingerprint({ filePath, budget, signal });
    if (
      reference &&
      reference !== filePath &&
      (await readRegularFileFingerprint({ filePath: reference, budget: referenceBudget, signal }))
        .contentHash !== file.contentHash
    ) {
      throw new Error("Codex runtime does not match its pinned package");
    }
    return file;
  };
  const hash = createHash("sha256");
  hash.update("codex-runtime-files-v1\0");
  for (const filePath of externalFiles) {
    const file = await readFile(filePath, pinned?.files.get(filePath));
    hash.update(JSON.stringify(["file", filePath, file.mode, file.size, file.contentHash]));
    hash.update("\n");
  }
  if (packageRoot) {
    const beforeFiles = await listPackageFiles({ rootPath: packageRoot, signal });
    if (pinned && pinned.packageRoot !== packageRoot) {
      const reference = await listPackageFiles({ rootPath: pinned.packageRoot, signal });
      if (
        reference.files.length !== beforeFiles.files.length ||
        reference.files.some((file, i) => file !== beforeFiles.files[i]) ||
        Boolean(reference.standaloneLink) !== Boolean(beforeFiles.standaloneLink)
      ) {
        throw new Error("Codex runtime package differs from its pinned file list");
      }
    }
    if (beforeFiles.standaloneLink) {
      hash.update(JSON.stringify(["package-symlink", "codex", "bin/codex"]));
      hash.update("\n");
    }
    for (const relativePath of beforeFiles.files) {
      const filePath = path.join(packageRoot, ...relativePath.split("/"));
      const file = await readFile(filePath, pinned && path.join(pinned.packageRoot, relativePath));
      hash.update(
        JSON.stringify(["package", relativePath, file.mode, file.size, file.contentHash]),
      );
      hash.update("\n");
    }
    const afterFiles = await listPackageFiles({ rootPath: packageRoot, signal });
    if (
      beforeFiles.files.length !== afterFiles.files.length ||
      beforeFiles.files.some((filePath, index) => filePath !== afterFiles.files[index]) ||
      (beforeFiles.standaloneLink && afterFiles.standaloneLink
        ? !sameOpenedFile(beforeFiles.standaloneLink, afterFiles.standaloneLink)
        : beforeFiles.standaloneLink !== afterFiles.standaloneLink)
    ) {
      throw new Error("Codex runtime package changed while reading");
    }
  }
  if (budget.fileCount === 0) {
    throw new Error("Codex runtime artifact contains no regular files");
  }
  return hash.digest("hex");
}

async function resolveCommandPath(
  command: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<string> {
  let candidate: string | undefined;
  if (process.platform === "win32") {
    candidate = resolveWindowsExecutablePath(command, env);
  } else if (path.isAbsolute(command) || command.includes("/") || command.includes("\\")) {
    candidate = path.resolve(cwd, command);
  } else {
    const pathValue = env.PATH;
    if (pathValue === undefined) {
      throw new Error("Codex runtime PATH is unavailable for a bare launcher");
    }
    for (const entry of pathValue.split(path.delimiter)) {
      const entryPath =
        entry === "" ? cwd : path.isAbsolute(entry) ? entry : path.resolve(cwd, entry);
      const possible = path.join(entryPath, command);
      if (await canAccess(possible, fsConstants.X_OK)) {
        candidate = possible;
        break;
      }
    }
  }
  if (!candidate) {
    throw new Error(`Codex runtime launcher is unavailable: ${command}`);
  }
  const absolute = path.resolve(candidate);
  const stat = await fs.stat(absolute);
  if (!stat.isFile()) {
    throw new Error(`Codex runtime launcher is not a regular file: ${absolute}`);
  }
  return absolute;
}

async function readShebang(filePath: string): Promise<string[] | undefined> {
  const handle = await fs.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const firstLine = buffer.subarray(0, bytesRead).toString("utf8").split(/\r?\n/u, 1)[0] ?? "";
    if (!firstLine.startsWith("#!")) {
      return undefined;
    }
    const tokens = firstLine.slice(2).trim().split(/\s+/u).filter(Boolean);
    if (tokens.length === 0) {
      throw new Error("Codex runtime launcher has an invalid shebang");
    }
    return tokens;
  } finally {
    await handle.close();
  }
}

async function resolvePosixInvocationPaths(params: {
  commandRealPath: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  nativeCommand?: string;
}): Promise<string[]> {
  const paths = [params.commandRealPath];
  const shebang = await readShebang(params.commandRealPath);
  if (!shebang) {
    return paths;
  }
  if (!params.nativeCommand) {
    throw new Error(
      "Codex runtime cannot attest a custom script launcher without its native target",
    );
  }
  const interpreter = await resolveCommandPath(shebang[0]!, params.env, params.cwd);
  paths.push(await fs.realpath(interpreter));
  if (path.basename(interpreter) !== "env") {
    if (shebang.length !== 1) {
      throw new Error("Codex runtime launcher uses unsupported interpreter arguments");
    }
    return paths;
  }
  const envArgs = shebang.slice(1);
  const commandIndex = envArgs[0] === "-S" ? 1 : 0;
  const target = envArgs[commandIndex];
  if (!target || target.startsWith("-") || envArgs.length !== commandIndex + 1) {
    throw new Error("Codex runtime launcher uses unsupported env arguments");
  }
  const targetPath = await resolveCommandPath(target, params.env, params.cwd);
  paths.push(await fs.realpath(targetPath));
  return paths;
}

async function resolvePackageRoot(nativePath: string): Promise<string | undefined> {
  const binDir = path.dirname(nativePath);
  if (path.basename(binDir) !== "bin") {
    return undefined;
  }
  const candidate = path.dirname(binDir);
  const metadataPath = path.join(candidate, "codex-package.json");
  try {
    const metadata = await fs.lstat(metadataPath);
    if (!metadata.isFile()) {
      return undefined;
    }
    const root = await fs.realpath(candidate);
    return isPathInside(root, nativePath) ? root : undefined;
  } catch {
    return undefined;
  }
}

async function resolveOptionalRegularFile(filePath: string): Promise<string | undefined> {
  try {
    const canonical = await fs.realpath(filePath);
    const stat = await fs.stat(canonical);
    return stat.isFile() ? canonical : undefined;
  } catch {
    return undefined;
  }
}

function isMissingPathError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function captureFilesystemDescriptor(
  params: {
    startOptions: CodexAppServerStartOptions;
    spawnIdentity: Readonly<CodexAppServerSpawnIdentity>;
    signal?: AbortSignal;
  },
  pinnedStartup = false,
) {
  throwIfAborted(params.signal);
  if (params.startOptions.transport !== "stdio") {
    throw new Error(
      "Verified Codex inference requires a local stdio runtime artifact; WebSocket attestation is unsupported",
    );
  }
  if (isCodexAppServerProxyLaunch(params.startOptions.args)) {
    throw new Error(
      "Verified Codex inference requires a local runtime artifact; app-server proxy attestation is unsupported",
    );
  }
  const env = resolveCodexAppServerSpawnEnv(params.startOptions);
  if (!pinnedStartup) {
    assertSafeNodeOptions(env);
  }
  const invocation = resolveCodexAppServerSpawnInvocation(params.startOptions, env);
  const spawnCwd = path.resolve(params.startOptions.cwd ?? process.cwd());
  const commandPath = await resolveCommandPath(params.startOptions.command, env, spawnCwd);
  const commandRealPath = await fs.realpath(commandPath);
  const nativeOnly =
    pinnedStartup &&
    invocation.resolution === "direct" &&
    path.basename(path.dirname(commandRealPath)) === "bin" &&
    !(await readShebang(commandRealPath));
  if (pinnedStartup && !nativeOnly) {
    assertSafeNodeOptions(env);
  }
  const entrypoint =
    invocation.resolution === "node-entrypoint"
      ? await fs.realpath(path.resolve(spawnCwd, invocation.argv[0]!))
      : commandRealPath;
  const payload = pinnedStartup && !nativeOnly ? resolveCodexNpmPayload(entrypoint) : undefined;
  let nativeCommand = params.spawnIdentity.nativeCommand;
  let invocationPaths: string[];
  if (process.platform === "win32" || invocation.resolution === "node-entrypoint") {
    if (invocation.resolution === "node-entrypoint") {
      nativeCommand ??= pinnedStartup
        ? payload?.native
        : resolvePackagedCodexNativeCommand(entrypoint);
    }
    if (invocation.resolution === "node-entrypoint" && !nativeCommand) {
      throw new Error(
        "Codex runtime cannot attest a custom Node launcher without its native target",
      );
    }
    const invocationCandidates = [
      commandRealPath,
      invocation.command,
      ...(invocation.resolution === "node-entrypoint" ? [entrypoint] : []),
    ];
    invocationPaths = [];
    for (const candidate of invocationCandidates) {
      const resolved = await resolveCommandPath(candidate, env, spawnCwd);
      invocationPaths.push(await fs.realpath(resolved));
    }
  } else {
    nativeCommand ??= pinnedStartup
      ? payload?.native
      : resolvePackagedCodexNativeCommand(commandRealPath);
    invocationPaths = await resolvePosixInvocationPaths({
      commandRealPath,
      env,
      cwd: spawnCwd,
      nativeCommand,
    });
  }
  invocationPaths = [...new Set(invocationPaths)].toSorted(compareArtifactNames);
  if (invocationPaths.length > MAX_ARTIFACT_INVOCATION_PATHS) {
    throw new Error("Codex runtime launcher exceeds the bounded invocation file count");
  }
  const nativePath = await fs.realpath(
    await resolveCommandPath(nativeCommand ?? invocation.command, env, spawnCwd),
  );
  const packageRoot = await resolvePackageRoot(nativePath);
  const codeModeHostCandidatePath = path.join(
    path.dirname(nativePath),
    process.platform === "win32" ? "codex-code-mode-host.exe" : "codex-code-mode-host",
  );
  const codeModeHostPath = await resolveOptionalRegularFile(codeModeHostCandidatePath);
  const descriptor: CodexRuntimeFilesystemDescriptor = {
    version: 1,
    commandPath,
    commandRealPath,
    invocationPaths,
    nativePath,
    argsFingerprint: params.spawnIdentity.argsFingerprint,
    ...(packageRoot ? { packageRoot } : {}),
    codeModeHostCandidatePath,
    ...(codeModeHostPath ? { codeModeHostPath } : {}),
    ...(params.spawnIdentity.commandSource
      ? { commandSource: params.spawnIdentity.commandSource }
      : {}),
    ...(params.spawnIdentity.managedCommandOrder
      ? { managedCommandOrder: params.spawnIdentity.managedCommandOrder }
      : {}),
  };
  validateFilesystemDescriptorShape(descriptor);
  return { descriptor, env, invocation, entrypoint, nativeOnly, payload, spawnCwd };
}

function isBoundedPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    Buffer.byteLength(value, "utf8") <= MAX_ARTIFACT_PATH_BYTES &&
    path.isAbsolute(value)
  );
}

function validateFilesystemDescriptorShape(descriptor: CodexRuntimeFilesystemDescriptor): void {
  if (
    descriptor.version !== 1 ||
    !isBoundedPath(descriptor.commandPath) ||
    !isBoundedPath(descriptor.commandRealPath) ||
    !isBoundedPath(descriptor.nativePath) ||
    !isBoundedPath(descriptor.codeModeHostCandidatePath) ||
    !Array.isArray(descriptor.invocationPaths) ||
    descriptor.invocationPaths.length === 0 ||
    descriptor.invocationPaths.length > MAX_ARTIFACT_INVOCATION_PATHS ||
    descriptor.invocationPaths.some((entry) => !isBoundedPath(entry)) ||
    !descriptor.invocationPaths.includes(descriptor.commandRealPath) ||
    !/^[a-f0-9]{64}$/u.test(descriptor.argsFingerprint)
  ) {
    throw new Error("Invalid Codex runtime artifact descriptor");
  }
  if (
    descriptor.packageRoot &&
    (!isBoundedPath(descriptor.packageRoot) ||
      path.dirname(path.dirname(descriptor.nativePath)) !== descriptor.packageRoot ||
      path.basename(path.dirname(descriptor.nativePath)) !== "bin")
  ) {
    throw new Error("Invalid Codex runtime package descriptor");
  }
  if (descriptor.codeModeHostPath && !isBoundedPath(descriptor.codeModeHostPath)) {
    throw new Error("Invalid Codex code-mode host artifact descriptor");
  }
  if (
    descriptor.commandSource !== undefined &&
    !["managed", "resolved-managed", "config", "env"].includes(descriptor.commandSource)
  ) {
    throw new Error("Invalid Codex runtime command source");
  }
  if (
    descriptor.managedCommandOrder !== undefined &&
    !["package-first", "package-only", "desktop-first"].includes(descriptor.managedCommandOrder)
  ) {
    throw new Error("Invalid Codex managed command order");
  }
  if (
    descriptor.managedCommandOrder !== undefined &&
    descriptor.commandSource !== "resolved-managed"
  ) {
    throw new Error("Invalid Codex managed runtime descriptor");
  }
  const canonicalInvocationPaths = [...new Set(descriptor.invocationPaths)].toSorted(
    compareArtifactNames,
  );
  if (
    canonicalInvocationPaths.length !== descriptor.invocationPaths.length ||
    canonicalInvocationPaths.some((entry, index) => entry !== descriptor.invocationPaths[index])
  ) {
    throw new Error("Invalid Codex runtime invocation descriptor");
  }
}

function validateArtifactDescriptorShape(descriptor: CodexRuntimeArtifactDescriptor): void {
  validateFilesystemDescriptorShape(descriptor);
  if (
    typeof descriptor.serverVersion !== "string" ||
    descriptor.serverVersion.length === 0 ||
    descriptor.serverVersion.length > 128 ||
    descriptor.serverVersion !== descriptor.serverVersion.trim()
  ) {
    throw new Error("Invalid Codex runtime server version");
  }
  if (
    descriptor.userAgentFingerprint !== undefined &&
    !/^[a-f0-9]{64}$/u.test(descriptor.userAgentFingerprint)
  ) {
    throw new Error("Invalid Codex runtime user-agent fingerprint");
  }
}

function encodeArtifactId(descriptor: CodexRuntimeArtifactDescriptor): string {
  return `${ARTIFACT_ID_PREFIX}${Buffer.from(JSON.stringify(descriptor), "utf8").toString("base64url")}`;
}

function decodeArtifactId(id: string): CodexRuntimeArtifactDescriptor {
  if (!id.startsWith(ARTIFACT_ID_PREFIX) || Buffer.byteLength(id, "utf8") > MAX_ARTIFACT_ID_BYTES) {
    throw new Error("Invalid Codex runtime artifact id");
  }
  const encoded = id.slice(ARTIFACT_ID_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/u.test(encoded)) {
    throw new Error("Invalid Codex runtime artifact encoding");
  }
  const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid Codex runtime artifact descriptor");
  }
  const descriptor = parsed as CodexRuntimeArtifactDescriptor;
  const allowedKeys = new Set([
    "version",
    "commandPath",
    "commandRealPath",
    "invocationPaths",
    "nativePath",
    "packageRoot",
    "codeModeHostCandidatePath",
    "codeModeHostPath",
    "argsFingerprint",
    "commandSource",
    "managedCommandOrder",
    "serverVersion",
    "userAgentFingerprint",
  ]);
  if (Object.keys(descriptor).some((key) => !allowedKeys.has(key))) {
    throw new Error("Invalid Codex runtime artifact descriptor fields");
  }
  validateArtifactDescriptorShape(descriptor);
  if (encodeArtifactId(descriptor) !== id) {
    throw new Error("Invalid noncanonical Codex runtime artifact id");
  }
  return descriptor;
}

function fingerprintBinding(
  descriptor: CodexRuntimeArtifactDescriptor,
  contentFingerprint: string,
): string {
  return createHash("sha256")
    .update(ARTIFACT_HASH_DOMAIN)
    .update(JSON.stringify(descriptor))
    .update("\0")
    .update(contentFingerprint)
    .digest("hex");
}

export async function captureCodexAppServerRuntimeArtifactBeforeStart(params: {
  startOptions: CodexAppServerStartOptions;
  spawnIdentity: Readonly<CodexAppServerSpawnIdentity>;
  signal?: AbortSignal;
}): Promise<CodexAppServerRuntimeArtifactCapture> {
  throwIfAborted(params.signal);
  if (params.startOptions.transport !== "stdio") {
    return captureCodexConfiguredConnection(params.startOptions);
  }
  const { descriptor } = await captureFilesystemDescriptor(params);
  const contentFingerprint = await hashSelectedArtifactFiles(descriptor, params.signal);
  return { kind: "local-executable", descriptor, contentFingerprint };
}

export async function capturePinnedCodexLauncherForStartup(
  params: Parameters<typeof captureCodexAppServerRuntimeArtifactBeforeStart>[0],
) {
  const capture = async () => {
    const registered = resolveManagedCodexPackageEntrypoint();
    const reference = registered && resolveCodexNpmPayload(registered);
    if (!registered || !reference) {
      return undefined;
    }
    const { descriptor, env, invocation, entrypoint, nativeOnly, payload, spawnCwd } =
      await captureFilesystemDescriptor(params, true);
    const root = descriptor.packageRoot;
    const pinnedRoot = await fs.realpath(reference.root);
    if (
      !root ||
      path.relative(root, descriptor.nativePath) !==
        path.relative(reference.root, reference.native) ||
      path.basename(root) !== path.basename(pinnedRoot)
    ) {
      return undefined;
    }
    const files = new Map<string, string>();
    if (nativeOnly) {
      if (
        (process.platform === "win32" && !path.isAbsolute(invocation.command)) ||
        descriptor.commandRealPath !== descriptor.nativePath ||
        descriptor.invocationPaths.length !== 1
      ) {
        return undefined;
      }
      files.set(path.resolve(root, "../..", "package.json"), reference.manifest);
    } else {
      if (
        !payload ||
        (await fs.realpath(payload.root)) !== root ||
        (await fs.realpath(payload.native)) !== descriptor.nativePath
      ) {
        return undefined;
      }
      const interpreter = await fs.realpath(process.execPath);
      const trusted = new Set([entrypoint, interpreter]);
      if (invocation.resolution === "node-entrypoint") {
        if ((await fs.realpath(invocation.command)) !== interpreter) {
          return undefined;
        }
        trusted.add(descriptor.commandRealPath);
      } else if (invocation.resolution === "direct" && process.platform !== "win32") {
        trusted.add(await fs.realpath("/usr/bin/env"));
      } else {
        return undefined;
      }
      if (
        !descriptor.invocationPaths.includes(interpreter) ||
        !descriptor.invocationPaths.every((file) => trusted.has(file))
      ) {
        return undefined;
      }
      files.set(entrypoint, registered);
      files.set(
        path.resolve(entrypoint, "../..", "package.json"),
        path.resolve(registered, "../..", "package.json"),
      );
      files.set(payload.manifest, reference.manifest);
    }
    const fingerprint = await hashSelectedArtifactFiles(descriptor, params.signal, {
      files,
      packageRoot: pinnedRoot,
    });
    return createHash("sha256")
      .update(
        JSON.stringify([
          registered,
          reference,
          pinnedRoot,
          descriptor,
          spawnCwd,
          invocation,
          env,
          [...files],
          fingerprint,
        ]),
      )
      .digest("hex");
  };
  try {
    const before = await capture();
    if (!before) {
      return undefined;
    }
    return async (runtimeIdentity: CodexAppServerRuntimeIdentity | undefined) => {
      try {
        return Boolean(runtimeIdentity?.serverVersion?.trim()) && (await capture()) === before;
      } catch {
        throwIfAborted(params.signal);
        return false;
      }
    };
  } catch {
    throwIfAborted(params.signal);
    return undefined;
  }
}

export async function finalizeCodexAppServerRuntimeArtifact(params: {
  before: CodexAppServerRuntimeArtifactCapture;
  startOptions: CodexAppServerStartOptions;
  spawnIdentity: Readonly<CodexAppServerSpawnIdentity>;
  runtimeIdentity: CodexAppServerRuntimeIdentity | undefined;
  signal?: AbortSignal;
}): Promise<AgentHarnessRuntimeArtifactBinding> {
  throwIfAborted(params.signal);
  if (params.before.kind === "configured-connection") {
    return finalizeCodexConfiguredConnection({ ...params, before: params.before });
  }
  const { descriptor: afterDescriptor } = await captureFilesystemDescriptor(params);
  const afterContentFingerprint = await hashSelectedArtifactFiles(afterDescriptor, params.signal);
  if (
    JSON.stringify(afterDescriptor) !== JSON.stringify(params.before.descriptor) ||
    afterContentFingerprint !== params.before.contentFingerprint
  ) {
    throw new Error("Codex app-server runtime artifact changed during startup");
  }
  const serverVersion = params.runtimeIdentity?.serverVersion?.trim();
  if (!serverVersion) {
    throw new Error("Codex app-server did not report an initialized runtime identity");
  }
  const userAgent = params.runtimeIdentity?.userAgent;
  const descriptor: CodexRuntimeArtifactDescriptor = {
    ...afterDescriptor,
    serverVersion,
    ...(userAgent
      ? { userAgentFingerprint: createHash("sha256").update(userAgent).digest("hex") }
      : {}),
  };
  validateArtifactDescriptorShape(descriptor);
  return Object.freeze({
    id: encodeArtifactId(descriptor),
    fingerprint: fingerprintBinding(descriptor, afterContentFingerprint),
  });
}

export function validateCodexAppServerRuntimeArtifactCapture(
  binding: AgentHarnessRuntimeArtifactBinding,
  capture: CodexAppServerRuntimeArtifactCapture,
): boolean {
  if (capture.kind === "configured-connection") {
    return validateCodexConfiguredConnectionCapture(binding, capture);
  }
  try {
    const expectedDescriptor = decodeArtifactId(binding.id);
    const {
      serverVersion: _serverVersion,
      userAgentFingerprint: _userAgentFingerprint,
      ...expectedFilesystemDescriptor
    } = expectedDescriptor;
    return (
      JSON.stringify(expectedFilesystemDescriptor) === JSON.stringify(capture.descriptor) &&
      binding.fingerprint === fingerprintBinding(expectedDescriptor, capture.contentFingerprint)
    );
  } catch {
    return false;
  }
}

export function bindCodexAppServerRuntimeArtifact(
  client: CodexAppServerClient,
  binding: AgentHarnessRuntimeArtifactBinding,
): void {
  const bindings = getRuntimeArtifactBindings();
  const existing = bindings.get(client);
  if (existing && (existing.id !== binding.id || existing.fingerprint !== binding.fingerprint)) {
    throw new Error("Codex app-server client already has a different runtime artifact");
  }
  bindings.set(client, Object.freeze({ ...binding }));
}

export function readCodexAppServerClientRuntimeArtifact(
  client: CodexAppServerClient,
): AgentHarnessRuntimeArtifactBinding | undefined {
  return getRuntimeArtifactBindings().get(client);
}

export async function validateCodexAppServerRuntimeArtifact(
  binding: AgentHarnessRuntimeArtifactBinding,
  signal?: AbortSignal,
  startOptions?: CodexAppServerStartOptions,
): Promise<boolean> {
  try {
    throwIfAborted(signal);
    if (isCodexConfiguredConnectionArtifact(binding.id)) {
      return Boolean(
        startOptions &&
        validateCodexConfiguredConnectionCapture(
          binding,
          captureCodexConfiguredConnection(startOptions),
        ),
      );
    }
    const descriptor = decodeArtifactId(binding.id);
    const contentFingerprint = await hashSelectedArtifactFiles(descriptor, signal);
    return binding.fingerprint === fingerprintBinding(descriptor, contentFingerprint);
  } catch {
    return false;
  }
}
