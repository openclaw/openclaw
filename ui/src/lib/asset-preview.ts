import { isTextAttachment } from "./media-file-extension.ts";

export function selectAssetPreview(
  asset: { title: string; mimeType?: string | null },
  source: "workspace" | "file-download" | "attachment",
): "pdf" | "text" | null {
  if (source === "workspace") {
    return asset.mimeType === "application/pdf" ? "pdf" : null;
  }
  const mimeType = asset.mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (
    mimeType === "application/pdf" ||
    ((!mimeType || mimeType === "application/octet-stream") && /\.pdf$/i.test(asset.title))
  ) {
    return "pdf";
  }
  return source === "attachment" && isTextAttachment(mimeType, asset.title) ? "text" : null;
}
