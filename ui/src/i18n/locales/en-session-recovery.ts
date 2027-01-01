import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enSessionRecovery = {
  connection: {
    sessionMoveRefreshFailed:
      "Couldn’t refresh sessions after the move. The move was saved. Try again. {error}",
    sessionMoveFailed: "Couldn’t move the session. Try again. {error}",
    sessionOperationCompletedPreviousConnection:
      "The session operation completed on the previous connection. Check the current session list before continuing.",
    sessionOperationCompletedPreviousConnectionWithRefreshError:
      "Couldn’t refresh sessions. The operation completed on the previous connection. Try again. {error}",
  },
} satisfies TranslationMap;

export const registerSessionRecoveryEnglish = Object.assign(
  () => Object.assign(en.connection, enSessionRecovery.connection),
  { catalog: enSessionRecovery },
);
