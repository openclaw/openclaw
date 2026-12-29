import { ARTIFACT_DOWNLOAD_PATH } from "../../../packages/gateway-protocol/src/artifact-download.ts";
import type { ChatImageRenditionWidth } from "../../../src/shared/chat-image-renditions.js";
import { normalizeBasePath } from "../app-route-paths.ts";
import { fetchControlUiResource } from "../app/browser-http.ts";
import { isSameOriginGateway } from "../app/gateway-control-ui-reload.ts";
import { resolveUiRequestTimeoutMs } from "../lib/ui-timeouts.ts";
import { isHttpArtifactDownloadUrl } from "./artifact-download-url.ts";
import type { GatewayBrowserClient } from "./gateway.ts";
import type { ArtifactDownloadResult } from "./types.ts";

type ArtifactDownloadHost = {
  connected: boolean;
  client?: GatewayBrowserClient | null;
  connectionEpoch?: number;
  resourceBasePath?: string;
};

type ArtifactDownloadParams = {
  sessionKey: string;
  agentId?: string;
  artifactId: string;
  variant?: "full" | "thumbnail";
  previewWidth?: ChatImageRenditionWidth;
};

export async function downloadArtifact(
  state: ArtifactDownloadHost,
  { variant, previewWidth, ...params }: ArtifactDownloadParams,
  signal?: AbortSignal,
  options?: { readBinary?: boolean },
): Promise<(ArtifactDownloadResult & { blob?: Blob }) | null> {
  const { client, connectionEpoch, resourceBasePath } = state;
  if (!state.connected || !client) {
    return null;
  }
  const managedArtifact = /^artifact_managed_(?:image|media)_/u.test(params.artifactId);
  const useHttp =
    !managedArtifact &&
    (globalThis.location?.protocol === "https:" || variant === "thumbnail") &&
    isSameOriginGateway(client.gatewayUrl);
  const isCurrent = () =>
    !signal?.aborted &&
    state.connected &&
    state.client === client &&
    state.connectionEpoch === connectionEpoch;
  const budget = resolveUiRequestTimeoutMs("ui.artifact.download", 30_000);
  const deadline = budget.defaultTimeout ? undefined : performance.now() + budget.timeoutMs;
  const remaining = () => {
    if (deadline === undefined) {
      return budget.timeoutMs;
    }
    const ms = Math.ceil(deadline - performance.now());
    if (ms <= 0) {
      throw new DOMException("Artifact download timed out", "TimeoutError");
    }
    return ms;
  };
  const request = async (http: boolean) => {
    if (!isCurrent()) {
      return null;
    }
    const result = await client.request<ArtifactDownloadResult | null>(
      "artifacts.download",
      {
        ...params,
        ...(variant === "thumbnail" && !managedArtifact
          ? { previewWidth: previewWidth ?? 960 }
          : {}),
        ...(http ? { transport: "http" } : {}),
      },
      { ...budget, timeoutMs: remaining(), signal },
    );
    return isCurrent() ? result : null;
  };
  const result = await request(useHttp);
  if (!result) {
    return null;
  }
  const url = result.url?.trim();
  if (!useHttp || !url?.startsWith(ARTIFACT_DOWNLOAD_PATH)) {
    return result;
  }
  const download = {
    ...result,
    url: `${normalizeBasePath(resourceBasePath ?? "")}${url}${variant === "thumbnail" ? "?variant=thumbnail&width=" + (previewWidth ?? 960) : ""}`,
  };
  const mimeType = result.artifact.mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!options?.readBinary && !/^(?:image\/|text\/|application\/json$)/u.test(mimeType)) {
    return download;
  }
  try {
    if (!isHttpArtifactDownloadUrl(download.url, resourceBasePath)) {
      throw new Error("Invalid artifact download URL");
    }
    const expiry = AbortSignal.timeout(remaining());
    const response = await fetchControlUiResource(download.url, {
      credentials: "same-origin",
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, expiry]) : expiry,
    });
    if (!response.ok) {
      throw new Error(`Artifact download failed (${response.status})`);
    }
    if (
      response.headers.get("content-disposition")?.split(";", 1)[0]?.trim().toLowerCase() !==
      "attachment"
    ) {
      throw new Error("Artifact download returned an unexpected content disposition");
    }
    const blob = await response.blob();
    const blobType = blob.type.split(";", 1)[0]?.trim().toLowerCase();
    if (
      blobType !== (mimeType || "application/octet-stream") &&
      !(
        variant === "thumbnail" &&
        result.artifact.type === "image" &&
        (blobType === "image/jpeg" || blobType === "image/webp")
      )
    ) {
      throw new Error("Artifact download returned an unexpected content type");
    }
    return isCurrent() ? { ...download, blob } : null;
  } catch {
    return await request(false);
  }
}

const ARTIFACT_IMAGE_MIME = /^image\/(?:png|jpeg|gif|webp|avif)$/u;

export async function resolveArtifactDownloadSource(
  state: ArtifactDownloadHost,
  params: ArtifactDownloadParams,
  signal?: AbortSignal,
): Promise<{ url: string; expiresAt?: string; blob?: Blob } | null> {
  const result = await downloadArtifact(state, params, signal);
  if (
    result?.blob &&
    (result.artifact.type !== "image" ||
      !ARTIFACT_IMAGE_MIME.test(result.blob.type.split(";", 1)[0]?.trim().toLowerCase() ?? ""))
  ) {
    return null;
  }
  if (
    result?.encoding === "base64" &&
    result.artifact.type === "image" &&
    ARTIFACT_IMAGE_MIME.test(result.artifact.mimeType ?? "") &&
    result.data
  ) {
    return { url: `data:${result.artifact.mimeType};base64,${result.data}` };
  }
  const url = result?.url?.trim();
  if (!url) {
    return null;
  }
  const expiresAt = result?.expiresAt?.trim();
  return {
    url,
    ...(expiresAt ? { expiresAt } : {}),
    ...(result?.blob ? { blob: result.blob } : {}),
  };
}
