import fs from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import {
  type AgentsFilesGetParams,
  type AgentsFilesGetResult,
  ErrorCodes,
  validateAgentsFilesGetParams,
  validateAgentsFilesListParams,
  validateAgentsFilesSetParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import {
  buildIdentityMarkdownForWrite,
  loadAgentIdentityFromWorkspaceAsync,
} from "../../agents/identity-file.js";
import {
  getAgentWorkspaceAccess,
  type AgentWorkspaceAccess,
} from "../../agents/workspace-access.js";
import {
  MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES,
  workspaceBootstrapFileMaxBytes,
} from "../../agents/workspace-bootstrap-read.js";
import {
  DEFAULT_BOOTSTRAP_FILENAME,
  DEFAULT_IDENTITY_FILENAME,
  isExpectedAbsentBootstrapFile,
  isWorkspaceSetupCompleted,
  WORKSPACE_BOOTSTRAP_FILENAMES,
} from "../../agents/workspace.js";
import type { IdentityConfig } from "../../config/types.base.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isMissingPathError } from "../../infra/errors.js";
import { root, FsSafeError, type ReadResult } from "../../infra/fs-safe.js";
import { resolveConfiguredAgentIdOrRespondError } from "./agent-id-shared.js";
import { respondError } from "./response.js";
import type { GatewayClient, GatewayRequestHandlers, RespondFn } from "./types.js";
import { assertValidParams } from "./validation.js";
import { enqueueWorkspaceFileUpdate } from "./workspace-fs.js";

const CORE_FILE_NAMES = WORKSPACE_BOOTSTRAP_FILENAMES.filter(
  (name) => name !== DEFAULT_IDENTITY_FILENAME,
);
const CORE_FILE_NAMES_POST_ONBOARDING = CORE_FILE_NAMES.filter(
  (name) => name !== DEFAULT_BOOTSTRAP_FILENAME,
);

const ALLOWED_FILE_NAMES = new Set<string>(WORKSPACE_BOOTSTRAP_FILENAMES);

function resolveAgentWorkspaceFileOrRespondError(
  params: AgentsFilesGetParams,
  respond: RespondFn,
  cfg: OpenClawConfig,
  client: GatewayClient | null,
): {
  agentId: string;
  workspaceDir: string;
  name: string;
} | null {
  const agentId = resolveConfiguredAgentIdOrRespondError(params.agentId, cfg, respond, client);
  if (!agentId) {
    return null;
  }
  const name = params.name.trim();
  if (!ALLOWED_FILE_NAMES.has(name)) {
    respondError(respond, ErrorCodes.INVALID_REQUEST, `unsupported file "${name}"`);
    return null;
  }
  return { agentId, workspaceDir: resolveAgentWorkspaceDir(cfg, agentId), name };
}

type FileMeta = {
  size: number;
  updatedAtMs: number;
};

type WorkspaceRoot = Awaited<ReturnType<typeof root>>;

async function statWorkspaceFileSafely(
  workspaceRoot: WorkspaceRoot | null,
  name: string,
): Promise<FileMeta | null> {
  try {
    const stat = await workspaceRoot?.stat(name);
    return stat?.isFile && !stat.isSymbolicLink && stat.nlink <= 1
      ? { size: stat.size, updatedAtMs: Math.floor(stat.mtimeMs) }
      : null;
  } catch {
    return null;
  }
}

function respondWorkspaceFileUnsafe(respond: RespondFn, name: string): void {
  respondError(respond, ErrorCodes.INVALID_REQUEST, `unsafe workspace file "${name}"`);
}

function assertAccess(workspaceDir: string, access: AgentWorkspaceAccess, message: string): void {
  if (getAgentWorkspaceAccess(workspaceDir) !== access) {
    throw new Error(message);
  }
}

async function readAccessBuffer(
  workspaceDir: string,
  access: AgentWorkspaceAccess,
  name: string,
  maxBytes: number,
  changedMessage: string,
  tooLargeMessage = "Workspace document exceeds its read bound",
): Promise<Buffer> {
  const data = await access.bridge.readFile({ filePath: name, maxBytes });
  assertAccess(workspaceDir, access, changedMessage);
  if (data.length > maxBytes) {
    throw new Error(tooLargeMessage);
  }
  return data;
}

const decodeUtf8 = (data: Buffer) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);

export async function writeWorkspaceFileOrRespond(params: {
  respond: RespondFn;
  workspaceDir: string;
  name: string;
  content: string;
  assertCurrent?: () => void;
}): Promise<boolean> {
  const access = getAgentWorkspaceAccess(params.workspaceDir);
  if (access) {
    if (Buffer.byteLength(params.content) > workspaceBootstrapFileMaxBytes(params.name)) {
      throw new Error("Workspace document exceeds its write bound");
    }
    params.assertCurrent?.();
    await access.bridge.writeFile({ filePath: params.name, data: params.content, mkdir: false });
    assertAccess(
      params.workspaceDir,
      access,
      "Workspace access changed while saving Agent identity",
    );
    return true;
  }
  params.assertCurrent?.();
  await fs.mkdir(params.workspaceDir, { recursive: true });
  try {
    const workspaceRoot = await root(params.workspaceDir);
    await workspaceRoot.write(params.name, params.content, {
      encoding: "utf8",
      assertBeforeMutation: params.assertCurrent,
    });
  } catch (err) {
    if (err instanceof FsSafeError) {
      respondWorkspaceFileUnsafe(params.respond, params.name);
      return false;
    }
    throw err;
  }
  return true;
}

async function readWorkspaceBufferOrMissing(
  workspaceRoot: WorkspaceRoot,
  name: string,
): Promise<Buffer | undefined> {
  try {
    return (await workspaceRoot.read(name, { hardlinks: "reject" })).buffer;
  } catch (err) {
    if (isMissingPathError(err)) {
      return undefined;
    }
    throw err;
  }
}

async function readWorkspaceFileContent(
  workspaceDir: string,
  name: string,
): Promise<string | undefined> {
  try {
    const access = getAgentWorkspaceAccess(workspaceDir);
    if (access) {
      const msg = "Workspace access changed while reading Agent identity";
      return decodeUtf8(
        await readAccessBuffer(
          workspaceDir,
          access,
          name,
          workspaceBootstrapFileMaxBytes(name),
          msg,
        ),
      );
    }
    return (await readWorkspaceBufferOrMissing(await root(workspaceDir), name))?.toString("utf-8");
  } catch (err) {
    if (isMissingPathError(err)) {
      return undefined;
    }
    throw err;
  }
}

export async function buildIdentityMarkdownOrRespondUnsafe(params: {
  respond: RespondFn;
  workspaceDir: string;
  identity: IdentityConfig;
  fallbackWorkspaceDir?: string;
  preferFallbackWorkspaceContent?: boolean;
}): Promise<string | null> {
  try {
    return await buildIdentityMarkdownForWrite({ ...params, readWorkspaceFileContent });
  } catch (err) {
    if (err instanceof FsSafeError) {
      respondWorkspaceFileUnsafe(params.respond, DEFAULT_IDENTITY_FILENAME);
      return null;
    }
    throw err;
  }
}

function respondWorkspaceFileConflict(
  respond: RespondFn,
  name: string,
  currentHash: string | undefined,
) {
  respondError(
    respond,
    ErrorCodes.INVALID_REQUEST,
    `agent file "${name}" changed since it was read`,
    {
      details: {
        type: "agent_file_conflict",
        name,
        ...(currentHash ? { currentHash } : {}),
      },
    },
  );
}

export const agentFileHandlers: Pick<
  GatewayRequestHandlers,
  "agents.files.list" | "agents.files.get" | "agents.files.set"
> = {
  "agents.files.list": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateAgentsFilesListParams, "agents.files.list", respond)) {
      return;
    }
    const cfg = context.getRuntimeConfig();
    const agentId = resolveConfiguredAgentIdOrRespondError(params.agentId, cfg, respond, client);
    if (!agentId) {
      return;
    }
    const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
    let hideBootstrap = false;
    try {
      hideBootstrap = await isWorkspaceSetupCompleted(workspaceDir);
    } catch {}
    const access = getAgentWorkspaceAccess(workspaceDir);
    const workspaceRoot = access ? null : await root(workspaceDir).catch(() => null);
    const names = hideBootstrap ? CORE_FILE_NAMES_POST_ONBOARDING : CORE_FILE_NAMES;
    const files = await Promise.all(
      names.map(async (name) => {
        let meta: FileMeta | null;
        if (access) {
          const stat = await access.bridge.stat({ filePath: name });
          assertAccess(
            workspaceDir,
            access,
            "Workspace access changed while listing Agent documents",
          );
          meta =
            stat?.type === "file"
              ? { size: stat.size, updatedAtMs: Math.floor(stat.mtimeMs) }
              : null;
        } else {
          meta = await statWorkspaceFileSafely(workspaceRoot, name);
        }
        return Object.assign(
          {
            name,
            path: path.join(workspaceDir, name),
            missing: meta === null,
          },
          meta ?? { expectedAbsent: isExpectedAbsentBootstrapFile(name) },
        );
      }),
    );
    respond(true, { agentId, workspace: workspaceDir, files }, undefined);
  },
  "agents.files.get": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateAgentsFilesGetParams, "agents.files.get", respond)) {
      return;
    }
    const resolved = resolveAgentWorkspaceFileOrRespondError(
      params,
      respond,
      context.getRuntimeConfig(),
      client,
    );
    if (!resolved) {
      return;
    }
    const { agentId, workspaceDir, name } = resolved;
    const filePath = path.join(workspaceDir, name);
    const respondFile = (file?: Omit<AgentsFilesGetResult["file"], "name" | "path" | "missing">) =>
      respond(
        true,
        {
          agentId,
          workspace: workspaceDir,
          file: {
            name,
            path: filePath,
            missing: file === undefined,
            ...(file ?? { expectedAbsent: isExpectedAbsentBootstrapFile(name) }),
          },
        },
        undefined,
      );
    const access = getAgentWorkspaceAccess(workspaceDir);
    let file: FileMeta & { hash: string; content: string };
    if (access) {
      const stat = await access.bridge.stat({ filePath: name });
      assertAccess(
        workspaceDir,
        access,
        "Workspace access changed while reading an Agent document",
      );
      if (!stat) {
        respondFile();
        return;
      }
      const invalidMsg = "Workspace document read is no longer valid";
      const data = await readAccessBuffer(
        workspaceDir,
        access,
        name,
        MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES,
        invalidMsg,
        invalidMsg,
      );
      file = {
        size: data.length,
        updatedAtMs: Math.floor(stat.mtimeMs),
        hash: sha256Hex(data),
        content: decodeUtf8(data),
      };
    } else {
      let safeRead: ReadResult;
      try {
        const workspaceRoot = await root(workspaceDir);
        safeRead = await workspaceRoot.read(name, {
          hardlinks: "reject",
        });
      } catch (err) {
        if (isMissingPathError(err)) {
          respondFile();
          return;
        }
        if (err instanceof FsSafeError) {
          respondWorkspaceFileUnsafe(respond, name);
          return;
        }
        throw err;
      }
      file = {
        size: safeRead.stat.size,
        updatedAtMs: Math.floor(safeRead.stat.mtimeMs),
        hash: sha256Hex(safeRead.buffer),
        content: safeRead.buffer.toString("utf-8"),
      };
    }
    respondFile(file);
  },
  "agents.files.set": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateAgentsFilesSetParams, "agents.files.set", respond)) {
      return;
    }
    const resolved = resolveAgentWorkspaceFileOrRespondError(
      params,
      respond,
      context.getRuntimeConfig(),
      client,
    );
    if (!resolved) {
      return;
    }
    const { agentId, workspaceDir, name } = resolved;
    if (params.expectedWorkspace !== undefined && params.expectedWorkspace !== workspaceDir) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        `Agent workspace changed since "${name}" was read. Your draft is preserved. Reload to use the current workspace file, or Overwrite to save this draft there.`,
        { details: { type: "agent_file_conflict", name } },
      );
      return;
    }
    const access = getAgentWorkspaceAccess(workspaceDir);
    const filePath = path.join(workspaceDir, name);
    const content = params.content;
    let workspaceRoot: WorkspaceRoot | null = null;
    let conflict: { currentHash: string | undefined } | undefined;
    if (Buffer.byteLength(params.content) > MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES) {
      throw new Error("Workspace document exceeds its write bound");
    }
    const expectedHash = params.expectedHash?.toLowerCase();
    const runSave = (ops: {
      before?: () => void;
      createExclusive: () => Promise<boolean>;
      readHash: () => Promise<string | undefined>;
      write: () => Promise<void>;
    }) =>
      enqueueWorkspaceFileUpdate(async () => {
        ops.before?.();
        if (params.expectedMissing) {
          return (await ops.createExclusive()) ? undefined : { currentHash: undefined };
        }
        if (expectedHash) {
          const currentHash = await ops.readHash();
          if (currentHash !== expectedHash) {
            return { currentHash };
          }
        }
        await ops.write();
        return undefined;
      });
    if (access) {
      const saveMsg = "Workspace access changed while saving an Agent document";
      const assertCurrent = () => assertAccess(workspaceDir, access, saveMsg);
      const createFileExclusive = access.bridge.createFileExclusive;
      if (params.expectedMissing && !createFileExclusive) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "This workspace host cannot safely create a missing Agent document. Update its workspace provider, or create the file on that host and reload it before saving.",
        );
        return;
      }
      conflict = await runSave({
        before: assertCurrent,
        createExclusive: async () => {
          const result = await createFileExclusive!({ filePath: name, data: content, mkdir: true });
          assertCurrent();
          return result !== "exists";
        },
        readHash: async () => {
          const stat = await access.bridge.stat({ filePath: name });
          assertCurrent();
          return stat
            ? sha256Hex(
                await readAccessBuffer(
                  workspaceDir,
                  access,
                  name,
                  MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES,
                  saveMsg,
                ),
              )
            : undefined;
        },
        write: async () => {
          // Preserve the native editor's best-effort conflict contract. Shell
          // writers remain independent of this Gateway-owned save queue.
          await access.bridge.writeFile({ filePath: name, data: params.content, mkdir: true });
          assertCurrent();
        },
      });
    } else {
      await fs.mkdir(workspaceDir, { recursive: true });
      try {
        workspaceRoot = await root(workspaceDir);
        const writeRoot = workspaceRoot;
        conflict = await runSave({
          createExclusive: async () => {
            try {
              await writeRoot.create(name, content, { encoding: "utf8", atomic: true });
              return true;
            } catch (err) {
              if (err instanceof FsSafeError && err.code === "already-exists") {
                return false;
              }
              throw err;
            }
          },
          readHash: async () => {
            const buf = await readWorkspaceBufferOrMissing(writeRoot, name);
            return buf ? sha256Hex(buf) : undefined;
          },
          write: () => writeRoot.write(name, content, { encoding: "utf8" }),
        });
      } catch (err) {
        if (!(err instanceof FsSafeError)) {
          throw err;
        }
        respondWorkspaceFileUnsafe(respond, name);
        return;
      }
    }
    if (conflict) {
      respondWorkspaceFileConflict(respond, name, conflict.currentHash);
      return;
    }
    const meta: Partial<FileMeta> | null = access
      ? { size: Buffer.byteLength(content) }
      : await statWorkspaceFileSafely(workspaceRoot, name);
    if (name === DEFAULT_IDENTITY_FILENAME) {
      await loadAgentIdentityFromWorkspaceAsync(workspaceDir);
      context.broadcast("agent.identity.changed", { agentId });
    }
    respond(
      true,
      {
        ok: true,
        agentId,
        workspace: workspaceDir,
        file: {
          name,
          path: filePath,
          missing: false,
          size: meta?.size,
          ...(!access ? { updatedAtMs: meta?.updatedAtMs } : {}),
          hash: sha256Hex(content),
          content,
        },
      },
      undefined,
    );
  },
};
