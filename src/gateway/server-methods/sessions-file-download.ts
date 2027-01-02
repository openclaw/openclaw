import { detectMime } from "@openclaw/media-core/mime";
import { resolveScratchFilePath, ScratchFileExpiredError } from "../../infra/scratch-expiry.js";
import { isWorkspaceScratchPath } from "../../shared/scratch-expiry.js";
import { canCreateArtifactDownload, createArtifactDownload } from "../artifact-download-grants.js";
import { resolveByteResponse } from "../http-byte-range.js";
import { WORKSPACE_DOWNLOAD_CHUNK_BYTES } from "../workspace-file-limits.js";
import {
  readSessionFileDownloadRange,
  readSessionFileDownloadWindow,
  streamLocalSessionFile,
} from "./session-file-download.js";
import type { createSessionFileReadAuthority } from "./session-file-read-authority.js";
import { respondSessionFileNotFound, sessionFilesError } from "./session-files-errors.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import {
  downloadRepositoryArtifact,
  streamRepositoryArtifact,
} from "./session-repository-artifacts.js";
import type { SessionWorkspaceAccess } from "./session-repository-workspace-access.js";
import type { GatewayRequestHandlerOptions } from "./types.js";
import type { LoadedSessionFiles } from "./workspace-files.js";

export async function* streamSessionFileWindows(params: {
  read: (
    offset: number,
    identity: string,
    signal: AbortSignal,
  ) => Promise<{ status: "ok"; identity: string; data: string } | { status: "missing" }>;
  identity: string;
  size: number;
  start: number;
  end: number;
  signal: AbortSignal;
  assertCurrent: () => void;
}) {
  const { identity, size, end, signal, assertCurrent } = params;
  for (let offset = params.start; offset < end;) {
    signal.throwIfAborted();
    assertCurrent();
    const window = await params.read(offset, identity, signal);
    signal.throwIfAborted();
    assertCurrent();
    if (window.status !== "ok" || window.identity !== identity) {
      throw new Error("Session file became unavailable during download.");
    }
    const bytes = Buffer.from(window.data, "base64");
    if (bytes.length !== Math.min(WORKSPACE_DOWNLOAD_CHUNK_BYTES, size - offset)) {
      throw new Error("Session file download returned an incomplete byte window.");
    }
    yield bytes.subarray(0, end - offset);
    offset += bytes.length;
  }
}

export async function respondSessionFileDownload(params: {
  options: GatewayRequestHandlerOptions;
  path: string;
  loaded: LoadedSessionFiles;
  repository: SessionWorkspaceAccess;
  hostRead: ReturnType<typeof createSessionFileReadAuthority>;
  assertSessionCurrent: () => void;
  release: () => void;
  onGrantCreated: () => void;
}): Promise<void> {
  const { options, repository, hostRead } = params;
  const { respond } = options;
  if (!canCreateArtifactDownload(options.client)) {
    respond(
      false,
      undefined,
      sessionFilesError(
        "session_file_download_unavailable",
        "File downloads require a live Gateway connection.",
      ),
    );
    return;
  }
  const authority = readGatewayRequestMutationAuthority(options);
  const assertCurrent = () => {
    authority.assertCurrent();
    params.assertSessionCurrent();
    repository?.assertCurrent();
    hostRead.assertCurrent();
  };
  const read = (offset?: number, identity?: string, signal?: AbortSignal) =>
    repository?.kind === "active"
      ? repository.inspect(
          "download",
          {
            files: params.loaded.files,
            path: params.path,
            offset,
            identity,
          },
          assertCurrent,
          signal,
        )
      : readSessionFileDownloadWindow({
          ...params.loaded,
          path: params.path,
          offset,
          identity,
          authorizeHostRead: hostRead.authorizeHostRead,
          assertCurrent,
        });
  const prepare = (signal?: AbortSignal) =>
    repository?.kind === "stored"
      ? downloadRepositoryArtifact(repository, params.path)
      : read(undefined, undefined, signal);
  const initial = await prepare();
  assertCurrent();
  if (initial.status === "missing") {
    respondSessionFileNotFound(
      respond,
      params.path,
      "reason" in initial && initial.reason === "outside_session_boundary"
        ? "outside_session_boundary"
        : undefined,
    );
    return;
  }
  const { filename, size, identity } = initial;
  const mimeType = (await detectMime({ filePath: filename })) ?? "application/octet-stream";
  const artifact = {
    id: identity,
    type: "file",
    title: filename,
    mimeType,
    sizeBytes: size,
    download: { mode: "url" as const },
  };
  const publish = () => {
    assertCurrent();
    const download = createArtifactDownload({
      client: options.client,
      prepared: { artifact, digest: identity },
      assertCurrent,
      release: params.release,
      read: async (request, preparationSignal) => {
        if (!repository) {
          const response = resolveByteResponse({
            file: { size },
            method: request.method,
            request: { headers: request.headers, headersDistinct: {} },
          });
          const noBody =
            request.method === "HEAD" ||
            response.kind === "not-modified" ||
            response.kind === "unsatisfiable";
          const start = response.kind === "partial" ? response.range.start : 0;
          const end = response.kind === "partial" ? response.range.end + 1 : size;
          if (noBody || end - start <= WORKSPACE_DOWNLOAD_CHUNK_BYTES) {
            const readRange = await readSessionFileDownloadRange({
              ...params.loaded,
              path: params.path,
              expectedIdentity: request.expectedDigest,
              start,
              end: noBody ? start : end,
              signal: preparationSignal,
              authorizeHostRead: hostRead.authorizeHostRead,
              assertCurrent,
            });
            assertCurrent();
            if (
              readRange.status === "missing" &&
              readRange.reason !== "outside_session_boundary" &&
              (isWorkspaceScratchPath(params.path) || resolveScratchFilePath(params.path))
            ) {
              throw new ScratchFileExpiredError();
            }
            if (readRange.status !== "ok") {
              return undefined;
            }
            const result = () => ({
              artifact,
              response,
              ...(noBody ? {} : { body: readRange.body }),
            });
            return hostRead.hasHostRead() ? hostRead.withCurrent(result) : result();
          }
        }
        const current = await prepare(preparationSignal);
        assertCurrent();
        if (
          current.status === "missing" &&
          !("reason" in current && current.reason === "outside_session_boundary") &&
          (isWorkspaceScratchPath(params.path) || resolveScratchFilePath(params.path))
        ) {
          throw new ScratchFileExpiredError();
        }
        if (current.status !== "ok" || current.identity !== request.expectedDigest) {
          return undefined;
        }
        const response = resolveByteResponse({
          file: { size },
          method: request.method,
          request: { headers: request.headers, headersDistinct: {} },
        });
        const result = () => ({
          artifact,
          response,
          ...(request.method === "HEAD" ||
          response.kind === "not-modified" ||
          response.kind === "unsatisfiable"
            ? {}
            : {
                async *stream(signal: AbortSignal) {
                  const start = response.kind === "partial" ? response.range.start : 0;
                  const end = response.kind === "partial" ? response.range.end + 1 : size;
                  if (repository?.kind === "stored") {
                    yield* streamRepositoryArtifact(repository, identity, start, end, signal);
                    return;
                  }
                  if (!repository) {
                    yield* streamLocalSessionFile({
                      ...params.loaded,
                      path: params.path,
                      identity,
                      start,
                      end,
                      signal,
                      authorizeHostRead: hostRead.authorizeHostRead,
                      assertCurrent,
                    });
                    return;
                  }
                  yield* streamSessionFileWindows({
                    read,
                    identity,
                    size,
                    start,
                    end,
                    signal,
                    assertCurrent,
                  });
                },
              }),
        });
        return hostRead.hasHostRead() ? hostRead.withCurrent(result) : result();
      },
    });
    params.onGrantCreated();
    respond(true, { filename, mimeType, ...download });
  };
  if (hostRead.hasHostRead()) {
    await hostRead.withCurrent(publish);
  } else {
    publish();
  }
}
