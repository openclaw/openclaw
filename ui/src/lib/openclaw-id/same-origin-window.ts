/** Opens a page on this origin and keeps the opener, so the page can reply through window.opener. */
export function openSameOriginWindow(path: string): WindowProxy | null {
  const url = URL.parse(path, window.location.href);
  if (!url || url.origin !== window.location.origin) {
    return null;
  }
  return window.open(url.href, "_blank");
}
