import {
  MAX_PROTECTED_COMMAND_INPUT_BYTES,
  PROTECTED_COMMAND_PROMPT_ID,
} from "../../../packages/gateway-protocol/src/protected-command-input.js";
import type { createProtectedCommandSubmissions } from "../protected-command-submission.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandler } from "./types.js";

export function createProtectedCommandInputHandler(
  submissions: ReturnType<typeof createProtectedCommandSubmissions>,
): GatewayRequestHandler {
  return async (options) => {
    const { client, hasCurrentClientAuthority, params, respond } = options;
    const profileId = client?.authenticatedUserProfile?.profileId;
    if (!profileId || !hasCurrentClientAuthority) {
      respond(true, { status: "denied" });
      return;
    }
    const id = params.id;
    const value = params.value;
    if (
      Object.keys(params).length !== 2 ||
      typeof id !== "string" ||
      !PROTECTED_COMMAND_PROMPT_ID.test(id) ||
      typeof value !== "string" ||
      !value ||
      Buffer.byteLength(value, "utf8") > MAX_PROTECTED_COMMAND_INPUT_BYTES
    ) {
      respond(true, { status: "invalid" });
      return;
    }
    const authority = readGatewayRequestMutationAuthority(options);
    const status = await submissions.submit(
      id,
      {
        profileId,
        assertCurrent: () => {
          authority.assertCurrent();
          if (!hasCurrentClientAuthority()) {
            throw new Error("Protected input submitter is no longer current");
          }
        },
      },
      Buffer.from(value, "utf8"),
    );
    respond(true, { status });
  };
}
