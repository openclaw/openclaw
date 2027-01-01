import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { createSignal, onSettled } from "solid-js";
import type { readSentTo } from "../../../lib/chat/sent-session-messages.ts";
import { canCallGatewayMethod } from "../../../lib/gateway-methods.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { areUiSessionKeysEquivalent } from "../../../lib/sessions/session-key.ts";
import { showToast } from "../../../lib/toast.ts";

type Settled = { runId: string; state?: "sent" | "queued" | "failed"; resent: boolean };

export function createSentState(sent: () => ReturnType<typeof readSentTo>) {
  const gateway = useOptionalApplication()?.gateway;
  const [settled, setSettled] = createSignal<Settled>();
  const [resending, setResending] = createSignal(false);
  const receipt = () => {
    const current = settled();
    return current && current.runId === sent()?.runId ? current : undefined;
  };
  const state = () => receipt()?.state ?? sent()?.state;
  const canResend = () =>
    state() === "failed" &&
    receipt()?.resent === false &&
    !resending() &&
    /^\s*[^\s/!]/u.test(sent()?.text ?? "") &&
    Boolean(
      gateway && canCallGatewayMethod(gateway.snapshot, "chat.send", "operator.sessions.write"),
    );
  const read = async (): Promise<Settled | undefined> => {
    const send = sent();
    const runId = send?.runId;
    if (
      !runId ||
      receipt()?.state === "sent" ||
      !["queued", "sent", "failed"].includes(state() ?? "")
    ) {
      return undefined;
    }
    const reply = await gateway?.snapshot.client
      ?.request<{ inputReceipts?: { runId: string; state: string; cancelled?: true }[] }>(
        "sessions.get",
        {
          key: send.recipient.sessionKey,
          limit: 1,
          inputRunIds: [runId, resendRunId(runId)],
        },
      )
      .catch(() => undefined);
    if (!reply?.inputReceipts) {
      return undefined;
    }
    const find = (id: string) => reply.inputReceipts?.find((entry) => entry.runId === id);
    const second = find(resendRunId(runId));
    const latest = second ?? find(runId);
    const next: Settled = {
      runId,
      resent: Boolean(second),
      state: latest?.cancelled
        ? "failed"
        : latest?.state === "consumed"
          ? "sent"
          : latest?.state === "pending"
            ? "queued"
            : send.runEnded
              ? "sent"
              : undefined,
    };
    setSettled(next);
    return next;
  };
  const resend = async () => {
    const send = sent();
    const client = gateway?.snapshot.client;
    if (!send?.runId || !client || !canResend()) {
      return;
    }
    setResending(true);
    try {
      const current = await read();
      if (!current) {
        throw new Error(t("chat.toolCards.sessionSend.sendAgainUnchecked"));
      }
      if (!current.resent && (current.state ?? send.state) === "failed") {
        await client.request("chat.send", {
          sessionKey: send.recipient.sessionKey,
          message: send.text,
          deliver: false,
          idempotencyKey: resendRunId(send.runId),
        });
        setSettled({ runId: send.runId, state: "queued", resent: true });
        await read();
      }
    } catch (error) {
      showToast({
        severity: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setResending(false);
    }
  };
  onSettled(() => {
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
  return { state, canResend, resend };
}

function resendRunId(runId: string): string {
  return `${runId}:resend`;
}
