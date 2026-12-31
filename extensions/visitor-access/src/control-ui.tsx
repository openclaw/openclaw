/** @jsxImportSource @solidjs/web */
import { render } from "@solidjs/web";
import {
  defineControlUiPlugin,
  type ControlUiHost,
  type ControlUiView,
} from "openclaw/plugin-sdk/control-ui";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { VisitorInventory } from "./admin.js";
import {
  createVisitorOperations,
  visitorAdminAvailable as available,
  type VisitorOperations,
  type VisitorOperationState,
  type VisitorMutationRejection,
} from "./control-ui-operations.js";
import type { VisitorRecipient } from "./visitor-input.js";
import "./control-ui.css";

type Grant = VisitorInventory["grants"][number];
type InviteDraft = {
  grantId: string;
  selectedRecipient: VisitorRecipient;
  forever: boolean;
  days: string;
  note: string;
};
type Intent =
  | { action: "invite"; draft?: InviteDraft }
  | { action: "renew" | "revoke"; grant: Grant };
function target(row: VisitorInventory["unmanaged"][number]) {
  return row.email ?? "GitHub account " + row.githubAccountId;
}

function grantRecipient(grant: Grant): VisitorRecipient | undefined {
  return grant.email
    ? { email: grant.email }
    : typeof grant.githubAccountId === "number"
      ? { githubAccountId: grant.githubAccountId }
      : undefined;
}

function recipientLabel(recipient: VisitorRecipient) {
  return "email" in recipient ? recipient.email : "GitHub account " + recipient.githubAccountId;
}

function grantLabel(grant: Grant) {
  return [
    target(grant),
    grant.invitedGithubLogin && "Invited as @" + grant.invitedGithubLogin,
    grant.githubLogin && "Verified profile: @" + grant.githubLogin,
  ]
    .filter(Boolean)
    .join(" · ");
}

function formText(data: FormData, name: string): string | undefined {
  const value = data.get(name);
  return typeof value === "string" ? value : undefined;
}

function Visitors(props: {
  host: ControlUiHost;
  current: () => boolean;
  connected: boolean;
  operations: VisitorOperations;
  operation: () => VisitorOperationState;
}) {
  const [inventory, setInventory] = createSignal<VisitorInventory>();
  const [loading, setLoading] = createSignal(true);
  const busy = () => loading() || props.operation().pending;
  const disabled = () => busy() || !props.connected;
  const completion = createMemo(() => props.operation().completion);
  const recovery = () => props.operation().recovery;
  const [rejection, setRejection] = createSignal<VisitorMutationRejection>();
  const ambiguous = () => rejection()?.reason === "ambiguous_grant";
  const immutableRefusal = () => ambiguous() || rejection()?.reason === "stale_grant";
  const needsRefresh = () => Boolean(props.operation().refreshRequired);
  const [readFailure, setReadFailure] = createSignal("");
  const failure = () => {
    const result = completion();
    return (
      readFailure() ||
      rejection()?.message ||
      (result?.kind === "rejected"
        ? "No changes were made. Select an invitation from the visitor list to start again."
        : "")
    );
  };
  const writeFailure = () => {
    const current = recovery();
    return current
      ? current.message +
          (current.phase === "locate"
            ? " Use Show more to inspect the affected invitation or finish the inventory."
            : "")
      : "";
  };
  const actionsDisabled = () =>
    disabled() || needsRefresh() || Boolean(recovery() && recovery()?.phase !== "ready");
  const [copyNotice, setCopyNotice] = createSignal("");
  const notice = () => {
    const result = completion();
    return copyNotice() || (result?.kind === "revocation" ? result.notice : "");
  };
  const invitation = () => {
    const result = completion();
    return result?.kind === "invitation" ? result.result : undefined;
  };
  const [intent, setIntent] = createSignal<Intent>();
  const [github, setGithub] = createSignal(false);
  const [forever, setForever] = createSignal(false);
  let dialog!: HTMLDialogElement;
  let pending = false;

  async function load(cursor?: string) {
    if (
      !props.current() ||
      !props.host.connection.connected ||
      pending ||
      !props.operations.beginScan(cursor)
    ) {
      return;
    }
    pending = true;
    setLoading(true);
    setReadFailure("");
    try {
      const page = await props.host.request<VisitorInventory>(
        "visitor-access.admin.list",
        cursor ? { cursor } : {},
      );
      if (!props.current()) {
        return;
      }
      setInventory((previous) =>
        cursor && previous
          ? {
              ...page,
              grants: [...previous.grants, ...page.grants],
              unmanaged: [...previous.unmanaged, ...page.unmanaged],
            }
          : page,
      );
      props.operations.observePage(page, cursor);
    } catch (error) {
      if (props.current()) {
        setReadFailure("Could not load visitors. Refresh to try again. " + describe(error));
      }
    } finally {
      pending = false;
      if (props.current()) {
        setLoading(false);
      }
    }
  }

  function describe(error: unknown) {
    return error instanceof Error ? props.host.redact(error.message) : "";
  }

  function open(next: Intent) {
    if (actionsDisabled() || !props.operations.beginAction()) {
      return;
    }
    setRejection(undefined);
    setIntent(next);
    setGithub(
      next.action === "invite" &&
        Boolean(next.draft && "githubAccountId" in next.draft.selectedRecipient),
    );
    setForever(next.action === "invite" && Boolean(next.draft?.forever));
    setReadFailure("");
  }

  function dismiss() {
    const refresh = needsRefresh() || ambiguous() || Boolean(writeFailure());
    setRejection(undefined);
    setIntent(undefined);
    dialog.close();
    if (refresh) {
      void load();
    }
  }

  function inviteRecipient(form: HTMLFormElement) {
    const selected = intent();
    if (selected?.action !== "renew" || !ambiguous() || disabled() || !props.current()) {
      return;
    }
    const selectedRecipient = grantRecipient(selected.grant);
    if (!selected.grant.grantId || !selectedRecipient) {
      return;
    }
    const data = new FormData(form);
    open({
      action: "invite",
      draft: {
        grantId: selected.grant.grantId,
        selectedRecipient,
        forever: forever(),
        days: formText(data, "days") ?? String(inventory()?.defaultTtlDays ?? ""),
        note: formText(data, "note") ?? "",
      },
    });
  }

  async function submit(form: HTMLFormElement) {
    const selected = intent();
    if (
      !selected ||
      pending ||
      props.operation().pending ||
      writeFailure() ||
      immutableRefusal() ||
      !props.current() ||
      !props.host.connection.connected
    ) {
      return;
    }
    const data = new FormData(form);
    const note = (formText(data, "note") ?? "").trim();
    const renewal = selected.action === "invite" ? selected.draft : undefined;
    const selection =
      renewal ??
      (selected.action === "invite"
        ? undefined
        : { grantId: selected.grant.grantId, selectedRecipient: grantRecipient(selected.grant) });
    setCopyNotice("");
    setReadFailure("");
    setRejection(undefined);
    const result = await props.operations.run({
      action: renewal ? "renew" : selected.action,
      label: renewal
        ? recipientLabel(renewal.selectedRecipient)
        : selected.action === "invite"
          ? (formText(data, "identity") ?? "").trim()
          : grantLabel(selected.grant),
      ...(selection
        ? { grantId: selection.grantId, selectedRecipient: selection.selectedRecipient }
        : {}),
      params:
        selected.action === "revoke"
          ? { grantId: selected.grant.grantId, selectedRecipient: grantRecipient(selected.grant) }
          : {
              ...(selected.action === "invite"
                ? {
                    ...(renewal
                      ? { grantId: renewal.grantId, selectedRecipient: renewal.selectedRecipient }
                      : {}),
                    [github() ? "github" : "email"]: (formText(data, "identity") ?? "").trim(),
                  }
                : {
                    grantId: selected.grant.grantId,
                    selectedRecipient: grantRecipient(selected.grant),
                  }),
              ...(forever() ? { forever: true } : { days: Number(formText(data, "days")) }),
              ...(note ? { note } : {}),
            },
    });
    if (props.current() && intent() === selected) {
      if (result?.kind === "rejected") {
        setRejection(result);
      } else if (result?.kind === "invitation" || result?.kind === "revocation") {
        dialog.close();
      }
    }
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      if (props.current() && invitation()?.invitationText === text) {
        setCopyNotice("Invitation copied.");
      }
    } catch {
      if (props.current() && invitation()?.invitationText === text) {
        setCopyNotice("Select the invitation text and copy it manually.");
      }
    }
  }

  createEffect(
    () => ({
      connected: props.connected,
      completion: completion(),
      refreshRequired: needsRefresh(),
    }),
    (current, previous) => {
      if (
        current.connected &&
        (!inventory() ||
          !previous?.connected ||
          (current.refreshRequired && !intent()) ||
          (current.completion &&
            current.completion.kind !== "rejected" &&
            current.completion !== previous?.completion))
      ) {
        void load();
      }
    },
  );
  createEffect(intent, (selected) => {
    if (selected && props.current()) {
      dialog.showModal();
    }
  });
  return (
    <section class="visitor-admin">
      <header>
        <div>
          <h1>Visitors</h1>
          <p>Manage invitations to this Gateway.</p>
        </div>
        <div class="visitor-actions">
          <button disabled={disabled()} onClick={() => void load()}>
            Refresh
          </button>
          <button
            class="primary"
            disabled={actionsDisabled() || !inventory()}
            onClick={() => open({ action: "invite" })}
          >
            Invite visitor
          </button>
        </div>
      </header>
      <Show when={!intent() && failure()}>
        <p role="alert">{failure()}</p>
      </Show>
      <Show when={!intent() && writeFailure()}>
        <p role="alert">{writeFailure()}</p>
      </Show>
      <Show when={busy() && !inventory()}>
        <p role="status">
          {props.operation().pending
            ? "Waiting for the invitation change to finish…"
            : "Loading visitors…"}
        </p>
      </Show>
      <Show when={invitation()}>
        {(result) => (
          <section class="visitor-card">
            <header>
              <h2>{result().outcome === "invited" ? "Invitation ready" : "Invitation renewed"}</h2>
              <button onClick={() => void copy(result().invitationText)}>Copy invitation</button>
            </header>
            <p class="visitor-text">{result().invitationText}</p>
            <p>{result().gatewayAccess}</p>
            <Show when={result().accountSeats.status !== "available"}>
              <p>
                Shared seat availability: {result().accountSeats.status}. Check Cloudflare before
                promising a new login.
              </p>
            </Show>
          </section>
        )}
      </Show>
      <Show when={notice()}>
        <p role="status">{notice()}</p>
      </Show>
      <Show when={!needsRefresh() && inventory()}>
        {(page) => (
          <>
            <div class="visitor-summary">
              <section class="visitor-card">
                <h2>Visitor limit</h2>
                <strong>
                  {page().counts.recorded + page().counts.unmanaged} / {page().maxVisitors}
                </strong>
                <p>
                  {page().counts.recorded} recorded · {page().counts.unmanaged} unmanaged ·{" "}
                  {page().counts.missingFromPolicy} missing from policy
                </p>
              </section>
              <section class="visitor-card">
                <h2>Shared Cloudflare seats</h2>
                <strong>
                  {page().accountSeats.occupied ?? "Unknown"} /{" "}
                  {page().accountSeats.capacity ?? "Unknown"}
                </strong>
                <p>
                  {page().accountSeats.status === "full"
                    ? "Full. New visitors may not be able to sign in."
                    : page().accountSeats.status === "unknown"
                      ? "Availability unknown. Check Cloudflare One."
                      : page().accountSeats.remaining +
                        " remaining. Invitations don’t reserve seats."}
                </p>
                <For each={page().accountSeats.diagnostics}>{(message) => <p>{message}</p>}</For>
              </section>
            </div>
            <section class="visitor-card">
              <h2>Invitations</h2>
              <Show when={!page().counts.recorded}>
                <p>No invitations yet. Invite a visitor by email or GitHub login.</p>
              </Show>
              <For each={page().grants}>
                {(row) => (
                  <article>
                    <div>
                      <b>{grantLabel(row)}</b>
                      <p>
                        {row.state === "missing_from_policy" ? "Missing from policy · " : ""}
                        {row.expiresAt
                          ? (row.expired ? "Expired " : "Expiry: ") +
                            new Date(row.expiresAt).toLocaleString(props.host.locale)
                          : "No expiry"}
                      </p>
                      <p>
                        {row.profileId ? "Profile linked" : "Profile not linked"} · Sign-in
                        activity: {row.welcome?.sessionKey ? "recorded" : "unknown"} · Welcome:{" "}
                        {row.welcome?.state ?? "not recorded"}
                      </p>
                      <p>{row.gatewayAccess}</p>
                      <Show when={row.expired}>
                        <p>Use Invite visitor to start a new invitation.</p>
                      </Show>
                    </div>
                    <Show when={row.grantId} fallback={<p>Grant ID unavailable</p>}>
                      <div class="visitor-actions">
                        <button
                          disabled={actionsDisabled() || row.expired}
                          onClick={() => open({ action: "renew", grant: row })}
                        >
                          Renew
                        </button>
                        <button
                          class="danger"
                          disabled={actionsDisabled()}
                          onClick={() => open({ action: "revoke", grant: row })}
                        >
                          Revoke
                        </button>
                      </div>
                    </Show>
                  </article>
                )}
              </For>
              <For each={page().unmanaged}>
                {(row) => (
                  <article>
                    <div>
                      <b>{target(row)}</b> · Unmanaged policy entry<p>{row.gatewayAccess}</p>
                    </div>
                  </article>
                )}
              </For>
              <Show when={page().nextCursor}>
                <button
                  disabled={disabled() || recovery()?.phase === "refresh"}
                  onClick={() => void load(page().nextCursor ?? undefined)}
                >
                  Show more ({page().omitted} remaining)
                </button>
              </Show>
            </section>
          </>
        )}
      </Show>
      <dialog
        ref={(el) => {
          dialog = el;
        }}
        aria-labelledby="visitor-action"
        onCancel={(event) => {
          event.preventDefault();
          if (!busy()) {
            dismiss();
          }
        }}
        onClose={() => {
          if (!dialog.open && intent()) {
            dismiss();
          }
        }}
      >
        <Show when={intent()} keyed>
          {(selected) => (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void submit(event.currentTarget);
              }}
            >
              <h2 id="visitor-action">
                {selected.action === "invite"
                  ? selected.draft
                    ? "Renew selected invitation"
                    : "Invite visitor"
                  : selected.action === "renew"
                    ? "Renew invitation"
                    : "Revoke invitation?"}
              </h2>
              {selected.action === "invite" ? (
                <>
                  <Show when={selected.draft}>
                    {(draft) => (
                      <p>
                        Renew only {recipientLabel(draft().selectedRecipient)}. The entered
                        recipient is verified before any changes. Confirm this renewal explicitly.
                      </p>
                    )}
                  </Show>
                  <label>
                    Invite by
                    <select
                      value={github() ? "github" : "email"}
                      disabled={Boolean(selected.draft)}
                      onChange={(event) => setGithub(event.currentTarget.value === "github")}
                    >
                      <option value="email">Email</option>
                      <option value="github">GitHub</option>
                    </select>
                  </label>
                  <Show
                    when={github()}
                    fallback={
                      <label>
                        Sign-in email
                        <input
                          type="email"
                          name="identity"
                          maxlength={254}
                          defaultValue={
                            selected.draft && "email" in selected.draft.selectedRecipient
                              ? selected.draft.selectedRecipient.email
                              : ""
                          }
                          required
                        />
                      </label>
                    }
                  >
                    <label>
                      GitHub login
                      <input
                        name="identity"
                        maxlength={39}
                        placeholder="Login without @"
                        required
                      />
                    </label>
                  </Show>
                </>
              ) : (
                <b>{grantLabel(selected.grant)}</b>
              )}
              {selected.action === "revoke" ? (
                <p>
                  This ends access through this invitation and stops work that depends on it.
                  Independent access and saved work are kept.
                </p>
              ) : (
                <>
                  <label>
                    Expiry
                    <select
                      value={forever() ? "forever" : "days"}
                      onChange={(event) => setForever(event.currentTarget.value === "forever")}
                    >
                      <option value="days">After a number of days</option>
                      <option value="forever">Never</option>
                    </select>
                  </label>
                  <Show when={!forever()}>
                    <label>
                      Days from now
                      <input
                        name="days"
                        type="number"
                        min="1"
                        max="3650"
                        required
                        defaultValue={
                          selected.action === "invite" && selected.draft
                            ? selected.draft.days
                            : String(inventory()?.defaultTtlDays || "")
                        }
                      />
                    </label>
                  </Show>
                  <label>
                    Note for the visitor (optional)
                    <textarea
                      name="note"
                      maxlength={1000}
                      rows={3}
                      defaultValue={
                        selected.action === "invite" ? (selected.draft?.note ?? "") : ""
                      }
                    />
                  </label>
                  <p>
                    Inviting an existing visitor resets their expiry. Leave the note blank to keep
                    any previous note. Share the invitation yourself; no email is sent.
                  </p>
                </>
              )}
              <Show when={failure()}>
                <p role="alert">{failure()}</p>
              </Show>
              <Show when={writeFailure()}>
                <p role="alert">{writeFailure()}</p>
              </Show>
              <div class="visitor-actions">
                <button
                  type="button"
                  disabled={writeFailure() || immutableRefusal() ? disabled() : busy()}
                  onClick={dismiss}
                >
                  {writeFailure() || immutableRefusal() ? "Review visitor list" : "Cancel"}
                </button>
                <Show
                  when={!immutableRefusal()}
                  fallback={
                    <Show when={ambiguous() && selected.action === "renew"}>
                      <button
                        type="button"
                        class="primary"
                        disabled={disabled()}
                        onClick={(event) => {
                          const form = event.currentTarget.form;
                          if (form) {
                            inviteRecipient(form);
                          }
                        }}
                      >
                        Invite visitor
                      </button>
                    </Show>
                  }
                >
                  <button
                    type="submit"
                    class={[
                      {
                        danger: selected.action === "revoke",
                        primary: selected.action !== "revoke",
                      },
                    ]}
                    disabled={disabled() || Boolean(writeFailure())}
                  >
                    {selected.action === "revoke"
                      ? "Revoke invitation"
                      : selected.action === "renew" ||
                          (selected.action === "invite" && selected.draft)
                        ? "Confirm renewal"
                        : "Create invitation"}
                  </button>
                </Show>
              </div>
            </form>
          )}
        </Show>
      </dialog>
    </section>
  );
}

function mountVisitors(operations: VisitorOperations): ControlUiView {
  return (container, initial) => {
    let context = initial;
    const [connected, setConnected] = createSignal(initial.host.connection.connected);
    const [operation, setOperation] = createSignal(operations.state);
    let dispose: (() => void) | undefined;
    function sync() {
      setConnected(context.host.connection.connected);
      if (!context.presented || context.signal.aborted || !available(context.host)) {
        dispose?.();
        dispose = undefined;
      } else if (!dispose) {
        let active = true;
        const stop = render(
          () => (
            <Visitors
              host={context.host}
              operations={operations}
              operation={operation}
              connected={connected()}
              current={() => active && available(context.host)}
            />
          ),
          container,
        );
        dispose = () => {
          active = false;
          stop();
        };
      }
    }
    const unsubscribe = initial.host.subscribe(sync);
    const unsubscribeOperations = operations.subscribe(() => setOperation(operations.state));
    sync();
    return {
      update(next) {
        context = next;
        sync();
      },
      dispose() {
        unsubscribe();
        unsubscribeOperations();
        dispose?.();
      },
    };
  };
}

export default defineControlUiPlugin({
  id: "visitor-access",
  activate(host) {
    let remove: (() => void) | undefined;
    function sync() {
      if (!available(host)) {
        remove?.();
        remove = undefined;
      } else if (!remove) {
        const operations = createVisitorOperations(host);
        const page = { id: "visitors", label: "Visitors" };
        const disposePage = host.ui.registerPage({ ...page, mount: mountVisitors(operations) });
        const disposeNavigation = host.ui.registerNavigation({
          ...page,
          page: { id: page.id },
          icon: "users",
        });
        remove = () => {
          disposeNavigation();
          disposePage();
          operations.dispose();
        };
      }
    }
    sync();
    const unsubscribe = host.subscribe(sync);
    return () => {
      unsubscribe();
      remove?.();
    };
  },
});
