import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { createSignal, onSettled } from "solid-js";
import type { readSentTo } from "../../../lib/chat/sent-session-messages.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { areUiSessionKeysEquivalent } from "../../../lib/sessions/session-key.ts";

export function createSentState(sent: () => ReturnType<typeof readSentTo>) {
  const gateway = useOptionalApplication()?.gateway;
  const [settled, setSettled] = createSignal<{ runId: string; state: "sent" | "failed" }>();
  const state = () => {
    const receipt = settled();
    return receipt && receipt.runId === sent()?.runId ? receipt.state : sent()?.state;
  };
  onSettled(() => {
    const read = async () => {
      const send = sent();
      const runId = send?.runId;
      if (!runId || state() !== "queued") {
        return;
      }
      const reply = await gateway?.snapshot.client
        ?.request<{ inputReceipts?: { runId: string; state: string; cancelled?: true }[] }>(
          "sessions.get",
          {
            key: send.recipient.sessionKey,
            limit: 1,
            inputRunIds: [runId],
          },
        )
        .catch(() => undefined);
      const receipt = reply?.inputReceipts?.find((entry) => entry.runId === runId);
      if (receipt?.state === "consumed" || receipt?.cancelled) {
        setSettled({ runId, state: receipt.cancelled ? "failed" : "sent" });
      }
    };
    void read();
    return gateway?.subscribeEvents(({ event, payload }) => {
      const changed = asNullableRecord(payload)?.sessionKey;
      if (
        event === "sessions.changed" &&
        typeof changed === "string" &&
        areUiSessionKeysEquivalent(changed, sent()?.recipient.sessionKey)
      ) {
        void read();
      }
    });
  });
  return state;
}
