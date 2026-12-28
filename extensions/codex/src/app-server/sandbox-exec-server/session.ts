import { randomUUID } from "node:crypto";
import { posix as pathPosix } from "node:path";
import { pathToFileURL } from "node:url";
import type { SandboxFsStat } from "openclaw/plugin-sdk/sandbox";
import type { CodexNativeProcessClient } from "../native-process-authority.js";
import type { JsonValue, JsonObject } from "../protocol.js";
import { sandboxExecServerRegistry } from "../sandbox-exec-server-registry.js";
import {
  assertDirectoryReadAccess,
  assertNoReadOnlyDescendant,
  assertResolvedFsSandboxAccess,
  joinSandboxChildPath,
  normalizeSandboxAbsolutePath,
  pathContains,
  resolveFsSandboxPolicy,
} from "./fs-policy.js";
import { httpRequest } from "./http.js";
import {
  JSON_RPC_METHOD_NOT_FOUND,
  JsonRpcProtocolError,
  sendError,
  sendResult,
  JSON_RPC_NOT_FOUND,
  requireNumber,
  requireObject,
  requireString,
} from "./json-rpc.js";
import { resolveExecServerPath } from "./path-uri.js";
import {
  readProcess,
  signalProcess,
  startProcess,
  terminateProcess,
  writeProcess,
} from "./processes.js";
import type {
  CodexSandboxExecMessageTransport,
  CodexSandboxExecSessionNotifications,
  JsonRpcRequest,
  ManagedProcess,
  OpenClawExecServer,
  DirectoryEntry,
  ResolvedFsSandboxPolicy,
} from "./types.js";

const CODEX_SANDBOX_EXEC_SERVER_MAX_READ_FILE_BYTES = 512 * 1024 * 1024;
const CODEX_SANDBOX_EXEC_SERVER_MAX_OPEN_FILE_READS = 128;
const CODEX_SANDBOX_EXEC_SERVER_MAX_BUFFERED_FILE_READ_BYTES = 64 * 1024 * 1024;
const CODEX_SANDBOX_EXEC_SERVER_MAX_READ_BLOCK_BYTES = 1024 * 1024;
const CODEX_SANDBOX_EXEC_SERVER_MAX_FILE_READ_HANDLE_ID_BYTES = 32;

type CodexSandboxFileReadHandle = {
  abortController: AbortController;
  closeRequested: boolean;
  reservedBytes: number;
  data?: Buffer;
};

type CodexSandboxFileReadHandles = Map<string, CodexSandboxFileReadHandle> & {
  closed?: boolean;
};

function requireFileReadHandleId(value: unknown): string {
  const handleId = requireString(value, "handleId");
  if (
    Buffer.byteLength(handleId, "utf8") > CODEX_SANDBOX_EXEC_SERVER_MAX_FILE_READ_HANDLE_ID_BYTES
  ) {
    throw new JsonRpcProtocolError(
      -32600,
      `file read handle ID must not exceed ${CODEX_SANDBOX_EXEC_SERVER_MAX_FILE_READ_HANDLE_ID_BYTES} bytes`,
    );
  }
  return handleId;
}

function decodeFileData(value: unknown): Buffer {
  if (typeof value !== "string") {
    throw new Error("dataBase64 must be a string.");
  }
  return Buffer.from(value, "base64");
}

async function authorizePhysicalReadPath(
  fsBridge: OpenClawExecServer["fsBridge"],
  policy: ResolvedFsSandboxPolicy | undefined,
  filePath: string,
  signal?: AbortSignal,
): Promise<{ expectedPolicyPath?: string }> {
  if (!policy || policy.unrestricted || !fsBridge.resolveReadPolicyPath) {
    return {};
  }
  const expectedPolicyPath = await fsBridge.resolveReadPolicyPath({ filePath, signal });
  assertResolvedFsSandboxAccess(policy, [{ path: expectedPolicyPath, access: "read" }]);
  return { expectedPolicyPath };
}

function directoryFailure(message: string, filePath: string): Error {
  if (message === "File tools cannot access an OpenClaw ID identity key.") {
    return new Error(
      "File tools cannot access an OpenClaw ID identity key. Choose a different path.",
    );
  }
  if (message === "Sandbox connection failed") {
    return new Error("Sandbox connection failed. Retry or ask the operator to check connectivity.");
  }
  if (message === "Input/output error") {
    return new Error(
      "Input/output error while resolving the directory. Retry or ask the operator to check sandbox storage.",
    );
  }
  if (message === "File name too long") {
    return new Error("File name too long. Shorten the requested directory path.");
  }
  if (message === "Cannot verify directory identity") {
    return new Error(
      `Cannot verify directory identity: ${filePath}. Choose another directory or ask the operator to check the mounts.`,
    );
  }
  if (message === "Invalid UTF-8 directory identity") {
    return new Error(
      `Invalid UTF-8 directory identity: ${filePath}. Choose a directory with a valid UTF-8 name.`,
    );
  }
  if (message.startsWith("Sandbox path is container-only:")) {
    return new Error(
      `Sandbox path is container-only: ${filePath}. Use exec to access this mount; file tools require a host-backed bind mount.`,
    );
  }
  const reason =
    [
      "Sandbox path escapes allowed mounts",
      "No such file or directory",
      "Not a directory",
      "Too many levels of symbolic links",
      "Permission denied",
      "Sandbox directory changed after authorization",
    ].find((label) => message.includes(label)) ?? "Sandbox path could not be resolved";
  return new Error(`${reason}; cannot list directories: ${filePath}`);
}

function directoryCommandFailure(error: unknown, filePath: string): Error {
  if (
    error instanceof Error &&
    "sandboxDaemonFailure" in error &&
    error.sandboxDaemonFailure === "SANDBOX_DOCKER_DAEMON"
  ) {
    return new Error(
      "Sandbox Docker daemon is unavailable or has changed. Ask the operator to restore the sandbox’s Docker daemon and retry.",
      { cause: error },
    );
  }
  if (error instanceof Error && "code" in error) {
    if (
      error.code === "INVALID_CONFIG" &&
      "engineId" in error &&
      (error.engineId === "docker" || error.engineId === "podman")
    ) {
      return new Error(
        `Sandbox container engine not found. Ask the operator to install ${error.engineId} and make it available on the Gateway PATH.`,
      );
    }
    if ("sandboxSetupFailure" in error && error.sandboxSetupFailure === "SANDBOX_UPLOAD_STORAGE") {
      return new Error(
        "OpenShell workspace staging ran out of temporary space. Ask the operator to free space in the Gateway temporary directory and retry.",
        { cause: error },
      );
    }
    if ("sandboxSetupFailure" in error && error.sandboxSetupFailure === "SANDBOX_TEMP_ACCESS") {
      return new Error(
        "OpenShell SSH setup cannot write temporary files. Ask the operator to check the Gateway service account’s write access to its temporary directory.",
        { cause: error },
      );
    }
    switch ("sshFailure" in error ? error.sshFailure : error.code) {
      case "SANDBOX_RUNTIME_REMOVING":
        return new Error(
          "Sandbox runtime was removed or is being removed. Retry after sandbox recreation completes.",
          { cause: error },
        );
      case "GATEWAY_STATE_OWNER_REQUIRED":
        return new Error(
          "Retry through the owning Gateway or ask the operator to resolve Gateway state ownership first.",
          { cause: error },
        );
      case "SANDBOX_SSH_TEMP_STORAGE":
        return new Error(
          "SSH setup ran out of temporary space. Ask the operator to free space in the Gateway temporary directory and retry.",
          { cause: error },
        );
      case "SANDBOX_SSH_TEMP_ACCESS":
        return new Error(
          "SSH setup cannot write temporary files. Ask the operator to check the Gateway service account’s write access to its temporary directory.",
          { cause: error },
        );
      case "SANDBOX_CONTAINER_ONLY":
        return directoryFailure("Sandbox path is container-only:", filePath);
      case "SANDBOX_OUTSIDE_ROOT":
        return new Error(
          "Path is outside the sandbox mounts. Choose a path under the sandbox root.",
          { cause: error },
        );
      case "SANDBOX_POLICY_STORAGE":
        return new Error(
          "OpenShell policy staging ran out of temporary space. Ask the operator to free space in the Gateway temporary directory and retry.",
          { cause: error },
        );
      case "SANDBOX_SETUP_STORAGE":
        return new Error(
          "OpenShell SSH setup ran out of temporary space. Ask the operator to free space in the Gateway temporary directory and retry.",
          { cause: error },
        );
      case "SANDBOX_SSH_CONFIG_PROVIDER":
        return new Error(
          "OpenShell SSH configuration lookup failed. Ask the operator to check provider access and availability, then retry.",
          { cause: error },
        );
      case "SANDBOX_SSH_CONFIG":
        return new Error(
          "Failed to parse SSH config output. Ask the operator to check the sandbox SSH Host entry.",
          { cause: error },
        );
      case "SANDBOX_LEGACY_RUNTIME_UNAVAILABLE":
        return new Error(
          "Registered legacy OpenShell sandbox is unavailable. Ask the operator to preserve remote work and run openclaw sandbox recreate --session <scope> to migrate this session.",
          { cause: error },
        );
      case "SANDBOX_CREATION_SOURCE_FILE":
        return new Error(
          "OpenShell creation source is not operator-owned or has unsafe file permissions. Use a private, single-link regular file owned by the operator or root and remove group and other write access.",
          { cause: error },
        );
      case "SANDBOX_CREATION_SOURCE_PARENT":
        return new Error(
          "OpenShell creation source has an unsafe parent directory. Check parent ownership and remove group and other write access or choose a trusted directory.",
          { cause: error },
        );
      case "SANDBOX_LOCAL_IMAGE_UNSUPPORTED":
        return new Error(
          "OpenShell no longer builds local Dockerfiles or directories. Build and tag the image with the gateway's container engine, then configure its image reference.",
          { cause: error },
        );
      case "SANDBOX_CREATION_SOURCE_UNREADABLE":
        return new Error(
          "OpenShell creation source is unreadable. Ask the operator to check the Gateway service account's read access to the configured policy or rootfs archive.",
          { cause: error },
        );
      case "SANDBOX_SSH_IDENTITY":
        return new Error(
          "Sandbox SSH identity could not be loaded. Ask the operator to check the configured key format.",
          { cause: error },
        );
      case "SANDBOX_SSH_AUTH":
        return new Error(
          "Sandbox SSH authentication failed. Ask the operator to check the SSH user and authorized key.",
          { cause: error },
        );
      case "SANDBOX_SSH_HOST_KEY":
        return new Error(
          "Sandbox SSH host verification failed. Ask the operator to verify the host fingerprint and trusted host keys.",
          { cause: error },
        );
      case "SANDBOX_SSH_CONNECTION":
        if ("sshConnectionReason" in error) {
          switch (error.sshConnectionReason) {
            case "dns":
              return new Error(
                "Sandbox SSH could not resolve the hostname. Check the configured host and DNS.",
                { cause: error },
              );
            case "refused":
              return new Error(
                "Sandbox SSH connection refused. Check the SSH service and configured port.",
                { cause: error },
              );
            case "timeout":
              return new Error(
                "Sandbox SSH connection timed out. Check host availability and firewall rules.",
                { cause: error },
              );
            case "routing":
              return new Error(
                "Sandbox SSH destination unreachable. Check network connectivity and routing.",
                { cause: error },
              );
          }
        }

        return new Error(
          "Sandbox connection failed. Retry or ask the operator to check connectivity.",
          { cause: error },
        );
      case "SANDBOX_OPENSHELL_WORKDIR":
        return new Error(
          "OpenShell working directory unavailable. Ask the operator to restore the Gateway workspace and check directory access.",
        );
      case "SANDBOX_OPENSHELL_LAUNCH":
        return new Error(
          "OpenShell CLI could not start. Ask the operator to check the Gateway command path and execution permissions.",
        );
      case "SANDBOX_SSH_LAUNCH":
        return new Error(
          "Local SSH client could not start. Ask the operator to check the Gateway SSH client and command path.",
        );
      case "SANDBOX_OPENSHELL_CLI_MISSING":
        return new Error(
          "OpenShell CLI not found. Ask the operator to install it or correct the Gateway command path.",
        );
      case "SANDBOX_PROVIDER_LOOKUP":
        return new Error(
          "OpenShell sandbox lookup failed. Ask the operator to check provider availability and access, then retry.",
          { cause: error },
        );
      case "SANDBOX_PROVIDER_CREATE":
        return new Error(
          "OpenShell sandbox creation failed. Ask the operator to check the configured image and provider access, then retry.",
          { cause: error },
        );
      case "SANDBOX_ROOTFS_MISSING":
        return new Error(
          "OpenShell rootfs archive not found. Ask the operator to restore the archive or correct its configured location.",
          { cause: error },
        );
      case "SANDBOX_CREATION_POLICY_MISSING":
        return new Error(
          "OpenShell creation policy file not found. Ask the operator to restore the policy file or configure its correct trusted path.",
          { cause: error },
        );
      case "SANDBOX_UNTRUSTED_CREATION_SOURCE":
        return new Error(
          "OpenShell creation source is not operator-owned. Ask the operator to move it outside agent workspaces and configure its trusted path.",
          { cause: error },
        );
      case "SANDBOX_UNVERIFIED_RUNTIME":
        return new Error(
          "OpenShell sandbox creation source could not be verified. Files were preserved. Ask the operator to export and verify a backup of remote work, stop the OpenClaw Gateway, wait for state ownership to release, then run openclaw sandbox recreate --session <scope> offline with the original OpenShell gateway and workspace selected.",
          { cause: error },
        );
      case "SANDBOX_WORKSPACE_ROOT_SYMLINK":
        return new Error(
          "The workspace root is a symlink. Ask the operator to check the workspace mount.",
          { cause: error },
        );
      case "SANDBOX_WORKSPACE_COMPONENT":
        return new Error(
          "A non-directory blocks the materialized skills directory. Ask the operator to check the skills mount.",
          { cause: error },
        );
      case "SANDBOX_WORKSPACE_SYMLINK":
        return new Error(
          "A symlink blocks the materialized skills directory. Ask the operator to check the workspace mounts.",
          { cause: error },
        );
      case "SANDBOX_WORKSPACE_PREPARATION":
        return new Error(
          "Sandbox workspace preparation failed. Retry or ask the operator to check workspace publication.",
          { cause: error },
        );
      case "SANDBOX_GUEST_COMMAND":
        return new Error(
          "Sandbox guest command failed. Retry or ask the operator to check the sandbox runtime.",
          { cause: error },
        );
      case "SANDBOX_BACKEND_SETUP":
        return new Error(
          "Sandbox backend setup failed. Retry or ask the operator to check the sandbox and SSH configuration.",
          { cause: error },
        );
    }
  }
  return directoryFailure(error instanceof Error ? error.message : "", filePath);
}

async function authorizeDirectoryReadPath(
  fsBridge: OpenClawExecServer["fsBridge"],
  policy: ResolvedFsSandboxPolicy | undefined,
  filePath: string,
  signal?: AbortSignal,
): Promise<{ pinnedPath?: string } | null> {
  if (!policy || policy.unrestricted || !fsBridge.resolveDirectoryReadPolicyPath) {
    return {};
  }
  let target;
  try {
    target = await fsBridge.resolveDirectoryReadPolicyPath({
      filePath,
      signal,
    });
  } catch (error) {
    signal?.throwIfAborted();
    throw directoryCommandFailure(error, filePath);
  }
  if (target === null) {
    return null;
  }
  const { policyPath, pinnedPath } =
    typeof target === "string" ? { policyPath: target, pinnedPath: target } : target;
  try {
    const extra = typeof target === "string" ? [] : (target.additionalPolicyPaths ?? []);
    // Prefer the physical spelling only when the bridge also exposes it as a policy path.
    const required = extra.includes(pinnedPath) ? pinnedPath : policyPath;
    // Carry an explicit trailing slash only across the same admitted path.
    const requested = normalizeSandboxAbsolutePath(filePath, "directory path");
    assertDirectoryReadAccess(policy, requested === required + "/" ? requested : required);
    const identities = new Set([policyPath, pinnedPath, ...extra]);
    identities.delete(required);
    for (const alias of identities) {
      assertDirectoryReadAccess(policy, alias, true);
    }
  } catch {
    throw new Error(`Codex fs sandbox denied read access to ${filePath}`);
  }
  return { pinnedPath };
}

function parseDirectoryListing(stdout: Buffer): DirectoryEntry[] {
  return stdout
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map((entry) => ({
      fileName: entry.slice(1),
      isDirectory: entry[0] === "d",
      isFile: entry[0] === "f",
    }));
}

const SANDBOX_FIND_DIRECTORY_SCRIPT =
  'find "$1" -mindepth 1 -maxdepth 1 -exec sh -c \'for path do name=${path##*/}; if [ -L "$path" ]; then kind=o; elif [ -d "$path" ]; then kind=d; elif [ -f "$path" ]; then kind=f; else kind=o; fi; printf "%s%s\\000" "$kind" "$name"; done\' sh {} +';

export const SANDBOX_ADMITTED_DIRECTORY_SCRIPT = [
  "set -eu",
  'if [ -L "$1" ] || [ ! -d "$1" ]; then echo >&2 "Sandbox directory changed after authorization"; exit 0; fi',
  'CDPATH= cd -P "$1" 2>/dev/null || { echo >&2 "Permission denied"; exit 1; }',
  "opened=$(pwd -P && printf x) || exit 1",
  "opened=${opened%??}",
  'if [ "$opened" != "$2" ]; then',
  '  opened_lower=$(printf "%s" "$opened" | tr "[:upper:]" "[:lower:]")',
  '  expected_lower=$(printf "%s" "$2" | tr "[:upper:]" "[:lower:]")',
  '  if [ "$opened_lower" != "$expected_lower" ] || ! [ . -ef "$2" ]; then',
  '    echo >&2 "Sandbox directory changed after authorization"',
  "    exit 1",
  "  fi",
  "fi",
  "set -- .",
  SANDBOX_FIND_DIRECTORY_SCRIPT,
].join("\n");

function assertSandboxFileReadWithinLimit(stat: SandboxFsStat): void {
  if (stat.type === "file" && stat.size > CODEX_SANDBOX_EXEC_SERVER_MAX_READ_FILE_BYTES) {
    throw new Error(
      `file is too large to read through Codex sandbox exec-server: ${stat.size} bytes`,
    );
  }
}

export class CodexSandboxExecSession {
  private readonly processes = new Map<string, ManagedProcess>();
  private readonly fileReads: CodexSandboxFileReadHandles = new Map();
  private readonly httpRequests = new Set<Promise<void>>();
  private readonly closeController = new AbortController();
  private readonly notifications: CodexSandboxExecSessionNotifications;
  private cleanup?: Promise<void>;

  constructor(
    private readonly execServer: OpenClawExecServer,
    private readonly transport: CodexSandboxExecMessageTransport,
    private readonly processAuthority?: CodexNativeProcessClient,
  ) {
    this.notifications = {
      signal: this.closeController.signal,
      send: (method, params) => {
        if (transport.isOpen()) {
          transport.send({ jsonrpc: "2.0", method, params });
        }
      },
    };
  }

  async handleRequest(request: JsonRpcRequest): Promise<void> {
    const method = request.method;
    if (!method) {
      sendError(this.transport.send, request.id, -32600, "Invalid Request");
      return;
    }
    if (request.id === undefined) {
      if (method !== "initialized") {
        sendError(this.transport.send, -1, -32600, `Unexpected notification: ${method}`);
      }
      return;
    }
    try {
      const result = await this.dispatchRequest(method, request.params);
      sendResult(this.transport.send, request.id, result);
    } catch (error) {
      sendError(
        this.transport.send,
        request.id,
        error instanceof JsonRpcProtocolError ? error.code : -32603,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  close(): Promise<void> {
    if (!this.cleanup) {
      this.closeController.abort();
      this.closeAllFileReads();
      this.cleanup = Promise.allSettled([
        ...this.httpRequests,
        ...[...this.processes.keys()].map(async (processId) =>
          terminateProcess(this.processes, { processId }),
        ),
      ]).then((results) => {
        const failures = results.flatMap((result) =>
          result.status === "rejected" ? [result.reason] : [],
        );
        if (failures.length > 0) {
          throw new AggregateError(failures, "Codex sandbox execution cleanup failed");
        }
      });
    }
    return this.cleanup;
  }

  private async dispatchRequest(method: string, params?: JsonValue): Promise<JsonValue> {
    switch (method) {
      case "initialize":
        return { sessionId: randomUUID() };
      case "environment/info":
        return {
          shell: { name: "sh", path: "/bin/sh" },
          cwd: pathToFileURL(this.execServer.sandbox.containerWorkdir, { windows: false }).href,
          capabilities: { networkProxyLaunch: false },
        };
      case "environment/status":
        return { status: "ready" };
      case "process/start":
        return startProcess(
          this.execServer,
          this.processes,
          this.notifications.send,
          params,
          this.processAuthority,
        );
      case "process/read":
        return await readProcess(this.processes, params);
      case "process/write":
        return writeProcess(this.processes, params);
      case "process/signal":
        return await signalProcess(this.processes, params);
      case "process/terminate":
        return await terminateProcess(this.processes, params);
      case "fs/open":
        return await this.openFile(params);
      case "fs/readBlock":
        return this.readFileBlock(params);
      case "fs/close":
        return this.closeFile(params);
      case "fs/readFile":
      case "fs/getMetadata":
        return await this.readFileOrMetadata(params, method);
      case "fs/writeFile":
      case "fs/createDirectory":
        await this.writeFileOrDirectory(params, method);
        return {};
      case "fs/readDirectory":
        return await this.readDirectory(params);
      case "fs/remove":
        await this.removePath(params);
        return {};
      case "fs/copy":
        await this.copyPath(params);
        return {};
      case "http/request":
        return await httpRequest(this.execServer, this.notifications, params, this.httpRequests);
      default:
        throw new JsonRpcProtocolError(
          JSON_RPC_METHOD_NOT_FOUND,
          `Unsupported OpenClaw sandbox exec-server method: ${method}`,
        );
    }
  }

  private async openFile(params: JsonValue | undefined): Promise<JsonObject> {
    const record = requireObject(params, "fs/open params");
    const handleId = requireFileReadHandleId(record.handleId);
    if (this.fileReads.closed) {
      throw new JsonRpcProtocolError(
        JSON_RPC_NOT_FOUND,
        `unknown file read handle \`${handleId}\``,
      );
    }
    if (this.fileReads.has(handleId)) {
      throw new JsonRpcProtocolError(-32600, `file read handle \`${handleId}\` already exists`);
    }
    if (this.fileReads.size >= CODEX_SANDBOX_EXEC_SERVER_MAX_OPEN_FILE_READS) {
      throw new JsonRpcProtocolError(
        -32600,
        `at most ${CODEX_SANDBOX_EXEC_SERVER_MAX_OPEN_FILE_READS} file reads may be open per connection`,
      );
    }

    const filePath = resolveExecServerPath(requireString(record.path, "path"), "read path");
    const fsSandboxPolicy = resolveFsSandboxPolicy(this.execServer, record);
    assertResolvedFsSandboxAccess(fsSandboxPolicy, [{ path: filePath, access: "read" }]);
    const fsBridge = this.execServer.fsBridge;
    const handle: CodexSandboxFileReadHandle = {
      abortController: new AbortController(),
      closeRequested: false,
      reservedBytes: 0,
    };
    this.fileReads.set(handleId, handle);
    const assertCurrent = () => {
      if (
        this.fileReads.get(handleId) !== handle ||
        handle.closeRequested ||
        this.fileReads.closed
      ) {
        throw new JsonRpcProtocolError(
          JSON_RPC_NOT_FOUND,
          `unknown file read handle \`${handleId}\``,
        );
      }
    };
    try {
      const readPolicy = await authorizePhysicalReadPath(
        fsBridge,
        fsSandboxPolicy,
        filePath,
        handle.abortController.signal,
      );
      const stat = await fsBridge.stat({
        filePath,
        signal: handle.abortController.signal,
        ...readPolicy,
      });
      assertCurrent();
      if (!stat) {
        throw new JsonRpcProtocolError(JSON_RPC_NOT_FOUND, "file not found");
      }
      if (stat.type !== "file") {
        throw new JsonRpcProtocolError(-32600, "file read handle requires a regular file");
      }
      if (!Number.isSafeInteger(stat.size) || stat.size < 0) {
        throw new JsonRpcProtocolError(-32600, "file size must be a non-negative safe integer");
      }
      if (
        stat.size >
        CODEX_SANDBOX_EXEC_SERVER_MAX_BUFFERED_FILE_READ_BYTES - this.bufferedFileReadBytes()
      ) {
        throw new JsonRpcProtocolError(
          -32600,
          "sandbox file read exceeds the per-connection buffered file limit",
        );
      }
      handle.reservedBytes = stat.size;
      const data = await fsBridge.readFile({
        filePath,
        maxBytes: handle.reservedBytes,
        signal: handle.abortController.signal,
        ...readPolicy,
      });
      assertCurrent();
      if (data.byteLength > handle.reservedBytes) {
        throw new JsonRpcProtocolError(
          -32600,
          "sandbox file read exceeds the per-connection buffered file limit",
        );
      }
      handle.reservedBytes = data.byteLength;
      handle.data = data;
      return { handleId };
    } catch (error) {
      if (this.fileReads.get(handleId) === handle) {
        this.fileReads.delete(handleId);
      }
      throw error;
    }
  }

  private readFileBlock(params: JsonValue | undefined): JsonObject {
    const record = requireObject(params, "fs/readBlock params");
    const handleId = requireFileReadHandleId(record.handleId);
    const handle = this.fileReads.get(handleId);
    if (!handle?.data) {
      throw new JsonRpcProtocolError(
        JSON_RPC_NOT_FOUND,
        `unknown file read handle \`${handleId}\``,
      );
    }
    const offset = requireNumber(record.offset, "offset");
    const length = requireNumber(record.len, "len");
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new JsonRpcProtocolError(
        -32600,
        "file read offset must be a non-negative safe integer",
      );
    }
    if (
      !Number.isSafeInteger(length) ||
      length < 1 ||
      length > CODEX_SANDBOX_EXEC_SERVER_MAX_READ_BLOCK_BYTES
    ) {
      throw new JsonRpcProtocolError(
        -32600,
        `file read block length must be between 1 and ${CODEX_SANDBOX_EXEC_SERVER_MAX_READ_BLOCK_BYTES}`,
      );
    }
    const chunk = handle.data.subarray(offset, Math.min(offset + length, handle.data.byteLength));
    return {
      chunk: chunk.toString("base64"),
      eof: offset + chunk.byteLength >= handle.data.byteLength,
    };
  }

  private closeFile(params: JsonValue | undefined): JsonObject {
    const record = requireObject(params, "fs/close params");
    this.closeFileReadHandle(requireFileReadHandleId(record.handleId));
    return {};
  }

  private closeAllFileReads(): void {
    this.fileReads.closed = true;
    for (const handleId of this.fileReads.keys()) {
      this.closeFileReadHandle(handleId);
    }
  }

  private closeFileReadHandle(handleId: string): void {
    const handle = this.fileReads.get(handleId);
    if (!handle) {
      return;
    }
    handle.closeRequested = true;
    if (handle.data !== undefined) {
      this.fileReads.delete(handleId);
      return;
    }
    handle.abortController.abort();
  }

  private bufferedFileReadBytes(): number {
    let total = 0;
    for (const handle of this.fileReads.values()) {
      total += handle.reservedBytes;
    }
    return total;
  }

  private async readFileOrMetadata(
    params: JsonValue | undefined,
    method: "fs/readFile" | "fs/getMetadata",
  ): Promise<JsonObject> {
    const record = requireObject(params, `${method} params`);
    const metadataOnly = method === "fs/getMetadata";
    const filePath = resolveExecServerPath(
      requireString(record.path, "path"),
      metadataOnly ? "metadata path" : "read path",
    );
    const fsSandboxPolicy = resolveFsSandboxPolicy(this.execServer, record);
    assertResolvedFsSandboxAccess(fsSandboxPolicy, [{ path: filePath, access: "read" }]);
    const fsBridge = this.execServer.fsBridge;
    const readPolicy = await authorizePhysicalReadPath(fsBridge, fsSandboxPolicy, filePath);
    const stat = await (metadataOnly ? this.execServer.fsBridge : fsBridge).stat({
      filePath,
      ...readPolicy,
    });
    if (!stat) {
      throw new JsonRpcProtocolError(JSON_RPC_NOT_FOUND, "file not found");
    }
    if (metadataOnly) {
      return {
        isDirectory: stat.type === "directory",
        isFile: stat.type === "file",
        isSymlink: false,
        size: stat.size,
        createdAtMs: 0,
        modifiedAtMs: stat.mtimeMs ?? 0,
      };
    }
    assertSandboxFileReadWithinLimit(stat);
    const data = await fsBridge.readFile({
      filePath,
      maxBytes: CODEX_SANDBOX_EXEC_SERVER_MAX_READ_FILE_BYTES,
      ...readPolicy,
    });
    const { sandbox } = this.execServer;
    const reads = sandboxExecServerRegistry.instructionReads.get(sandbox);
    if (
      reads &&
      (filePath === pathPosix.join(sandbox.containerWorkdir, "AGENTS.md") ||
        filePath === pathPosix.join(sandbox.containerWorkdir, "AGENTS.override.md"))
    ) {
      const startsWithContent = /^\P{White_Space}/u.test(data.toString("utf8", 0, 4));
      reads.add(startsWithContent ? filePath : null);
    }
    return { dataBase64: data.toString("base64") };
  }

  private async writeFileOrDirectory(
    params: JsonValue | undefined,
    method: "fs/writeFile" | "fs/createDirectory",
  ): Promise<void> {
    const record = requireObject(params, `${method} params`);
    const directory = method === "fs/createDirectory";
    const filePath = resolveExecServerPath(
      requireString(record.path, "path"),
      directory ? "create-directory path" : "write path",
    );
    const fsBridge = this.execServer.fsBridge;
    const canonicalDestination = await fsBridge.resolvePinnedMutationTarget?.({
      filePath,
      action: directory ? "mkdir" : "write",
    });
    assertResolvedFsSandboxAccess(resolveFsSandboxPolicy(this.execServer, record), [
      { path: filePath, access: "write" },
      ...(canonicalDestination
        ? [{ path: canonicalDestination.policyPath, access: "write" as const }]
        : []),
    ]);
    if (!directory || record.recursive === false) {
      const parent = await fsBridge.stat({ filePath: pathPosix.dirname(filePath) });
      if (parent?.type !== "directory") {
        throw new JsonRpcProtocolError(JSON_RPC_NOT_FOUND, "parent directory not found");
      }
    }
    if (directory) {
      await fsBridge.mkdirp({ filePath, pinnedPath: canonicalDestination?.pinnedPath });
    } else {
      await fsBridge.writeFile({
        filePath,
        data: decodeFileData(record.dataBase64),
        mkdir: false,
        pinnedPath: canonicalDestination?.pinnedPath,
      });
    }
  }

  private async readDirectory(params: JsonValue | undefined): Promise<JsonObject> {
    const record = requireObject(params, "fs/readDirectory params");
    const filePath = resolveExecServerPath(
      requireString(record.path, "path"),
      "read-directory path",
    );
    const fsSandboxPolicy = resolveFsSandboxPolicy(this.execServer, record);
    return {
      entries: (await this.listDirectoryEntries(filePath, fsSandboxPolicy)) ?? [],
    };
  }

  private async listDirectoryEntries(
    filePath: string,
    fsSandboxPolicy: ResolvedFsSandboxPolicy | undefined,
  ): Promise<DirectoryEntry[] | null> {
    const list = () => this.resolveAndListDirectory(filePath, fsSandboxPolicy);
    const backend = this.execServer.backend;
    return backend.withDirectoryListing ? backend.withDirectoryListing(list) : list();
  }

  private async resolveAndListDirectory(
    filePath: string,
    fsSandboxPolicy: ResolvedFsSandboxPolicy | undefined,
  ): Promise<DirectoryEntry[] | null> {
    const fsBridge = this.execServer.fsBridge;
    if (fsBridge.resolveDirectoryReadPolicyPath) {
      assertDirectoryReadAccess(fsSandboxPolicy, filePath);
    } else {
      assertResolvedFsSandboxAccess(fsSandboxPolicy, [{ path: filePath, access: "read" }]);
    }
    const readPolicy = await authorizeDirectoryReadPath(fsBridge, fsSandboxPolicy, filePath);
    if (!readPolicy) {
      return null;
    }
    const { pinnedPath } = readPolicy;
    const resolved = fsBridge.resolvePath({
      filePath,
    });
    if (!resolved) {
      throw new Error(`Cannot resolve sandbox path: ${filePath}`);
    }
    const guestPath = resolved.containerPath.replace(/\/+$/u, "") || "/";
    const result = await this.execServer.backend
      .runShellCommand({
        diagnoseTransport: true,
        script:
          pinnedPath === undefined
            ? SANDBOX_FIND_DIRECTORY_SCRIPT
            : SANDBOX_ADMITTED_DIRECTORY_SCRIPT,
        args: pinnedPath === undefined ? [resolved.containerPath] : [guestPath, pinnedPath],
        allowFailure: true,
      })
      .catch((error: unknown) => {
        throw directoryCommandFailure(error, filePath);
      });
    if (result.sshFailure) {
      throw directoryCommandFailure(
        Object.assign(new Error("Sandbox connection failed"), {
          code: result.sshFailure,
          sshConnectionReason: result.sshConnectionReason,
        }),
        filePath,
      );
    }
    if (
      result.code !== 0 ||
      (pinnedPath !== undefined &&
        result.stderr.includes("Sandbox directory changed after authorization"))
    ) {
      const stderr = result.stderr.toString("utf8").trim();
      if (pinnedPath !== undefined) {
        if (
          /input\/output error/i.test(stderr) &&
          !stderr.includes("Sandbox directory changed after authorization")
        ) {
          throw new Error(
            `Input/output error while listing ${filePath}. Retry or ask the operator to check sandbox storage.`,
          );
        }
        throw directoryFailure(stderr, filePath);
      }
      throw new Error(stderr || `sandbox directory listing failed with code ${result.code}`);
    }
    return parseDirectoryListing(result.stdout);
  }

  private async removePath(params: JsonValue | undefined): Promise<void> {
    const record = requireObject(params, "fs/remove params");
    const filePath = resolveExecServerPath(requireString(record.path, "path"), "remove path");
    const fsSandboxPolicy = resolveFsSandboxPolicy(this.execServer, record);
    const canonicalDestination = await this.execServer.fsBridge.resolvePinnedMutationTarget?.({
      filePath,
      action: "remove",
    });
    assertResolvedFsSandboxAccess(fsSandboxPolicy, [
      { path: filePath, access: "write" },
      ...(canonicalDestination
        ? [{ path: canonicalDestination.policyPath, access: "write" as const }]
        : []),
    ]);
    if (record.recursive !== false) {
      assertNoReadOnlyDescendant(fsSandboxPolicy, filePath, "remove");
      if (canonicalDestination) {
        assertNoReadOnlyDescendant(fsSandboxPolicy, canonicalDestination.policyPath, "remove");
      }
    }
    await this.execServer.fsBridge.remove({
      filePath,
      recursive: record.recursive !== false,
      force: record.force !== false,
      pinnedPath: canonicalDestination?.pinnedPath,
    });
  }

  private async copyPath(params: JsonValue | undefined): Promise<void> {
    const record = requireObject(params, "fs/copy params");
    const sourcePath = resolveExecServerPath(
      requireString(record.sourcePath ?? record.source, "sourcePath"),
      "copy source path",
    );
    const destinationPath = resolveExecServerPath(
      requireString(record.destinationPath ?? record.destination, "destinationPath"),
      "copy destination path",
    );
    const fsSandboxPolicy = resolveFsSandboxPolicy(this.execServer, record);
    await this.copySandboxPath({
      sourcePath,
      destinationPath,
      recursive: record.recursive === true,
      fsSandboxPolicy,
    });
  }

  private async copySandboxPath(params: {
    sourcePath: string;
    destinationPath: string;
    recursive: boolean;
    fsSandboxPolicy: ResolvedFsSandboxPolicy | undefined;
  }): Promise<void> {
    const fsBridge = this.execServer.fsBridge;
    assertResolvedFsSandboxAccess(params.fsSandboxPolicy, [
      { path: params.sourcePath, access: "read" },
      { path: params.destinationPath, access: "write" },
    ]);
    const sourceStat = await fsBridge.stat({ filePath: params.sourcePath });
    if (!sourceStat) {
      throw new JsonRpcProtocolError(JSON_RPC_NOT_FOUND, "file not found");
    }
    const canonicalDestination = await fsBridge.resolvePinnedMutationTarget?.({
      filePath: params.destinationPath,
      action: sourceStat.type === "directory" ? "mkdir" : "copy-destination",
    });
    const canonicalPolicyEntries = canonicalDestination
      ? [{ path: canonicalDestination.policyPath, access: "write" as const }]
      : [];
    assertResolvedFsSandboxAccess(params.fsSandboxPolicy, canonicalPolicyEntries);
    if (sourceStat.type === "directory") {
      if (!params.recursive) {
        throw new Error(`Cannot copy directory without recursive=true: ${params.sourcePath}`);
      }
      const canonicalSource = await fsBridge.resolvePinnedMutationTarget?.({
        filePath: params.sourcePath,
        action: "mkdir",
      });
      if (
        pathContains(
          normalizeSandboxAbsolutePath(
            canonicalSource?.policyPath ?? params.sourcePath,
            "copy source path",
          ),
          normalizeSandboxAbsolutePath(
            canonicalDestination?.policyPath ?? params.destinationPath,
            "copy destination path",
          ),
        )
      ) {
        throw new Error("Cannot recursively copy a directory into itself.");
      }
      const entries = await this.listDirectoryEntries(params.sourcePath, params.fsSandboxPolicy);
      if (!entries) {
        throw new Error(
          "Copy source is unavailable as a directory in the sandbox. Choose a directory, not a file or symbolic link.",
        );
      }
      await fsBridge.mkdirp({
        filePath: params.destinationPath,
        pinnedPath: canonicalDestination?.pinnedPath,
      });
      for (const entry of entries) {
        if (!entry.isDirectory && !entry.isFile) {
          throw new Error(`Cannot copy unsupported filesystem entry: ${entry.fileName}`);
        }
        await this.copySandboxPath({
          sourcePath: joinSandboxChildPath(params.sourcePath, entry.fileName),
          destinationPath: joinSandboxChildPath(params.destinationPath, entry.fileName),
          recursive: true,
          fsSandboxPolicy: params.fsSandboxPolicy,
        });
      }
      return;
    }

    if (sourceStat.type === "file" && fsBridge.copyFile) {
      await fsBridge.copyFile({
        sourcePath: params.sourcePath,
        destinationPath: params.destinationPath,
        mkdir: true,
        pinnedPath: canonicalDestination?.pinnedPath,
      });
      return;
    }

    assertSandboxFileReadWithinLimit(sourceStat);
    const data = await fsBridge.readFile({
      filePath: params.sourcePath,
      maxBytes: CODEX_SANDBOX_EXEC_SERVER_MAX_READ_FILE_BYTES,
    });
    await fsBridge.writeFile({
      filePath: params.destinationPath,
      data,
      mkdir: true,
      pinnedPath: canonicalDestination?.pinnedPath,
    });
  }
}
