import { escapeHtml } from "../shared/html-escape.js";

// The document may be opened on another trusted Gateway origin. Its CSP admits only same-origin media.
export function publicSessionPreviewPath(assetUrl: string): string {
  const { pathname, search } = new URL(assetUrl);
  return escapeHtml(pathname + search);
}

// Run once on initial navigation. Refreshes and browser playback denials leave native controls usable.
export const PUBLIC_SESSION_PREVIEW_START_SCRIPT = `{
  const preview=document.querySelector("video[data-public-preview]");
  if(preview&&!window.matchMedia("(prefers-reduced-motion: reduce), (prefers-reduced-data: reduce)").matches&&!window.navigator.connection?.saveData){
    preview.play().catch(()=>{});
  }
}`;
