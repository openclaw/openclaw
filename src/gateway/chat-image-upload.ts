import { createAsyncLock } from "@openclaw/fs-safe/advanced";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { fileStore } from "@openclaw/fs-safe/store";
import { detectMime } from "@openclaw/media-core/mime";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { z } from "zod";
import { ErrorCodes, errorShape } from "../../packages/gateway-protocol/src/index.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getMediaDir } from "../media/store-path.js";
import { ensureMediaDir } from "../media/store.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import { resolveChatAttachmentPolicy } from "./chat-attachment-policy.js";
import type { ChatAttachment } from "./server-methods/attachment-normalize.js";
import type { GatewayClient } from "./server-methods/client-types.js";
import { readGatewayRequestMutationAuthority } from "./server-methods/session-mutation-guards.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";
import { SessionMutationAuthorizationChangedError } from "./session-mutation-authorization-error.js";
import { captureGatewayClientUploadCommitGuard } from "./upload-policy.js";

const directory = "chat-image-parts";
const ttlMs = 30 * 60_000;
const lock = createAsyncLock();
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const manifest = z.object({
  sessionKey: z.string().trim().min(1).max(512),
  agentId: z.string().trim().min(1).max(128).optional(),
  idempotencyKey: z.string().trim().min(1).max(128),
  sizeBytes: z.number().int().positive(),
  sha256: digest,
  mimeType: z.enum(["image/jpeg", "image/png"]),
});
const input = manifest
  .extend({
    uploadId: digest.optional(),
    offset: z.number().int().nonnegative().optional(),
    content: z.string().min(1).max(43_692).optional(),
    partSha256: digest.optional(),
  })
  .strict();
type ImageManifest = z.infer<typeof manifest>;
function store() {
  return fileStore({ rootDir: getMediaDir(), dirMode: 0o700, mode: 0o600 });
}
function binding(
  client: GatewayClient | null | undefined,
  m: ImageManifest,
  cfg: OpenClawConfig,
  sessionId: string | undefined,
) {
  if (
    !sessionId ||
    !client?.recoveryScope ||
    !client.connect.device?.id ||
    client.connect.role !== "operator" ||
    isIncognitoSessionKey(m.sessionKey) ||
    cfg.gateway?.uploads?.enabled === false ||
    m.sizeBytes > resolveChatAttachmentPolicy(cfg).maxImageBytes
  ) {
    throw new Error("Unavailable photo upload");
  }
  const owner = sha256Hex(
    JSON.stringify([
      client.recoveryScope,
      client.authenticatedUserProfile?.profileId,
      client.authenticatedUserId,
      client.connect.device.id,
    ]),
  );
  const uploadId = sha256Hex(
    JSON.stringify([
      owner,
      sessionId,
      m.sessionKey,
      m.agentId,
      m.idempotencyKey,
      m.sizeBytes,
      m.mimeType,
      m.sha256,
    ]),
  );
  return { uploadId, owner, file: `${directory}/${owner}-${uploadId}.part` };
}
async function existingRoot() {
  try {
    return await store().root();
  } catch (error) {
    if (error instanceof FsSafeError && error.code === "not-found") {
      return undefined;
    }
    throw error;
  }
}
async function offset(file: string, root: Awaited<ReturnType<typeof existingRoot>>) {
  if (!root || !(await root.exists(file))) {
    return 0;
  }
  const stat = await root.stat(file);
  if (!stat.isFile || stat.isSymbolicLink || stat.nlink !== 1) {
    throw new Error("Invalid upload");
  }
  if (Date.now() - stat.mtimeMs >= ttlMs) {
    await root.remove(file);
    return 0;
  }
  return stat.size;
}
async function verify(file: string, m: ImageManifest) {
  const bytes = await store().readBytes(file, { maxBytes: m.sizeBytes });
  if (
    bytes.length !== m.sizeBytes ||
    sha256Hex(bytes) !== m.sha256 ||
    (await detectMime({ buffer: bytes })) !== m.mimeType
  ) {
    await store().remove(file);
    throw new Error("Invalid photo");
  }
  return bytes;
}
async function pruneExpiredUploads() {
  const root = await existingRoot();
  if (!root || !(await root.exists(directory))) {
    return;
  }
  for (const name of await root.list(directory)) {
    if (/^[a-f0-9]{64}-[a-f0-9]{64}\.part$/u.test(name)) {
      await offset(`${directory}/${name}`, root);
    }
  }
}
export async function pruneChatImageUploads() {
  await lock(pruneExpiredUploads);
}
export async function receiveChatImage(request: GatewayRequestHandlerOptions) {
  const { client, params, respond, context } = request;
  try {
    const m = input.parse(params);
    const { file, owner, uploadId } = binding(
      client,
      m,
      context.getRuntimeConfig(),
      request.sessionAccessAuthority?.target.sessionId,
    );
    if (m.uploadId !== undefined && m.uploadId !== uploadId) {
      throw new Error("Invalid reservation");
    }
    const authority = readGatewayRequestMutationAuthority(request);
    const assertUploadsAllowed = captureGatewayClientUploadCommitGuard({
      method: request.req.method,
      requestParams: params,
      context,
      client: client ?? null,
    });
    const assertBeforeMutation = () => {
      authority.assertCurrent();
      request.sessionAccessAuthority?.assertCurrent();
      assertUploadsAllowed?.();
    };
    const next = await lock(async () => {
      assertBeforeMutation();
      const root = await existingRoot();
      const current = await offset(file, root);
      if (m.content === undefined && m.offset === undefined && m.partSha256 === undefined) {
        if (current === m.sizeBytes) {
          await verify(file, m);
        }
        return current;
      }
      if (!m.content || m.uploadId !== uploadId) {
        throw new Error("Invalid part");
      }
      if (m.offset !== current) {
        return errorShape(
          ErrorCodes.INVALID_REQUEST,
          "Check the confirmed photo offset before resuming.",
          {
            details: { code: "PHOTO_OFFSET_CHANGED" },
          },
        );
      }
      const part = Buffer.from(m.content, "base64");
      if (
        !part.length ||
        part.length > 32 * 1024 ||
        part.toString("base64") !== m.content ||
        current + part.length > m.sizeBytes ||
        sha256Hex(part) !== m.partSha256
      ) {
        throw new Error("Invalid part");
      }
      if (!current && root && (await root.exists(directory))) {
        const atLimit = (names: readonly string[]) =>
          names.length >= 64 || names.filter((n) => n.startsWith(`${owner}-`)).length >= 8;
        if (atLimit(await root.list(directory))) {
          await pruneExpiredUploads();
          if (atLimit(await root.list(directory))) {
            return errorShape(
              ErrorCodes.UNAVAILABLE,
              "Finish another photo upload or wait for a slot to expire.",
              {
                retryable: true,
                details: { code: "PHOTO_UPLOAD_LIMIT" },
              },
            );
          }
        }
      }
      assertBeforeMutation();
      if (!root) {
        await ensureMediaDir();
      }
      const writable = root ?? (await store().root());
      await writable.append(file, part, { mode: 0o600, mkdir: true, assertBeforeMutation });
      const end = current + part.length;
      if (end === m.sizeBytes) {
        await verify(file, m);
      }
      return end;
    });
    if (typeof next !== "number") {
      respond(false, undefined, next);
      return;
    }
    respond(true, { uploadId, offset: next });
  } catch (error) {
    if (error instanceof SessionMutationAuthorizationChangedError) {
      respond(false, undefined, error.error);
      return;
    }
    respond(
      false,
      undefined,
      errorShape(
        ErrorCodes.INVALID_REQUEST,
        "Unable to resume this photo. Check the original file and retry the upload.",
      ),
    );
  }
}
export type ClaimedChatImage = { attachment: ChatAttachment; release: () => Promise<void> };

export async function claimChatImage(
  client: GatewayClient | null | undefined,
  target: Pick<ImageManifest, "sessionKey" | "agentId" | "idempotencyKey">,
  attachment: ChatAttachment,
  cfg: OpenClawConfig,
  assertCurrent: () => void,
  sessionId: string | undefined,
): Promise<ClaimedChatImage> {
  const m = manifest.parse({
    ...target,
    mimeType: attachment.mimeType,
    sha256: attachment.sha256,
    sizeBytes: attachment.sizeBytes,
  });
  const { file, uploadId } = binding(client, m, cfg, sessionId);
  if (attachment.imageUploadId !== uploadId) {
    throw new Error("Photo unavailable for this message");
  }
  return lock(async () => {
    const root = await existingRoot();
    if (!root || (await offset(file, root)) !== m.sizeBytes) {
      throw new Error("Photo upload incomplete or expired");
    }
    const bytes = await verify(file, m);
    assertCurrent();
    return {
      attachment: {
        type: attachment.type,
        mimeType: m.mimeType,
        fileName: attachment.fileName,
        origin: attachment.origin,
        content: bytes.toString("base64"),
      },
      release: () => lock(() => root.remove(file)),
    };
  });
}
