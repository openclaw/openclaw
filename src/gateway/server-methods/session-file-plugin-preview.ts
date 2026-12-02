import path from "node:path";
import { getPluginRegistryForContext } from "../../plugins/runtime/gateway-request-scope.js";
import { WORKSPACE_PREVIEW_MAX_BYTES } from "../workspace-file-limits.js";

export async function renderSessionFilePluginPreview(
  file: { name: string; mimeType?: string },
  bytes: Uint8Array,
): Promise<string | undefined> {
  const extension = path.extname(file.name).toLowerCase();
  // PDF may be identified from its extension in the native viewer.
  if (
    extension === ".pdf" ||
    file.mimeType === "application/pdf" ||
    bytes.byteLength > WORKSPACE_PREVIEW_MAX_BYTES
  ) {
    return undefined;
  }
  const provider = getPluginRegistryForContext()?.filePreviewProviders.find((entry) =>
    entry.provider.extensions.includes(extension),
  )?.provider;
  if (!provider) {
    return undefined;
  }
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const text = await Promise.race([
      provider.render({ filename: file.name, mimeType: file.mimeType, bytes }, controller.signal),
      new Promise<undefined>((resolve) => {
        timeout = setTimeout(() => {
          resolve(undefined);
          controller.abort();
        }, 1000);
        timeout.unref();
      }),
    ]);
    return typeof text === "string" && text.length <= 65536 && Buffer.byteLength(text) <= 65536
      ? text
      : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
  }
}
