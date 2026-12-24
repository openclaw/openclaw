import { isIncognitoSessionKey } from "../routing/session-key.js";
import { isCronRunSessionKey } from "../sessions/session-key-utils.js";
import { isPhantomSessionRow } from "../shared/session-list-visibility.js";
import type { TuiSessionList } from "./tui-backend.js";

export const TUI_RECENT_SESSIONS_ACTIVE_MINUTES = 7 * 24 * 60;
export const TUI_SESSION_PICKER_LIMIT = 50;

export function isListedTuiSession(session: TuiSessionList["sessions"][number]): boolean {
  return !(
    session.archived ||
    session.incognito ||
    isIncognitoSessionKey(session.key) ||
    isCronRunSessionKey(session.key) ||
    isPhantomSessionRow(session.key, session)
  );
}
