import { sessionRefFromPath } from "../app-session-route-paths.ts";
import { getSafeLocalStorage } from "../local-storage.ts";
import { loadSettings } from "./settings.ts";

const STORAGE_KEY = "openclaw.control.chatPanelFold.v1";

export function rememberChatPanelFold(session: string | null) {
  const storage = getSafeLocalStorage();
  if (!session) {
    storage?.removeItem(STORAGE_KEY);
    return;
  }
  const { innerWidth: width, innerHeight: height } = window;
  storage?.setItem(
    STORAGE_KEY,
    JSON.stringify({ path: location.pathname, session, width, height }),
  );
}

export function restoredChatPanelFold(basePath: string): string | null {
  let shown;
  try {
    shown = JSON.parse(getSafeLocalStorage()?.getItem(STORAGE_KEY) ?? "null");
  } catch {
    return null;
  }
  if (shown?.width !== window.innerWidth || shown.height !== window.innerHeight) {
    return null;
  }
  return shown.path === location.pathname ||
    (!sessionRefFromPath(location.pathname, basePath) &&
      shown.session === loadSettings().sessionKey)
    ? shown.session
    : null;
}
