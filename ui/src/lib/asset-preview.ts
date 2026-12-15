import { isTextAttachment } from "./media-file-extension.ts";

export function selectAssetPreview(
  asset: { title: string; mimeType?: string | null },
  source: "workspace" | "file-download" | "attachment",
): "pdf" | "text" | "stl" | null {
  const mimeType = asset.mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (
    mimeType === "model/stl" ||
    mimeType === "application/sla" ||
    ((!mimeType || mimeType === "application/octet-stream" || mimeType === "text/plain") &&
      /\.stl$/i.test(asset.title))
  ) {
    return "stl";
  }
  if (source === "workspace") {
    return asset.mimeType === "application/pdf" ? "pdf" : null;
  }
  if (
    mimeType === "application/pdf" ||
    ((!mimeType || mimeType === "application/octet-stream") && /\.pdf$/i.test(asset.title))
  ) {
    return "pdf";
  }
  return source === "attachment" && isTextAttachment(mimeType, asset.title) ? "text" : null;
}
