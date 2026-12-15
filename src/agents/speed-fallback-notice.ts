import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionTranscriptWriteScope } from "../config/sessions/session-accessor.types.js";
import { withSessionTranscriptWriteAssertion } from "../config/sessions/transcript-write-context.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  formatSpeedFallbackNotice,
  REQUEST_SPEEDS,
  SPEED_FALLBACK_CUSTOM_TYPE,
  type SpeedFallback,
} from "../shared/speed-fallback.js";

const log = createSubsystemLogger("speed-fallback");

export function createSpeedFallbackNotifier(params: {
  scope?: SessionTranscriptWriteScope;
  provider: string;
  model: string;
  assertCurrent: () => void;
  notify: (text: string) => void | Promise<void>;
}) {
  const { scope, assertCurrent } = params;
  let last: SpeedFallback | undefined;
  const append = async (fallback: SpeedFallback): Promise<boolean> => {
    if (!scope) {
      if (
        last?.requested === fallback?.requested &&
        last?.selected === fallback?.selected &&
        last?.provider === fallback?.provider &&
        last?.model === fallback?.model
      ) {
        return false;
      }
      last = fallback;
      return true;
    }
    return withSessionTranscriptWriteAssertion(scope, assertCurrent, async () => {
      const { appendSessionTranscriptReport, publishTranscriptUpdate } =
        await import("../config/sessions/session-accessor.js");
      let changed = false;
      const result = await appendSessionTranscriptReport(scope, {
        kind: "custom",
        customTypes: [SPEED_FALLBACK_CUSTOM_TYPE],
        selectReport: (latest) => {
          const details = asOptionalRecord(latest?.details);
          const selectionKey = JSON.stringify([fallback.provider, fallback.model]);
          const sameModel = details?.selectionKey === selectionKey;
          if (
            sameModel &&
            details.provider === fallback.provider &&
            details.model === fallback.model &&
            details.requested === fallback.requested &&
            typeof details.selected === "string" &&
            REQUEST_SPEEDS.findIndex((speed) => speed === details.selected) >=
              REQUEST_SPEEDS.indexOf(fallback.selected)
          ) {
            changed = false;
            return undefined;
          }
          changed = true;
          return {
            customType: SPEED_FALLBACK_CUSTOM_TYPE,
            display: true,
            excludeFromContext: true,
            content: formatSpeedFallbackNotice(fallback),
            details: {
              ...fallback,
              selectionKey,
            },
          };
        },
      });
      if (!result.ok) {
        throw new Error("Speed fallback notice could not be recorded.");
      }
      if (changed) {
        await publishTranscriptUpdate(scope);
      }
      return changed;
    });
  };
  return async (fallback: SpeedFallback) => {
    assertCurrent();
    log.warn(formatSpeedFallbackNotice(fallback), { reason: fallback.reason });
    let changed = true;
    try {
      changed = await append(fallback);
    } catch {
      log.warn("Speed fallback notice could not be recorded; continuing the reply.");
    }
    if (changed) {
      assertCurrent();
      await params.notify(formatSpeedFallbackNotice(fallback));
    }
  };
}
