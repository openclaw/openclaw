import { appendSessionTranscriptReport } from "../../config/sessions/session-accessor.sqlite-transcript-reports.js";
import {
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context-store.js";
import { withSessionTranscriptWriteAssertion } from "../../config/sessions/transcript-write-context.js";
import { getInProcessGatewayToolContext } from "./in-process-gateway.js";
import { captureSessionControlAuthority } from "./sessions-operator-authority.js";

export async function reportDeferredSessionVisibilityFailure(params: {
  operation: "archive" | "snooze";
  outcome: "failed" | "unconfirmed";
  target: { agentId: string; storePath: string; sessionKey: string; sessionId: string };
  gateway: ReturnType<typeof getInProcessGatewayToolContext>;
  assertCurrent?: SessionSourceAssertion;
}) {
  const { operation, outcome, target } = params;
  const customType = `session-${operation}-failed`;
  const source = captureSessionControlAuthority();
  const report = await runWithoutOwnedSessionTranscriptWrites(() =>
    withSessionTranscriptWriteAssertion(
      target,
      composeSessionSourceAssertion(
        [source?.assertCurrent, params.assertCurrent],
        (assertSources) => {
          assertSources();
          if (getInProcessGatewayToolContext() !== params.gateway) {
            throw new Error("Deferred session visibility notice belongs to another Gateway");
          }
        },
      ),
      () =>
        appendSessionTranscriptReport(target, {
          kind: "custom",
          customTypes: [customType],
          selectReport: () => ({
            customType,
            content:
              operation === "archive"
                ? outcome === "failed"
                  ? "This session wasn’t archived. Ask OpenClaw to try again."
                  : "The scheduled session archive could not be confirmed. Check whether this session is archived before trying again."
                : outcome === "failed"
                  ? "The requested snooze time isn’t set. Ask OpenClaw to try again."
                  : "OpenClaw couldn’t confirm the snooze. Check whether this session is snoozed before asking for a new time.",
            display: true,
            excludeFromContext: true,
            details: { operation, outcome },
          }),
        }),
    ),
  );
  if (!report.ok) {
    if (operation === "snooze" && report.error.code === "session-rebound") {
      return;
    }
    throw new Error("Session visibility notice unavailable: " + report.error.code);
  }
}
