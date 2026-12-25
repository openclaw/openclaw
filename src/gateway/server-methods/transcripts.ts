import {
  ErrorCodes,
  errorShape,
  validateTranscriptsListParams,
  validateTranscriptsGetParams,
  validateTranscriptsSummarizeParams,
  validateTranscriptsExportParams,
  validateTranscriptsStatusParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveStateDir } from "../../config/paths.js";
import type { TranscriptLibrary } from "../../transcripts/library-runtime.js";
import { TranscriptLibraryError } from "../../transcripts/store-errors.js";
import { operatorSessionCap } from "../operator-role-policy.js";
import { isGatewayAdmin } from "../session-sharing.js";
import { formatForLog } from "../ws-log.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandler, GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayHandler, type Validator } from "./validation.js";

function transcriptMethod<T>(
  method: string,
  validate: Validator<T>,
  read: (library: TranscriptLibrary, params: T) => Promise<unknown>,
): GatewayRequestHandler {
  return defineValidatedGatewayHandler(method, validate, async (options) => {
    const { params, context, client, respond } = options;
    const cfg = context.getRuntimeConfig();
    if (
      !isGatewayAdmin(client) &&
      ["none", "invited"].includes(operatorSessionCap(client, cfg) ?? "")
    ) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.FORBIDDEN,
          "The transcript archive includes sessions hidden by your operator role; ask a Gateway administrator for archive access.",
        ),
      );
      return;
    }
    try {
      const authority = readGatewayRequestMutationAuthority(options);
      const assertCurrent = () => {
        authority.assertCurrent();
        if (
          !isGatewayAdmin(client) &&
          ["none", "invited"].includes(operatorSessionCap(client, context.getRuntimeConfig()) ?? "")
        ) {
          throw new Error("Transcript archive access changed");
        }
      };
      const stateDir = resolveStateDir();
      const { openTranscriptLibrary } = await import("../../transcripts/library-runtime.js");
      assertCurrent();
      const library = openTranscriptLibrary({ stateDir, cfg, assertCurrent });
      const result = await read(library, params);
      assertCurrent();
      respond(true, result);
    } catch (error) {
      if (!(error instanceof TranscriptLibraryError)) {
        context.logGateway.warn(`${method} failed: ${formatForLog(error)}`);
      }
      respond(
        false,
        undefined,
        error instanceof TranscriptLibraryError
          ? errorShape(ErrorCodes.INVALID_REQUEST, error.message, {
              details: {
                type: error.type,
                ...(error.maxBytes !== undefined ? { maxBytes: error.maxBytes } : {}),
              },
            })
          : errorShape(
              ErrorCodes.UNAVAILABLE,
              `${method === "transcripts.summarize" ? "The meeting summary could not be generated" : "The transcript archive could not be read"}. Check Gateway diagnostics and retry.`,
            ),
      );
    }
  });
}

export const transcriptsHandlers: GatewayRequestHandlers = {
  "transcripts.list": transcriptMethod(
    "transcripts.list",
    validateTranscriptsListParams,
    (library, params) => library.list(params),
  ),
  "transcripts.get": transcriptMethod(
    "transcripts.get",
    validateTranscriptsGetParams,
    (library, params) => library.get(params),
  ),
  "transcripts.summarize": transcriptMethod(
    "transcripts.summarize",
    validateTranscriptsSummarizeParams,
    (library, params) => library.summarize(params),
  ),
  "transcripts.export": transcriptMethod(
    "transcripts.export",
    validateTranscriptsExportParams,
    (library, params) => library.export(params),
  ),
  "transcripts.status": transcriptMethod(
    "transcripts.status",
    validateTranscriptsStatusParams,
    (library) => library.status(),
  ),
};
