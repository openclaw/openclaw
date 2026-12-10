// Read-only agent workspace browsing for operator clients (mobile apps, UI).
// Deliberately no write/delete/upload surface: mutations need their own
// reviewed contract; see the allowlisted agents.files.* API for edits.
import path from "node:path";
import { detectMime } from "@openclaw/media-core/mime";
import {
  type AgentsWorkspaceEntry,
  validateAgentsWorkspaceGetParams,
  validateAgentsWorkspaceListParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { WORKSPACE_PREVIEW_MAX_BYTES } from "../workspace-file-limits.js";
import { resolveConfiguredAgentIdOrRespondError } from "./agent-id-shared.js";
import { sessionFilesError } from "./session-files-errors.js";
import type { GatewayClient, GatewayRequestHandlers, RespondFn } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";
import {
  decodeUtf8Strict,
  listWorkspacePath,
  normalizeRelativePath,
  readWorkspaceFile,
  resolveWorkspacePath,
  sortWorkspaceEntries,
  statWorkspacePath,
  toUpdatedAtMs,
  toWorkspaceBrowserEntry,
} from "./workspace-fs.js";

// Images bypass the text preview cap but stay far below the 25MB WS payload
// limit even after base64 expansion (see payload-limits MAX_PAYLOAD_BYTES).
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const DEFAULT_LIST_LIMIT = 250;
const MAX_LIST_LIMIT = 500;

const IMAGE_EXTENSIONS = new Set([
  ".avif",
  ".bmp",
  ".gif",
  ".heic",
  ".heif",
  ".jpeg",
  ".jpg",
  ".png",
  ".webp",
]);
const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/heic",
  "image/heif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

function resolveWorkspaceScopeOrRespond(
  params: { agentId: string; path?: string },
  cfg: OpenClawConfig,
  respond: RespondFn,
  client: GatewayClient | null,
): { agentId: string; workspaceDir: string; browserPath: string } | null {
  const agentId = resolveConfiguredAgentIdOrRespondError(params.agentId, cfg, respond, client);
  if (!agentId) {
    return null;
  }
  const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
  const rawPath = params.path ?? "";
  const portablePath = rawPath.replaceAll("\\", "/");
  if (path.posix.isAbsolute(portablePath) || path.win32.isAbsolute(rawPath)) {
    respond(
      false,
      undefined,
      sessionFilesError("workspace_path_invalid", "path must be workspace-relative", {
        path: rawPath,
      }),
    );
    return null;
  }
  const browserPath = normalizeRelativePath(params.path);
  if (!resolveWorkspacePath(workspaceDir, browserPath || ".")) {
    respond(
      false,
      undefined,
      sessionFilesError("workspace_path_invalid", "path escapes the agent workspace", {
        path: params.path ?? "",
      }),
    );
    return null;
  }
  return { agentId, workspaceDir, browserPath };
}

export const agentsWorkspaceHandlers: GatewayRequestHandlers = {
  "agents.workspace.list": defineValidatedGatewayHandler(
    "agents.workspace.list",
    validateAgentsWorkspaceListParams,
    async ({ params, respond, context, client }) => {
      const scope = resolveWorkspaceScopeOrRespond(
        params,
        context.getRuntimeConfig(),
        respond,
        client,
      );
      if (!scope) {
        return;
      }
      const { agentId, workspaceDir, browserPath } = scope;
      const stat = await statWorkspacePath(workspaceDir, browserPath);
      const listing = stat?.isDirectory
        ? await listWorkspacePath(workspaceDir, browserPath)
        : undefined;
      if (!listing) {
        respond(
          false,
          undefined,
          sessionFilesError("workspace_path_not_found", "workspace directory not found", {
            path: browserPath,
          }),
        );
        return;
      }
      const entries = sortWorkspaceEntries(
        listing.entries
          .map((dirent) =>
            toWorkspaceBrowserEntry(
              browserPath ? `${browserPath}/${dirent.name}` : dirent.name,
              dirent,
            ),
          )
          .filter((entry): entry is AgentsWorkspaceEntry => entry !== undefined),
      );
      const offset = Math.min(params.offset ?? 0, entries.length);
      const limit = Math.min(params.limit ?? DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
      const parent = path.dirname(browserPath);
      respond(true, {
        agentId,
        path: browserPath,
        ...(browserPath ? { parentPath: parent === "." ? "" : parent } : {}),
        entries: entries.slice(offset, offset + limit),
        totalEntries: entries.length,
        offset,
      });
    },
  ),
  "agents.workspace.get": defineValidatedGatewayHandler(
    "agents.workspace.get",
    validateAgentsWorkspaceGetParams,
    async ({ params, respond, context, client }) => {
      const scope = resolveWorkspaceScopeOrRespond(
        params,
        context.getRuntimeConfig(),
        respond,
        client,
      );
      if (!scope) {
        return;
      }
      const { agentId, workspaceDir, browserPath } = scope;
      const respondNotFound = () => {
        respond(
          false,
          undefined,
          sessionFilesError("workspace_file_not_found", "workspace file not found", {
            path: browserPath,
          }),
        );
      };
      if (!browserPath) {
        respondNotFound();
        return;
      }
      const stat = await statWorkspacePath(workspaceDir, browserPath);
      if (!stat?.isFile) {
        respondNotFound();
        return;
      }
      const expectsImage = IMAGE_EXTENSIONS.has(path.extname(browserPath).toLowerCase());
      const maxBytes = expectsImage ? MAX_IMAGE_BYTES : WORKSPACE_PREVIEW_MAX_BYTES;
      const read =
        stat.size > maxBytes
          ? "too-large"
          : await readWorkspaceFile(workspaceDir, browserPath, { maxBytes });
      if (read === "too-large") {
        respond(
          false,
          undefined,
          sessionFilesError("workspace_file_too_large", "workspace file is too large to preview", {
            maxBytes,
            path: browserPath,
            size: stat.size,
          }),
        );
        return;
      }
      if (!read) {
        respondNotFound();
        return;
      }
      const file = {
        path: browserPath,
        name: path.basename(browserPath),
        size: read.stat.size,
        updatedAtMs: toUpdatedAtMs(read.stat.mtimeMs),
      };
      // The extension only picks the byte cap; content decides what leaves the
      // gateway. Magic-byte sniffing (no filename hints) keeps renamed binaries
      // from riding the image path past the UTF-8 text gate.
      const mimeType = expectsImage ? await detectMime({ buffer: read.buffer }) : "text/plain";
      const content = expectsImage
        ? mimeType && SUPPORTED_IMAGE_MIME_TYPES.has(mimeType)
          ? read.buffer.toString("base64")
          : undefined
        : decodeUtf8Strict(read.buffer);
      if (content === undefined) {
        respond(
          false,
          undefined,
          sessionFilesError(
            "workspace_file_unsupported",
            "workspace file is not UTF-8 text or a supported image",
            { path: browserPath },
          ),
        );
        return;
      }
      respond(true, {
        agentId,
        file: {
          ...file,
          mimeType,
          encoding: expectsImage ? "base64" : "utf8",
          content,
        },
      });
    },
  ),
};
