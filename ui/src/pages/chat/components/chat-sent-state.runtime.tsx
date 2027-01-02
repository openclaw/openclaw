import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { createSignal, Show } from "solid-js";
import type { ApplicationContext } from "../../../app/context.ts";
import { readSentTo } from "../../../lib/chat/sent-session-messages.ts";
import { watchCronJobDefinition } from "../../../lib/cron/watch-job-definition.ts";
import { canCallGatewayMethod } from "../../../lib/gateway-methods.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { areUiSessionKeysEquivalent } from "../../../lib/sessions/session-key.ts";
import { showToast } from "../../../lib/toast.ts";

type Settled = {
  runId: string;
  sessionId?: string;
  state?: "sent" | "queued" | "failed" | "deleted";
  resent: boolean;
};

export type AttributionState = {
  live?: ReturnType<typeof watchSentMessage>;
  jobId?: string;
  name?: string;
};

export function watchAttribution(
  gateway: ApplicationContext["gateway"] | undefined,
  message: () => unknown,
  triggerId: string | undefined,
  publish: (state: AttributionState) => void,
) {
  if (triggerId && gateway) {
    const watcher = watchCronJobDefinition(
      gateway,
      triggerId,
      ({ job }) => publish({ jobId: job?.id, name: job?.displayName ?? job?.name }),
      { reuseForChat: true },
    );
    return () => watcher.dispose();
  }
  const live = watchSentMessage(gateway, message);
  const stop = gateway?.subscribeEvents(live.onEvent);
  void live.read();
  publish({ live });
  return stop;
}

function watchSentMessage(
  gateway: ApplicationContext["gateway"] | undefined,
  message: () => unknown,
) {
  const sent = () => readSentTo(message());
  const text = () => {
    const content = asNullableRecord(message())?.content;
    const first = Array.isArray(content) ? asNullableRecord(content[0]) : null;
    return typeof first?.text === "string" ? first.text : "";
  };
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
    /^\s*[^\s/!]/u.test(text()) &&
    Boolean(
      gateway && canCallGatewayMethod(gateway.snapshot, "chat.send", "operator.sessions.write"),
    );
  const read = async (): Promise<Settled | undefined> => {
    const send = sent();
    const runId = send?.runId;
    if (!runId || !["queued", "sent", "failed"].includes(state() ?? "")) {
      return undefined;
    }
    const reply = await gateway?.snapshot.client
      ?.request<{
        inputReceipts?: { runId: string; state: string; cancelled?: true }[];
        sessionCreatedAt?: number | null;
        sessionId?: string;
      }>("sessions.get", {
        key: send.recipient.sessionKey,
        limit: 1,
        inputRunIds: [runId, resendRunId(runId)],
      })
      .catch(() => undefined);
    if (!reply?.inputReceipts || (!reply.sessionId && reply.sessionCreatedAt !== null)) {
      return undefined;
    }
    const find = (id: string) => reply.inputReceipts?.find((entry) => entry.runId === id);
    const second = find(resendRunId(runId));
    const latest = second ?? find(runId);
    const createdAt = reply.sessionCreatedAt;
    const deleted =
      !latest &&
      (createdAt === null || Number(createdAt) > Number(asNullableRecord(message())?.timestamp));
    const next: Settled = {
      runId,
      sessionId: reply.sessionId,
      resent: Boolean(second),
      state: deleted
        ? "deleted"
        : latest?.cancelled
          ? "failed"
          : latest?.state === "consumed"
            ? "sent"
            : latest?.state === "pending"
              ? "queued"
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
          expectedSessionId: current.sessionId,
          message: text(),
          deliver: false,
          widgetPrompt: true,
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
  const onEvent = ({ event, payload }: { event: string; payload?: unknown }) => {
    const changed = asNullableRecord(payload)?.sessionKey;
    if (
      event === "sessions.changed" &&
      typeof changed === "string" &&
      areUiSessionKeysEquivalent(changed, sent()?.recipient.sessionKey)
    ) {
      void read();
    }
  };
  const action = () => (
    <Show when={canResend()}>
      <button
        type="button"
        class="btn btn--xs btn--ghost"
        aria-label={t("chat.toolCards.sessionSend.sendAgainNamed", {
          name: sent()?.recipient.label ?? sent()?.recipient.sessionKey ?? "",
        })}
        onClick={() => void resend()}
      >
        {t("chat.toolCards.sessionSend.sendAgain")}
      </button>
    </Show>
  );
  return {
    state,
    title: () => (state() === "failed" ? sent()?.error : undefined),
    action,
    read,
    onEvent,
  };
}

function resendRunId(runId: string): string {
  return `${runId}:resend`;
}
