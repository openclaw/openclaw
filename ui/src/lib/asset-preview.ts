function isTextAttachment(mimeType: string, filename: string): boolean {
  if (mimeType.startsWith("text/")) {
    return true;
  }
  if (
    /^application\/(?:(?:[\w.-]+\+)?(?:json|xml)|javascript|x-javascript|yaml|x-yaml)$/.test(
      mimeType,
    )
  ) {
    return true;
  }
  return (
    (!mimeType || mimeType === "application/octet-stream") &&
    /\.(?:txt|md|markdown|html?|log|csv|tsv|json|jsonl|xml|yaml|yml)$/i.test(filename)
  );
}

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
