import "./owner-devices-dialog.css";
import "./reset-dialog.css";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { createSignal, For, onSettled, Show } from "solid-js";
import {
  canCancelReset,
  resetInProgress,
  type ResetImpact,
  type ResetReplies,
  type ResetStatus,
} from "../../../../src/shared/openclaw-id-reset.ts";
import type { GatewayBrowserClient, GatewayEventListener } from "../../api/gateway.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { registerOpenClawIdDialogsEnglish } from "../../i18n/locales/en-openclaw-id-dialogs.ts";
import { registerOpenClawIdEnglish } from "../../i18n/locales/en-openclaw-id.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { openClawIdFeatureSignal } from "../../lib/openclaw-id/feature-lifetime.ts";
import {
  UNKNOWN_COMMANDS_GUIDE,
  unknownCommandsText,
} from "../../lib/openclaw-id/unknown-commands.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { AutomationResetReview } from "../automation-reset-review.tsx";
import { withPromiseModalHost } from "../promise-modal-host.ts";
import { QrCode } from "../solid/qr-code.tsx";

registerEnglishCatalog(registerOpenClawIdDialogsEnglish);
registerEnglishCatalog(registerOpenClawIdEnglish);

const labels = {
  idle: "resetLoading",
  waiting_keys: "resetWaiting",
  keys: "resetKeys",
  planned: "resetPlanned",
  approved: "resetApproved",
  committing: "resetApplying",
  publication_pending: "resetPending",
  published: "resetDone",
  expired: "resetExpired",
  cancelled: "resetCancelled",
  failed: "resetFailed",
};

function Impact(props: { impact: ResetImpact; confirm: (checked: boolean) => void }) {
  const counts = () =>
    [
      ["resetMembers", props.impact.members],
      ["resetNodes", props.impact.nodes],
      ["resetOwnerDevices", props.impact.ownerDevices],
      ["resetMemberDevices", props.impact.memberDevices],
      ["resetInvites", props.impact.openInvites],
      ["resetApprovals", props.impact.pendingApprovals],
      ["resetSuspended", props.impact.scheduledWork?.suspended],
      ["resetRetained", props.impact.scheduledWork?.retained],
    ] as const;
  return (
    <>
      <strong>{props.impact.hostname ?? t("openclawId.resetUnknown")}</strong>
      <p>{t("openclawId.resetImpact")}</p>
      <dl class="id-reset__counts">
        <For each={counts()}>
          {([key, count]) => (
            <div>
              <dt>{t(`openclawId.${key}`)}</dt>
              <dd>{count ?? t("openclawId.resetUnknown")}</dd>
            </div>
          )}
        </For>
      </dl>
      <p>{t("openclawId.resetWork")}</p>
      <label class="id-reset__confirm">
        <input type="checkbox" onChange={(event) => props.confirm(event.currentTarget.checked)} />
        {t("openclawId.resetConfirm")}
      </label>
    </>
  );
}

function Approval(props: { status: ResetStatus }) {
  const [notice, setNotice] = createSignal("");
  const copy = async (value: string) => {
    setNotice(t((await copyToClipboard(value)) ? "common.copied" : "common.copyFailed"));
  };
  return (
    <>
      <p>{t("openclawId.resetInstructions")}</p>
      <Show when={props.status.code}>
        {(code) => (
          <div class="openclaw-id-approval__number">
            <span class="mono">{code()}</span>
          </div>
        )}
      </Show>
      <Show when={props.status.expiresAtMs}>
        {(expires) => (
          <span class="muted">
            {t("openclawId.resetExpires", { time: new Date(expires()).toLocaleTimeString() })}
          </span>
        )}
      </Show>
      <Show when={props.status.approveUrl}>
        {(url) => (
          <div class="id-reset__approval">
            <QrCode value={url()} size="116px" label={t("openclawId.resetQr")} />
            <div>
              <span class="mono">{url()}</span>
              <div class="id-reset__copy">
                <button type="button" class="btn btn--sm" onClick={() => void copy(url())}>
                  {t("openclawId.resetCopyUrl")}
                </button>
                <Show when={props.status.code}>
                  {(code) => (
                    <button type="button" class="btn btn--sm" onClick={() => void copy(code())}>
                      {t("common.copyCode")}
                    </button>
                  )}
                </Show>
              </div>
              <span role="status" class="muted">
                {notice()}
              </span>
            </div>
          </div>
        )}
      </Show>
    </>
  );
}

type ResetTarget = { gateway: ApplicationGateway; client: GatewayBrowserClient; revision: number };

export function showResetDialog({ gateway, client, revision }: ResetTarget) {
  const current = () =>
    gateway.snapshot.phase === "connected" &&
    gateway.snapshot.client === client &&
    gateway.connectionRevision === revision;
  const request = <A extends keyof ResetReplies>(action: A) =>
    client.request<ResetReplies[A]>("openclawId.reset", { action });
  return withPromiseModalHost<boolean>(
    { signal: openClawIdFeatureSignal(), value: false },
    (modal) => {
      modal.render(() => {
        const [impact, setImpact] = createSignal<ResetImpact | null>(null);
        const [confirmed, setConfirmed] = createSignal<ResetImpact | null>(null);
        const [status, setStatus] = createSignal<ResetStatus>({ state: "idle" });
        const [error, setError] = createSignal("");
        const [busy, setBusy] = createSignal(false);
        const state = () => status().state;
        const close = () =>
          modal.finish(state() === "published" || state() === "publication_pending");
        let active = false;
        let changed = false;
        let reviewing: ResetStatus | undefined;
        const update = async (action: "status" | "review" | "start" | "cancel") => {
          if (!current() || modal.settled) {
            modal.finish(false);
            return;
          }
          if (active) {
            changed ||= action === "status";
            return;
          }
          active = true;
          const previousReview = reviewing;
          reviewing = undefined;
          setBusy(true);
          setError("");
          try {
            if (action === "start") {
              const started = await request("start");
              if (!modal.settled) {
                setImpact(null);
                setStatus({ state: "waiting_keys", ...started });
              }
              return;
            }
            if (action === "cancel") {
              const result = await request("cancel");
              if (modal.settled) {
                return;
              }
              if (result.cancelled) {
                setStatus({ state: "cancelled" });
                return;
              }
            }
            const next = await request("status");
            if (modal.settled) {
              return;
            }
            if (next.state === "idle" && state() === "published" && action === "status") {
              modal.finish(true);
              return;
            }
            const sameReview =
              previousReview?.state === next.state &&
              previousReview.operationId === next.operationId;
            if (
              next.state === "idle" ||
              sameReview ||
              (action === "review" && !resetInProgress(next.state))
            ) {
              const preview = await request("preview");
              if (!modal.settled) {
                setImpact((previous) =>
                  action !== "review" && JSON.stringify(previous) === JSON.stringify(preview.impact)
                    ? previous
                    : preview.impact,
                );
                reviewing = next;
                setStatus({ state: "idle" });
              }
            } else {
              setImpact(null);
              setStatus((previous) =>
                next.state === "waiting_keys" && previous.state === "waiting_keys"
                  ? { ...previous, ...next }
                  : next,
              );
            }
          } catch (cause) {
            if (!modal.settled) {
              setImpact(null);
              setError(formatUiError(cause, t("openclawId.resetError")));
            }
          } finally {
            active = false;
            if (!modal.settled) {
              setBusy(false);
              if (changed) {
                changed = false;
                void update("status");
              }
            }
          }
        };
        const onGatewayEvent: GatewayEventListener = ({ event, payload }) => {
          if (
            event === "openclawId.people.changed" &&
            asNullableRecord(payload)?.activityOnly !== true
          ) {
            void update("status");
          }
        };
        onSettled(() => {
          const stopEvents = gateway.subscribeEvents(onGatewayEvent);
          const stopConnection = gateway.subscribe(() => {
            if (!current()) {
              modal.finish(false);
            }
          });
          void update("status");
          return () => {
            stopEvents();
            stopConnection();
          };
        });
        return (
          <openclaw-modal-dialog
            class="openclaw-id-owner-dialog"
            label={t("openclawId.resetRemoteAccess")}
            onModal-cancel={close}
          >
            <div class="exec-approval-card openclaw-id-devices id-reset">
              <h2 class="openclaw-id-devices__title">{t("openclawId.resetRemoteAccess")}</h2>
              <div class="id-reset__body">
                <Show when={error()}>
                  {(detail) => (
                    <div class="callout danger" role="alert">
                      {t("openclawId.resetError")} {detail()}
                    </div>
                  )}
                </Show>
                <Show when={!error()}>
                  <Show
                    when={impact()}
                    keyed
                    fallback={
                      <>
                        <strong role="status">{t(`openclawId.${labels[state()]}`)}</strong>
                        <Show when={state() === "waiting_keys"}>
                          <Approval status={status()} />
                        </Show>
                        <Show when={state() === "publication_pending"}>
                          <p>{t("openclawId.resetClosed")}</p>
                        </Show>
                        <Show when={state() === "published"}>
                          <p>{t("openclawId.resetEnroll")}</p>
                          <Show when={status().unknownCommands}>
                            {(unknown) => {
                              const text = () => unknownCommandsText(unknown().count);
                              return (
                                <p class="callout warning" role="alert">
                                  {text().label}. {text().detail}{" "}
                                  <a href={UNKNOWN_COMMANDS_GUIDE} target="_blank" rel="noreferrer">
                                    {text().guide}
                                  </a>
                                </p>
                              );
                            }}
                          </Show>
                          <AutomationResetReview gateway={gateway} />
                        </Show>
                        <Show when={status().error}>
                          {(detail) => <p role="alert">{detail()}</p>}
                        </Show>
                      </>
                    }
                  >
                    {(preview) => (
                      <Impact
                        impact={preview}
                        confirm={(checked) => setConfirmed(checked ? preview : null)}
                      />
                    )}
                  </Show>
                </Show>
              </div>
              <openclaw-modal-actions class="exec-approval-actions">
                <button type="button" class="btn" onClick={close}>
                  {t("common.close")}
                </button>
                <Show when={error()}>
                  <button
                    type="button"
                    class="btn primary"
                    disabled={busy()}
                    onClick={() => void update("status")}
                  >
                    {t("openclawId.resetCheck")}
                  </button>
                </Show>
                <Show when={!error()}>
                  <Show when={impact()}>
                    <button
                      type="button"
                      class="btn danger"
                      disabled={busy() || confirmed() !== impact()}
                      onClick={() => void update("start")}
                    >
                      {t("openclawId.resetStart")}
                    </button>
                  </Show>
                  <Show when={canCancelReset(state())}>
                    <button
                      type="button"
                      class="btn"
                      disabled={busy()}
                      onClick={() => void update("cancel")}
                    >
                      {t("openclawId.resetCancel")}
                    </button>
                  </Show>
                  <Show when={state() !== "idle" && !resetInProgress(state())}>
                    <button
                      type="button"
                      class="btn"
                      disabled={busy()}
                      onClick={() => void update("review")}
                    >
                      {t(state() === "published" ? "openclawId.resetNew" : "common.retry")}
                    </button>
                  </Show>
                </Show>
              </openclaw-modal-actions>
            </div>
          </openclaw-modal-dialog>
        );
      });
    },
  );
}
