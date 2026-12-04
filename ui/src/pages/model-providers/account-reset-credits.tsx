import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, For, onSettled, Show } from "solid-js";
import { ModalDialog, type OpenClawModalDialog } from "../../components/modal-dialog.tsx";
import { DialogHeader } from "../../components/solid/dialog-header.tsx";
import { Radio } from "../../components/solid/radio.tsx";
import { RefreshButton } from "../../components/solid/refresh-button.tsx";
import { formatDateTimeMs, formatNumber } from "../../lib/reactive/format.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { observeState } from "../../lib/reactive/observe-state.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { createInterval, createTimeout } from "../../lib/reactive/timers.ts";
import { generateUUID } from "../../lib/uuid.ts";
import type { AccountUsageRead } from "./account-usage.tsx";
import {
  CODEX_ACCOUNT_REQUEST_TIMEOUT_MS,
  hasResetIdentity,
  isResetUuid,
  resetFeedback,
  resetNeedsAttention,
  type ResetAttempt,
  type ResetIntent,
} from "./reset-credit-operation.ts";

type Account = ReturnType<AccountUsageRead["account"]>;
type Summary = ReturnType<AccountUsageRead["result"]>;
export type CreditColumn = { name: string; translate?: string; grabbed: boolean };
type Offer = { creditId: string; expiresAt?: number | null; title?: string };
type Selection = {
  accountBinding: string;
  accountLabel: string;
  accountEmail?: string;
  memberId: string;
  workspaceId: string;
  choices: Offer[];
  idempotencyKey?: string;
  afterReset?: string | null;
  unresolved?: ResetAttempt;
  action: "use" | "retry" | "newSpend";
};
type Prepared = {
  confirmationId: string;
  idempotencyKey: string;
  waitMs: number;
  expiresInMs: number;
};

export type SubmitReset = (
  selection: Selection,
  ticket: Prepared,
  observed: ResetAttempt | undefined,
  creditId: string,
) => Promise<void>;

export function AccountResetCredits(props: {
  onSpend: SubmitReset;
  account: Account;
  summary: Summary;
  column?: CreditColumn;
  completionFocus?: () => HTMLElement;
  children: JSX.Element;
  canConsume: () => boolean;
  refresh: () => void;
}) {
  const owner = () => props.summary.operation;
  const projection = createMemo(() => {
    const source = props.summary.resetCredits && owner();
    return source && projectOwner(source, (op) => op.current);
  });
  const attempt = () => projection()?.read();
  const balance = () => props.summary.resetCredits;
  const journal = () => {
    const value = balance();
    return hasResetIdentity(value) ? value : undefined;
  };
  const fresh = () =>
    !props.summary.error && props.summary.observed === attempt() && !owner()?.retryingShared;
  const own = (intent?: ResetIntent) =>
    Boolean(
      intent &&
      intent.creditId === attempt()?.creditId &&
      intent.idempotencyKey === attempt()?.idempotencyKey,
    );
  const activity = () =>
    Boolean(
      props.summary.confirmed ||
      resetNeedsAttention(attempt()?.phase) ||
      journal()?.pending ||
      journal()?.journalUnavailable,
    );
  // The registry has already checked for an exact receipt. A different journal head
  // rules out a local retry against the old predecessor, not a debit of this credit.
  const superseded = createMemo(() => {
    const local = attempt();
    const credits = journal();
    return local?.phase === "uncertain" &&
      !credits?.pending &&
      credits?.lastReset &&
      local.afterReset !== credits.lastReset.idempotencyKey
      ? local
      : undefined;
  });
  const offers = createMemo(() => {
    const credits = journal();
    if (!credits) {
      return [];
    }
    const candidates: Offer[] =
      credits.offers ?? (credits.creditId ? [{ creditId: credits.creditId }] : []);
    const local = attempt();
    return candidates.filter(
      (o) =>
        o.creditId !== superseded()?.creditId &&
        !(
          local?.creditId === o.creditId &&
          (local.phase === "alreadyRedeemed" || local.phase === "reset")
        ),
    );
  });
  const target = createMemo<Selection | undefined>(
    () => {
      const credits = journal();
      if (
        !owner() ||
        !credits ||
        credits.readOnly ||
        credits.journalUnavailable ||
        !props.canConsume()
      ) {
        return undefined;
      }
      const local = attempt();
      const retry = credits.pending ?? (local?.phase === "uncertain" ? local : undefined);
      const { accountLabel, accountBinding, accountEmail, workspaceId, memberId } = credits;
      const identity = { accountLabel, accountBinding, accountEmail, workspaceId, memberId };
      if (retry && !superseded()) {
        const offer = offers().find((o) => o.creditId === retry.creditId);
        // Only retry the original intent against its unchanged predecessor. If its credit
        // expired, the Gateway verifies the live offer and records no spend; never switch IDs.
        if (
          !credits.pending &&
          (!fresh() ||
            credits.availableCount === undefined ||
            local?.afterReset !== (credits.lastReset?.idempotencyKey ?? null))
        ) {
          return undefined;
        }
        return {
          ...identity,
          choices: [offer ?? { creditId: retry.creditId }],
          afterReset: own(retry) ? local?.afterReset : undefined,
          idempotencyKey: retry.idempotencyKey,
          action: "retry",
        };
      }
      if (!offers().length || (credits.availableCount ?? 0) <= 0) {
        return undefined;
      }
      const last = credits.lastReset;
      return {
        ...identity,
        choices: offers(),
        afterReset: last?.idempotencyKey ?? null,
        unresolved: superseded(),
        action: last || local ? "newSpend" : "use",
      };
    },
    {
      equals: (a, b) =>
        a?.accountBinding === b?.accountBinding &&
        a?.accountLabel === b?.accountLabel &&
        a?.accountEmail === b?.accountEmail &&
        a?.memberId === b?.memberId &&
        a?.workspaceId === b?.workspaceId &&
        a?.choices.length === b?.choices.length &&
        !a?.choices.some(
          (offer, i) =>
            offer.creditId !== b?.choices[i]?.creditId ||
            offer.title !== b?.choices[i]?.title ||
            offer.expiresAt !== b?.choices[i]?.expiresAt,
        ) &&
        a?.idempotencyKey === b?.idempotencyKey &&
        a?.afterReset === b?.afterReset &&
        a?.action === b?.action &&
        a?.unresolved === b?.unresolved,
    },
  );
  const attention = () => {
    const local = attempt();
    const shown = resetNeedsAttention(local?.phase) ? local : props.summary.confirmed;
    return shown && resetFeedback(shown.phase, shown.confirmationOnly);
  };
  const accountPending = () => {
    const pending = journal()?.pending;
    return pending && (!own(pending) || (attention() !== "pending" && attention() !== "uncertain"));
  };
  const needsRefresh = () =>
    Boolean(
      (!props.summary.refreshing && props.summary.confirmed) ||
      attention() === "uncertain" ||
      attention() === "denied" ||
      journal()?.pending ||
      journal()?.journalUnavailable ||
      (attempt() && !fresh() && !props.summary.refreshing && attention() !== "pending"),
    );
  let cell!: HTMLDivElement;
  const action = (selected: Selection) => (
    <CreditAction
      selection={selected}
      name={props.column?.name}
      account={props.account}
      refresh={props.refresh}
      ready={() =>
        props.canConsume() &&
        target() === selected &&
        fresh() &&
        // A completed detail read can pair cached quotas with a fresh pending journal.
        (!props.summary.stale || (!props.summary.refreshing && Boolean(journal()?.pending))) &&
        attempt()?.phase !== "pending"
      }
      observed={() => owner()?.current}
      onSpend={(ticket, observed, creditId) =>
        void props.onSpend(selected, ticket, observed, creditId)
      }
      completionFocus={props.completionFocus ?? (() => cell)}
    >
      {props.children}
    </CreditAction>
  );
  const retry = () => (target()?.action === "retry" ? target() : undefined);
  return (
    <>
      <Show
        when={props.column || balance()?.availableCount !== undefined || (!retry() && target())}
      >
        <div
          ref={(node) => {
            cell = node;
          }}
          tabindex="-1"
          class={props.column ? "model-providers__credit" : "model-providers__reset-credits"}
          data-grabbed={props.column?.grabbed || undefined}
          style={{ "--credit-translate": props.column?.translate }}
        >
          <Show
            when={props.column}
            fallback={
              <Show when={balance()?.availableCount !== undefined}>
                <strong>
                  {t("modelProviders.resetCredits.balance", {
                    count: formatNumber(balance()!.availableCount!),
                  })}
                </strong>
              </Show>
            }
          >
            {(column) => (
              <>
                <span class="settings-control__sr-label">
                  {column().name}:{" "}
                  {balance()?.availableCount ?? t("modelProviders.limits.notReported")}
                </span>
                <span aria-hidden="true">{balance()?.availableCount ?? "—"}</span>
              </>
            )}
          </Show>
          <Show
            when={!retry() && target()}
            keyed
            fallback={
              <Show when={!props.column && !activity() && (balance()?.availableCount ?? 0) > 0}>
                <span>
                  {t(
                    balance()?.readOnly || balance()?.creditId || balance()?.offers?.length
                      ? "modelProviders.resetCredits.readOnly"
                      : "modelProviders.resetCredits.countOnly",
                  )}
                </span>
              </Show>
            }
          >
            {action}
          </Show>
        </div>
      </Show>
      <div
        class={[
          "model-providers__reset-status",
          { "sr-only": !attention() && !accountPending() && !needsRefresh() && !retry() },
        ]}
      >
        <div role="status">
          <Show when={attention()}>
            {(phase) => <div>{t(`modelProviders.resetCredits.${phase()}`)}</div>}
          </Show>
          <Show when={accountPending()}>
            <div>{t("modelProviders.resetCredits.accountPending")}</div>
          </Show>
          <Show when={journal()?.journalUnavailable}>
            <div>{t("modelProviders.resetCredits.journalUnavailable")}</div>
          </Show>
          <Show when={props.column && (attention() || accountPending() || needsRefresh())}>
            <small>{props.column?.name}</small>
          </Show>
        </div>
        <div class="model-providers__reset-actions">
          <Show when={retry()} keyed>
            {action}
          </Show>
          <Show when={needsRefresh()}>
            <RefreshButton
              label={
                props.column
                  ? `${t("modelProviders.resetCredits.refresh")} (${props.column.name})`
                  : t("modelProviders.resetCredits.refresh")
              }
              tooltip={t("modelProviders.resetCredits.refresh")}
              onClick={() => props.refresh()}
              busy={props.summary.refreshing}
            />
          </Show>
        </div>
      </div>
    </>
  );
}

function CreditAction(props: {
  selection: Selection;
  name?: string;
  account: Account;
  children: JSX.Element;
  refresh: () => void;
  ready: () => boolean;
  observed: () => ResetAttempt | undefined;
  onSpend: (prepared: Prepared, observed: ResetAttempt | undefined, creditId: string) => void;
  completionFocus: () => HTMLElement;
}) {
  const dialog = observeState({
    open: false,
    index: 0,
    seconds: 0,
    error: false,
    expired: false,
    ticket: undefined as Prepared | undefined,
  });
  const [acknowledged, acknowledge] = createSignal(false);
  let trigger!: HTMLButtonElement;
  let modal!: OpenClawModalDialog;
  let cancel!: HTMLButtonElement;
  let observed: ResetAttempt | undefined;
  let opening = 0;
  let deadline = 0;
  let expires = 0;
  const expiry = createTimeout(() => {
    dialog.state.expired = true;
    dialog.state.ticket = undefined;
    dialog.state.seconds = 0;
  });
  const dismiss = () => {
    ++opening;
    expiry.cancel();
    dialog.state.open = false;
    dialog.state.ticket = undefined;
    dialog.state.seconds = 0;
  };
  // Time in a background tab is not time spent reviewing this confirmation.
  onSettled(() =>
    listen(document, "visibilitychange", () => {
      if (document.hidden) {
        dismiss();
      }
    }),
  );
  createInterval(
    () => {
      dialog.state.seconds = Math.max(0, Math.ceil((deadline - performance.now()) / 1000));
    },
    () => (dialog.read().open && dialog.read().seconds > 0 ? 250 : undefined),
  );
  const prepare = async (index: number) => {
    const offer = props.selection.choices[index];
    if (!offer || !trigger.isConnected || document.hidden || !props.ready()) {
      return;
    }
    const id = ++opening;
    const requestedAt = performance.now();
    expiry.cancel();
    dialog.state.ticket = undefined;
    dialog.state.seconds = 0;
    dialog.state.index = index;
    const { creditId } = offer;
    const { accountBinding, afterReset } = props.selection;
    const idempotencyKey = props.selection.idempotencyKey ?? generateUUID();
    observed = props.observed();
    dialog.state.open = true;
    dialog.state.error = false;
    dialog.state.expired = false;
    try {
      const prepared = await props.account.client.request<Prepared>(
        "codex.prepareResetCredit",
        {
          agentId: props.account.agentId,
          profileId: props.account.profileId,
          accountBinding,
          creditId,
          idempotencyKey,
          ...(afterReset && { afterReset }),
        },
        { timeoutMs: CODEX_ACCOUNT_REQUEST_TIMEOUT_MS },
      );
      if (opening !== id || !trigger.isConnected) {
        return;
      }
      if (
        !isResetUuid(prepared.confirmationId) ||
        !Number.isFinite(prepared.waitMs) ||
        prepared.waitMs < 5000 ||
        !Number.isFinite(prepared.expiresInMs) ||
        prepared.expiresInMs <= prepared.waitMs ||
        prepared.idempotencyKey !== idempotencyKey
      ) {
        throw new Error("Invalid reset confirmation");
      }
      const delay = prepared.waitMs;
      expires = requestedAt + prepared.expiresInMs;
      deadline = performance.now() + delay;
      if (deadline >= expires) {
        dialog.state.expired = true;
        return;
      }
      expiry.schedule(expires - performance.now());
      dialog.state.seconds = Math.ceil(delay / 1000);
      dialog.state.ticket = prepared;
    } catch {
      if (opening === id && trigger.isConnected) {
        dialog.state.error = true;
        props.refresh();
      }
    }
  };
  const submit = () => {
    const prepared = dialog.state.ticket;
    if (
      !dialog.state.open ||
      !trigger.isConnected ||
      !props.ready() ||
      observed !== props.observed() ||
      !prepared ||
      dialog.state.seconds > 0 ||
      deadline > performance.now() ||
      performance.now() >= expires ||
      document.hidden
    ) {
      return;
    }
    modal.setReturnFocusTarget(props.completionFocus());
    dismiss();
    props.onSpend(prepared, observed, props.selection.choices[dialog.state.index]!.creditId);
  };
  const dialogTitle = () =>
    t(
      props.selection.action === "retry"
        ? "modelProviders.resetCredits.retryTitle"
        : "modelProviders.resetCredits.title",
    );
  const confirmLabel = () =>
    t(
      props.selection.action === "retry"
        ? "modelProviders.resetCredits.confirmRetry"
        : "modelProviders.resetCredits.spend",
    );
  const warning = () =>
    props.selection.unresolved
      ? t("modelProviders.resetCredits.differentWarning")
      : t(
          props.selection.action === "retry"
            ? "modelProviders.resetCredits.retryWarning"
            : "modelProviders.resetCredits.warning",
        );
  const groupName = `reset-credit-${createUniqueId()}`;
  // Codex orders offers by earliest expiry. Indistinguishable offers use the first exact ID.
  const options = createMemo(() => {
    const seen = new Set<string>();
    const choices = props.selection.choices;
    const days = choices.map(({ expiresAt }) =>
      expiresAt == null ? undefined : new Date(expiresAt * 1000).toDateString(),
    );
    const today = new Date();
    return choices.flatMap(({ creditId, expiresAt, title }, index) => {
      const name =
        title &&
        title.length <= 64 &&
        !/^Credit \d+(?: of \d+)?$/i.test(title) &&
        !title.includes(creditId) &&
        !/[\p{C}]|\S{32}/u.test(title)
          ? title
          : undefined;
      // Sorted offers on the same local day need the time to distinguish them.
      const showTime = [today.toDateString(), days[index - 1], days[index + 1]].includes(
        days[index],
      );
      const expiryLabel = creditExpiry(expiresAt, today, showTime);
      const label = name ? `${expiryLabel} · ${name}` : expiryLabel;
      if (seen.has(label)) {
        return [];
      }
      seen.add(label);
      return [{ index, name, expiryLabel, label }];
    });
  });
  const accountScope = () =>
    t("modelProviders.resetCredits.accountScope", {
      account: props.selection.accountEmail || props.selection.memberId,
      workspace: props.selection.workspaceId,
    });
  return (
    <>
      <Show when={props.selection.unresolved}>
        <label>
          <input
            type="checkbox"
            checked={acknowledged()}
            disabled={!props.ready()}
            onChange={(event) => acknowledge(event.currentTarget.checked)}
          />{" "}
          {t("modelProviders.resetCredits.acknowledge")}
        </label>
      </Show>
      <Show when={!props.selection.unresolved || acknowledged()}>
        <button
          ref={(node) => {
            trigger = node;
          }}
          type="button"
          class={["btn btn--sm", { "btn--ghost": props.selection.action === "retry" }]}
          disabled={!props.ready()}
          data-reset-credit-action
          onClick={() => {
            if (!dialog.state.open) {
              void prepare(0);
            }
          }}
        >
          {t(
            props.selection.action === "retry"
              ? "modelProviders.resetCredits.retry"
              : "modelProviders.resetCredits.use",
          )}
          <Show when={props.name}>
            {(name) => <span class="settings-control__sr-label"> ({name()})</span>}
          </Show>
        </button>
      </Show>
      <Show when={dialog.read().open}>
        <ModalDialog
          ref={(node) => {
            modal = node;
            node.setReturnFocusTarget(trigger);
          }}
          class="mobile-bottom-sheet"
          label={dialogTitle()}
          description={`${accountScope()}. ${warning()}`}
          initialFocus={() => cancel}
          onModal-cancel={dismiss}
        >
          <div class="oc-dialog confirm-dialog model-providers__reset-dialog">
            <DialogHeader title={dialogTitle()} />
            <div class="oc-dialog__body">
              <p class="model-providers__reset-scope">{accountScope()}</p>
              <div class="model-providers__reset-notice">
                {props.children}
                <p>{warning()}</p>
              </div>
              <Show
                when={options().length > 1}
                fallback={<p class="oc-dialog__row-note">{options()[0]!.label}</p>}
              >
                <fieldset class="model-providers__credit-choice">
                  <legend>{t("modelProviders.resetCredits.chooseCredit")}</legend>
                  <div class="model-providers__credit-list">
                    <For each={options()}>
                      {(option) => (
                        <Radio
                          name={groupName}
                          checked={dialog.read().index === option.index}
                          disabled={!props.ready()}
                          onChange={() => {
                            if (dialog.state.open && dialog.state.index !== option.index) {
                              void prepare(option.index);
                            }
                          }}
                        >
                          <strong>{option.expiryLabel}</strong>
                          <Show when={option.name}>{(name) => <span>{name()}</span>}</Show>
                        </Radio>
                      )}
                    </For>
                  </div>
                </fieldset>
              </Show>
              <div
                class={[{ "sr-only": !dialog.read().expired && !dialog.read().error }]}
                aria-live="polite"
              >
                <Show
                  when={dialog.read().error || dialog.read().expired}
                  fallback={
                    <Show
                      when={dialog.read().ticket}
                      fallback={t("modelProviders.resetCredits.preparing")}
                    >
                      <Show when={dialog.read().seconds === 0}>
                        {t("modelProviders.resetCredits.ready")}
                      </Show>
                    </Show>
                  }
                >
                  {t(
                    dialog.read().expired
                      ? "modelProviders.resetCredits.expired"
                      : "modelProviders.resetCredits.prepareError",
                  )}
                </Show>
              </div>
            </div>
            <openclaw-modal-actions class="oc-dialog__footer">
              <button
                ref={(node) => {
                  cancel = node;
                }}
                type="button"
                class="btn"
                autofocus
                onClick={dismiss}
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                class="btn danger"
                disabled={
                  !props.ready() ||
                  !dialog.read().ticket ||
                  dialog.read().seconds > 0 ||
                  observed !== props.observed()
                }
                onKeyDown={(event) => {
                  if (
                    event.key === "Enter" &&
                    (event.repeat ||
                      event.currentTarget !== event.currentTarget.ownerDocument.activeElement)
                  ) {
                    event.preventDefault();
                  }
                }}
                onClick={submit}
              >
                {!dialog.read().ticket && !dialog.read().expired && !dialog.read().error
                  ? t("modelProviders.resetCredits.preparing")
                  : dialog.read().seconds > 0
                    ? t("modelProviders.resetCredits.countdown", {
                        action: confirmLabel(),
                        seconds: String(dialog.read().seconds),
                      })
                    : confirmLabel()}
              </button>
            </openclaw-modal-actions>
          </div>
        </ModalDialog>
      </Show>
    </>
  );
}

function creditExpiry(expiresAt: number | null | undefined, today: Date, showTime: boolean) {
  if (expiresAt == null) {
    return t(
      expiresAt === null
        ? "modelProviders.resetCredits.noExpiry"
        : "modelProviders.resetCredits.unknownExpiry",
    );
  }
  const date = new Date(expiresAt * 1000);
  return t("modelProviders.resetCredits.expiresOn", {
    date: formatDateTimeMs(date.getTime(), {
      month: "short",
      day: "numeric",
      year: date.getFullYear() === today.getFullYear() ? undefined : "numeric",
      ...(showTime && {
        hour: "numeric",
        minute: "2-digit",
        second: date.getSeconds() ? "2-digit" : undefined,
      }),
    }),
  });
}
