import { openClawIdDocumentConfig } from "./openclaw-id-document.ts";

export function hasEmbedderTransport(): boolean {
  return (
    typeof window !== "undefined" &&
    window["__openclawTransport"] !== undefined &&
    openClawIdDocumentConfig() !== null
  );
}

export function isRemoteControlUiIngress(): boolean {
  return (
    typeof document !== "undefined" &&
    document.documentElement.getAttribute("data-openclaw-remote-ingress") === "true"
  );
}
