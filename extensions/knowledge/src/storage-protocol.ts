import type { VaultAccess } from "./access.js";
import type { GitChannel } from "./git-command.js";
import type { LiveState } from "./live-state.js";

export type HostMessage<Op extends string = string> =
  | { type: "invalidate" }
  | {
      type: "call";
      id: number;
      op: Op;
      input: unknown;
      scope: VaultAccess["scope"];
      agentId: string;
      activity?: VaultAccess["activity"];
    };
export type WorkerMessage =
  | { type: "changed" }
  | GitChannel
  | { type: "assert"; id: number }
  | { type: "done"; id: number; ok: true; value: unknown; live: LiveState["state"] }
  | { type: "done"; id: number; ok: false; message: string };
export const AUTHORITY_REVOKED = "Knowledge operation ended. Retry the original request.";
