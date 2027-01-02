import {
  isAgentRunDirectAbortReason,
  isAgentRunRestartAbortReason,
} from "../../agents/run-termination.js";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { sendCronAnnouncePayloadStrict } from "../delivery.js";
import { createCronRunDiagnosticsFromError, mergeCronRunDiagnostics } from "../run-diagnostics.js";
import { cronAbortErrorClassification } from "../service/execution-errors.js";
import type { CronRunDiagnostics } from "../types.js";

export type CronAnnouncement = Parameters<typeof sendCronAnnouncePayloadStrict>[0];

const unsent = (reason: string) =>
  `Some earlier files may not have been sent. Check the chat to see which arrived. Reason: ${reason}`;

function describeStop(signal: AbortSignal): string {
  if (cronAbortErrorClassification(signal).kind === "reason") {
    return "The automation ran out of time.";
  }
  if (isAgentRunRestartAbortReason(signal.reason)) {
    return "The Gateway stopped or restarted.";
  }
  return isAgentRunDirectAbortReason(signal.reason)
    ? "The run was stopped."
    : formatErrorMessage(signal.reason);
}

export async function sendCronFollowUps(
  answer: CronAnnouncement,
  followUps: ReplyPayload[],
  recordWarnings: (warnings?: CronRunDiagnostics) => void,
) {
  const { abortSignal } = answer;
  const waiting = new Set(followUps);
  const failures = new Set<string>();
  const history = new Set<string>();
  let writingHistory = false;
  const record = () => {
    const stopped = abortSignal.aborted;
    const warnings = [
      ...history,
      failures.size > 0 && unsent([...failures].join("; ")),
      stopped &&
        writingHistory &&
        "An earlier file was sent, but the run ended before it was added to the conversation.",
      stopped && waiting.size > 0 && unsent(describeStop(abortSignal)),
    ].filter((text) => text !== false);
    recordWarnings(
      mergeCronRunDiagnostics(
        ...warnings.map((text) =>
          createCronRunDiagnosticsFromError("delivery", text, { severity: "warn" }),
        ),
      ),
    );
  };
  abortSignal.addEventListener("abort", record, { once: true });
  for (const payload of followUps) {
    try {
      const sent = await sendCronAnnouncePayloadStrict({
        ...answer,
        payload,
        skipQueue: true,
        tts: undefined,
        inspectionUrl: undefined,
        onDeliveryState: undefined,
        onFileReceipt: (isFile) => {
          if (!waiting.delete(payload)) {
            return;
          }
          if (isFile) {
            writingHistory = true;
          } else {
            failures.add("The channel refused a file and posted a notice instead.");
          }
        },
        onTranscriptDiagnostic: (message) => {
          history.add(message);
          writingHistory = false;
        },
      });
      if (sent.status !== "sent") {
        failures.add(sent.reason);
      } else {
        sent.diagnostics?.entries.forEach(({ message }) => history.add(message));
      }
    } catch (error) {
      if (abortSignal.aborted) {
        break;
      }
      failures.add(formatErrorMessage(error));
    }
    waiting.delete(payload);
    writingHistory = false;
  }
  record();
}
