import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionTranscriptWriteScope } from "../config/sessions/session-accessor.types.js";
import { withSessionTranscriptWriteAssertion } from "../config/sessions/transcript-write-context.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  ACCESS_PROGRAM_FALLBACK_CUSTOM_TYPE,
  formatAccessProgramFallbackNotice,
  type AccessProgramFallback,
} from "../shared/access-program-notice.js";

const log = createSubsystemLogger("access-program");

export async function persistAccessProgramFallbackNotice(params: {
  scope: SessionTranscriptWriteScope & { agentId: string; sessionId: string; sessionKey: string };
  fallback: AccessProgramFallback;
  noticeKey: string;
  assertCurrent?: () => void;
}): Promise<boolean> {
  const { scope, fallback, noticeKey } = params;
  if (fallback.previous === fallback.program) {
    return false;
  }
  const write = async () => {
    try {
      const { appendSessionTranscriptReport, publishTranscriptUpdate } =
        await import("../config/sessions/session-accessor.js");
      const result = await appendSessionTranscriptReport(scope, {
        kind: "custom",
        customTypes: [ACCESS_PROGRAM_FALLBACK_CUSTOM_TYPE],
        selectReport: (latest) => {
          const details = asOptionalRecord(latest?.details);
          return details?.noticeKey === noticeKey &&
            details.previous === fallback.previous &&
            details.program === fallback.program
            ? undefined
            : {
                customType: ACCESS_PROGRAM_FALLBACK_CUSTOM_TYPE,
                content: formatAccessProgramFallbackNotice(fallback),
                display: true,
                excludeFromContext: true,
                details: { noticeKey, ...fallback },
              };
        },
      });
      if (!result.ok) {
        log.warn("Access fallback notice was not recorded.");
        return false;
      }
      await publishTranscriptUpdate(scope);
      return true;
    } catch {
      params.assertCurrent?.();
      log.warn("Access fallback notice was not recorded.");
      return false;
    }
  };
  return params.assertCurrent
    ? withSessionTranscriptWriteAssertion(scope, params.assertCurrent, write)
    : write();
}
