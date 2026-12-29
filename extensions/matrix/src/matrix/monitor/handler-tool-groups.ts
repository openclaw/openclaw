import { buildChannelProgressDraftLineForEntry } from "openclaw/plugin-sdk/channel-outbound";
import { createPermitPool } from "openclaw/plugin-sdk/concurrency-runtime";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";

const outcomes = ["done", "running", "failed", "unknown"] as const;
type Outcome = (typeof outcomes)[number];
type Group = {
  name: string;
  label: string;
  totals: Record<Outcome, number>;
  count: number;
  eventId?: string;
  acceptedText?: string;
};
const statusFields = new Set([
  "text",
  "channelData",
  "isError",
  "replyToId",
  "replyToTag",
  "replyToCurrent",
]);
const dataFields = new Set(["openclawToolActivity", "openclawToolProgressId"]);
function isOutcome(value: unknown): value is Outcome {
  return outcomes.some((o) => o === value);
}

function activityFrom(payload: ReplyPayload) {
  const data = payload.channelData,
    id = data?.openclawToolProgressId,
    activity = data?.openclawToolActivity;
  if (
    typeof id !== "string" ||
    !id.startsWith("tool:") ||
    !activity ||
    typeof activity !== "object" ||
    !("name" in activity) ||
    typeof activity.name !== "string" ||
    !/^[\w.:/-]{1,160}$/u.test(activity.name) ||
    !("outcome" in activity) ||
    !isOutcome(activity.outcome) ||
    !payload.text ||
    payload.isError ||
    Object.keys(data ?? {}).some((key) => !dataFields.has(key)) ||
    Object.keys(payload).some((key) => !statusFields.has(key))
  ) {
    return undefined;
  }
  return { id, name: activity.name.toLowerCase(), outcome: activity.outcome };
}

export function createMatrixToolGroups(
  write: (
    text: string,
    existingId?: string,
    allowFreshNotice?: boolean,
  ) => Promise<string | undefined>,
) {
  let current: Group | undefined;
  let finalDelivered = false;
  const sendSlots = createPermitPool(1);
  const acquireSendSlot = async (signal?: AbortSignal) => {
    const release = await sendSlots.acquire({ signal });
    if (!release) {
      throw new Error("Matrix reply send aborted", { cause: signal?.reason });
    }
    return release;
  };
  const calls = new Map<string, { group: Group; state?: Outcome }>();
  return {
    acquireSendSlot,
    isFinalDelivered: () => finalDelivered,
    acquireSourceReplySendSlot: async (signal?: AbortSignal) => {
      const release = await acquireSendSlot(signal);
      return (acceptedFinal: boolean) => {
        if (acceptedFinal) {
          finalDelivered = true;
          current = undefined;
        }
        release();
      };
    },
    boundary() {
      current = undefined;
    },
    clear() {
      current = undefined;
      calls.clear();
      finalDelivered = false;
    },
    async render(payload: ReplyPayload) {
      if (finalDelivered && payload.isCommentary) {
        return "suppressed" as const;
      }
      const activity = activityFrom(payload);
      if (!activity) {
        return undefined;
      }
      const { id, name, outcome } = activity;
      let call = calls.get(id);
      if (call ? !call.group.eventId : finalDelivered) {
        return "suppressed" as const;
      }
      if (!call) {
        if (current?.name !== name) {
          const line = buildChannelProgressDraftLineForEntry(
            undefined,
            { event: "tool", name },
            { toolIcons: true },
          );
          if (!line) {
            return undefined;
          }
          current = {
            name,
            label: [line.icon, line.label].filter(Boolean).join(" "),
            totals: { done: 0, failed: 0, unknown: 0, running: 0 },
            count: 0,
          };
        }
        current.count++;
        call = { group: current };
        calls.set(id, call);
      }
      const group = call.group;
      if (!call.state || (call.state === "running" && outcome !== "running")) {
        if (call.state) {
          group.totals[call.state]--;
        }
        call.state = outcome;
        group.totals[outcome]++;
      }
      const counts = outcomes
        .filter((o) => group.totals[o] > 0)
        .map((o) => `${group.totals[o]} ${o}`);
      const text = `${group.label} × ${group.count} · ${counts.join(" · ")}`;
      if (group.acceptedText !== text) {
        const eventId = await write(text, group.eventId, !finalDelivered);
        if (!eventId || eventId === "unknown") {
          return finalDelivered ? ("suppressed" as const) : undefined;
        }
        group.eventId = eventId;
        group.acceptedText = text;
      }
      if (group.eventId) {
        return { eventId: group.eventId, text };
      }
      return undefined;
    },
  };
}
