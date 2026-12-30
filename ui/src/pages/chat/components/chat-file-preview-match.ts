import { createMemo } from "solid-js";
import { isSvgImageMediaPath } from "../../../lib/media-file-extension.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { sharedPluginsProjection } from "../../../lib/reactive/shared-application-projections.ts";

export const DOCUMENT_PREVIEW_MAX_BYTES = 16 * 1024 * 1024;

export function createFilePreviewRendererForName(
  target: () => { name: string; mimeType?: string } | undefined,
) {
  const plugins = useOptionalApplication()?.plugins;
  const runtime = plugins && sharedPluginsProjection(plugins);
  return createMemo(() => {
    const item = target();
    if (!item) {
      return undefined;
    }
    const mimeType = item.mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    if (
      mimeType === "text/markdown" ||
      mimeType === "application/pdf" ||
      mimeType === "text/html" ||
      /\.(?:md|markdown|mkd|pdf|html?)$/i.test(item.name) ||
      isSvgImageMediaPath(item.name, mimeType)
    ) {
      return undefined;
    }
    const extension = item.name.match(/\.([a-z0-9_-]+)$/i)?.[1]?.toLowerCase();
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
