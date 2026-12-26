import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enSessionRecovery = {
  connection: {
    sessionMoveRefreshFailed:
      "Couldn’t refresh sessions after the move. The move was saved. Try again. {error}",
    sessionMoveUncertain:
      "Couldn’t confirm the session move. Refresh and check its group before retrying. {error}",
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
