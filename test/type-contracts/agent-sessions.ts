import type { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import { expectTypeOf } from "vitest";

expectTypeOf<SessionManager["persist"]>().toBeFunction();

expectTypeOf<typeof import("openclaw/plugin-sdk/agent-sessions")>().not.toHaveProperty(
  "prepareSessionToolResult",
);
expectTypeOf<typeof import("openclaw/plugin-sdk/agent-sessions")>().not.toHaveProperty(
  "setSessionToolResultPreparer",
);
