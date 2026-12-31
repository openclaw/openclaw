import { createMemo } from "solid-js";
import { isSvgImageMediaPath } from "../../../lib/media-file-extension.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { sharedPluginsProjection } from "../../../lib/reactive/shared-application-projections.ts";

export const DOCUMENT_PREVIEW_MAX_BYTES = 16 * 1024 * 1024;

export function attachmentFilePluginPreviewName(name: string, contentType?: string) {
  const mimeType = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  if (
    mimeType === "text/markdown" ||
    mimeType === "application/pdf" ||
    mimeType === "text/html" ||
    /\.(?:md|markdown|mkd|pdf|html?)$/i.test(name) ||
    isSvgImageMediaPath(name, mimeType)
  ) {
    return undefined;
  }
  return name;
}

export function createFilePreviewRendererForName(target: () => string | undefined) {
  const plugins = useOptionalApplication()?.plugins;
  const runtime = plugins && sharedPluginsProjection(plugins);
  return createMemo(() => {
    const extension = target()
      ?.match(/\.([a-z0-9_-]+)$/i)?.[1]
      ?.toLowerCase();
    if (!extension) {
      return undefined;
    }
    const match = runtime
      ?.read()
      .registrations("filePreviewRenderers")
      .find((entry) => entry.value.extensions.includes(extension));
    return match && { key: match.key, signal: match.signal };
  });
}
